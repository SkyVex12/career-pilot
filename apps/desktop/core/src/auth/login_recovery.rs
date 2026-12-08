use super::{AuthError, SecretStore};
use crate::api::sha256_hex;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{ErrorKind, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use uuid::Uuid;

enum Location {
    Legacy,
    Generation(Uuid),
    SignedOut,
}

impl Location {
    fn field(&self, login: &str, field: &str) -> Option<String> {
        match self {
            Self::Legacy => Some(field.to_owned()),
            Self::Generation(id) => {
                let suffix = if login == field { "credential" } else { "user" };
                Some(format!("login-v2-{id}-{suffix}"))
            }
            Self::SignedOut => None,
        }
    }
}

struct SessionLogin {
    credential: String,
    user: String,
}

/// A restricted old Keychain item cannot prevent an explicitly authenticated new login.
/// Only a random key identifier or a signed-out marker is recorded in the application
/// directory. Credentials stay in Keychain or, if it is locked, in this process.
pub struct RecoverableLoginStore {
    native: Arc<dyn SecretStore>,
    directory: PathBuf,
    sessions: Mutex<HashMap<String, SessionLogin>>,
}

impl RecoverableLoginStore {
    pub fn new(native: Arc<dyn SecretStore>, directory: PathBuf) -> Self {
        Self { native, directory, sessions: Mutex::new(HashMap::new()) }
    }

    fn path(&self, login: &str) -> PathBuf {
        self.directory.join(sha256_hex(login.as_bytes()))
    }

    fn location(&self, login: &str) -> Result<Location, AuthError> {
        match fs::read_to_string(self.path(login)) {
            Ok(value) if value == "signed-out" => Ok(Location::SignedOut),
            Ok(value) => Uuid::parse_str(&value)
                .map(Location::Generation)
                .map_err(|_| AuthError::Store("The saved login location is invalid.".into())),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(Location::Legacy),
            Err(error) => Err(AuthError::Store(error.to_string())),
        }
    }

    fn select(&self, login: &str, generation: Option<Uuid>) -> Result<(), AuthError> {
        let value = generation.map_or_else(|| "signed-out".to_owned(), |id| id.to_string());
        fs::create_dir_all(&self.directory).map_err(|e| AuthError::Store(e.to_string()))?;
        let temp = self.directory.join(format!(".{}.tmp", Uuid::now_v7()));
        let result = (|| -> std::io::Result<()> {
            let mut file = File::options().write(true).create_new(true).open(&temp)?;
            file.write_all(value.as_bytes())?;
            file.sync_all()?;
            drop(file);
            fs::rename(&temp, self.path(login))?;
            #[cfg(unix)]
            if let Ok(directory) = File::open(&self.directory) {
                let _ = directory.sync_all();
            }
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(&temp);
        }
        result.map_err(|error| AuthError::Store(error.to_string()))
    }
}

impl SecretStore for RecoverableLoginStore {
    fn get(&self, key: &str) -> Result<Option<String>, AuthError> {
        self.native.get(key)
    }

    fn set(&self, key: &str, value: &str) -> Result<(), AuthError> {
        self.native.set(key, value)
    }

    fn delete(&self, key: &str) -> Result<(), AuthError> {
        self.native.delete(key)
    }

    fn login_value(&self, login: &str, field: &str) -> Result<Option<String>, AuthError> {
        let sessions = self.sessions.lock().unwrap();
        if let Some(session) = sessions.get(login) {
            return Ok(Some(if login == field { &session.credential } else { &session.user }.clone()));
        }
        match self.location(login)?.field(login, field) {
            Some(physical) => self.native.get(&physical),
            None => Ok(None),
        }
    }

    fn save_login(
        &self,
        login: &str,
        user_key: Option<&str>,
        credential: &str,
        user: &str,
    ) -> Result<(), AuthError> {
        let mut sessions = self.sessions.lock().unwrap();
        let current = self.location(login)?;
        if let Some(current_key) = current.field(login, login) {
            let user_key = user_key.and_then(|key| current.field(login, key));
            match self.native.save_login(&current_key, user_key.as_deref(), credential, user) {
                Err(AuthError::InteractionRequired) => {}
                result => return result,
            }
        }
        // Only an explicit sign-in creates a new slot. Its fields are written before
        // publishing the selector, so a crash cannot expose a partially saved identity.
        let id = Uuid::now_v7();
        let generation = Location::Generation(id);
        let key = generation.field(login, login).unwrap();
        let user_key = user_key.and_then(|key| generation.field(login, key));
        let written = user_key
            .as_ref()
            .map_or(Ok(()), |key| self.native.set(key, user))
            .and_then(|()| self.native.set(&key, credential));
        match written {
            Ok(()) => {
                if let Err(error) = self.select(login, Some(id)) {
                    self.native.retire_login(&key, user_key.as_deref(), false).1.ok();
                    return Err(error);
                }
                sessions.remove(login);
            }
            Err(error) => {
                self.native.retire_login(&key, user_key.as_deref(), false).1.ok();
                if error != AuthError::InteractionRequired {
                    return Err(error);
                }
                self.select(login, None)?;
                sessions
                    .insert(login.into(), SessionLogin { credential: credential.into(), user: user.into() });
            }
        }
        Ok(())
    }

    fn rotate_login(&self, login: &str, previous: &str, credential: &str) -> Result<(), AuthError> {
        let mut sessions = self.sessions.lock().unwrap();
        let changed = || AuthError::NotSignedIn("The login changed during token refresh.".into());
        if let Some(session) = sessions.get_mut(login) {
            if session.credential != previous {
                return Err(changed());
            }
            session.credential = credential.into();
            return Ok(());
        }
        let key = self.location(login)?.field(login, login).ok_or_else(changed)?;
        if self.native.get(&key)?.as_deref() != Some(previous) {
            return Err(changed());
        }
        self.native.set(&key, credential)
    }

    fn retire_login(
        &self,
        login: &str,
        user_key: Option<&str>,
        revoke: bool,
    ) -> (Option<String>, Result<(), AuthError>) {
        let mut sessions = self.sessions.lock().unwrap();
        if let Some(session) = sessions.remove(login) {
            // A memory-only login already has a durable signed-out marker.
            return (revoke.then_some(session.credential), Ok(()));
        }
        let location = match self.location(login) {
            Ok(location) => location,
            Err(error) => return (None, Err(error)),
        };
        let Some(key) = location.field(login, login) else { return (None, Ok(())) };
        let user_key = user_key.and_then(|key| location.field(login, key));
        let (previous, result) = self.native.retire_login(&key, user_key.as_deref(), revoke);
        if result == Err(AuthError::InteractionRequired) {
            // The original item may become readable on a future launch. Keep it retired
            // even if this process cannot remove it from Keychain.
            return (previous, self.select(login, None));
        }
        (previous, result)
    }

    fn login_is_session_only(&self, key: &str) -> bool {
        self.sessions.lock().unwrap().contains_key(key)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::MemorySecretStore;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[derive(Default)]
    struct LockedKeychain {
        items: MemorySecretStore,
        lock_legacy: AtomicBool,
        lock_all: AtomicBool,
    }

    impl LockedKeychain {
        fn check(&self, key: &str) -> Result<(), AuthError> {
            if self.lock_all.load(Ordering::SeqCst)
                || (self.lock_legacy.load(Ordering::SeqCst) && matches!(key, "refresh" | "user"))
            {
                Err(AuthError::InteractionRequired)
            } else {
                Ok(())
            }
        }
    }

    impl SecretStore for LockedKeychain {
        fn get(&self, key: &str) -> Result<Option<String>, AuthError> {
            self.check(key)?;
            self.items.get(key)
        }
        fn set(&self, key: &str, value: &str) -> Result<(), AuthError> {
            self.check(key)?;
            self.items.set(key, value)
        }
        fn delete(&self, key: &str) -> Result<(), AuthError> {
            self.check(key)?;
            self.items.delete(key)
        }
    }

    fn read(store: &RecoverableLoginStore) -> Option<String> {
        store.login_value("refresh", "refresh").unwrap()
    }

    #[test]
    fn a_new_authenticated_login_can_use_a_protected_replacement_slot() {
        let dir = tempfile::tempdir().unwrap();
        let native = Arc::new(LockedKeychain::default());
        native.items.set("refresh", "old-login").unwrap();
        native.items.set("user", "Previous user").unwrap();
        native.items.set("data-cache-key-v1", "independent").unwrap();
        native.lock_legacy.store(true, Ordering::SeqCst);
        let store = RecoverableLoginStore::new(native.clone(), dir.path().into());
        assert_eq!(store.login_value("refresh", "refresh"), Err(AuthError::InteractionRequired));
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
        store.save_login("refresh", Some("user"), "new-login", "New user").unwrap();
        assert!(!store.login_is_session_only("refresh"));
        assert_eq!(store.get("data-cache-key-v1").unwrap().as_deref(), Some("independent"));
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        assert!(Uuid::parse_str(&fs::read_to_string(store.path("refresh")).unwrap()).is_ok());
        assert_eq!(native.items.get("refresh").unwrap().as_deref(), Some("old-login"));
        drop(store);

        native.lock_legacy.store(false, Ordering::SeqCst);
        let store = RecoverableLoginStore::new(native.clone(), dir.path().into());
        assert_eq!(read(&store).as_deref(), Some("new-login"));
        assert_eq!(store.login_value("refresh", "user").unwrap().as_deref(), Some("New user"));
        store.rotate_login("refresh", "new-login", "rotated-login").unwrap();
        assert!(store.rotate_login("refresh", "new-login", "stale").is_err());
        assert_eq!(store.retire_login("refresh", Some("user"), true), (Some("rotated-login".into()), Ok(())));
        drop(store);
        assert_eq!(read(&RecoverableLoginStore::new(native, dir.path().into())), None);
    }

    #[test]
    fn locked_keychain_keeps_the_new_login_in_memory_and_the_old_account_retired() {
        let dir = tempfile::tempdir().unwrap();
        let native = Arc::new(LockedKeychain::default());
        native.items.set("refresh", "old-login").unwrap();
        native.lock_all.store(true, Ordering::SeqCst);
        let store = RecoverableLoginStore::new(native.clone(), dir.path().into());
        store.save_login("refresh", Some("user"), "new-login", "New user").unwrap();
        assert!(store.login_is_session_only("refresh"));
        assert_eq!(read(&store).as_deref(), Some("new-login"));
        assert_eq!(store.login_value("refresh", "user").unwrap().as_deref(), Some("New user"));
        assert_eq!(fs::read_to_string(store.path("refresh")).unwrap(), "signed-out");
        store.rotate_login("refresh", "new-login", "rotated-login").unwrap();
        assert!(store.rotate_login("refresh", "new-login", "stale").is_err());

        // An exit (including a crash) leaves no replacement credentials on disk. Making
        // the original Keychain item readable still cannot bring back the former login.
        native.lock_all.store(false, Ordering::SeqCst);
        assert_eq!(read(&RecoverableLoginStore::new(native.clone(), dir.path().into())), None);
        assert_eq!(store.retire_login("refresh", Some("user"), true), (Some("rotated-login".into()), Ok(())));
        assert!(!store.login_is_session_only("refresh"));
        assert_eq!(read(&store), None);
        store.save_login("refresh", Some("user"), "persistent-login", "Third user").unwrap();
        assert!(!store.login_is_session_only("refresh"));
        assert_eq!(
            read(&RecoverableLoginStore::new(native, dir.path().into())).as_deref(),
            Some("persistent-login")
        );
    }

    #[test]
    fn explicit_sign_out_retires_an_inaccessible_legacy_slot_across_restarts() {
        let dir = tempfile::tempdir().unwrap();
        let native = Arc::new(LockedKeychain::default());
        native.items.set("refresh", "retired").unwrap();
        native.lock_legacy.store(true, Ordering::SeqCst);
        let store = RecoverableLoginStore::new(native.clone(), dir.path().into());
        assert_eq!(store.retire_login("refresh", Some("user"), true), (None, Ok(())));
        drop(store);
        native.lock_legacy.store(false, Ordering::SeqCst);
        assert_eq!(read(&RecoverableLoginStore::new(native.clone(), dir.path().into())), None);
        assert_eq!(native.items.get("refresh").unwrap().as_deref(), Some("retired"));
    }
}
