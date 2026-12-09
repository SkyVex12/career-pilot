//! Project selections are not credentials. Keep their metadata in the user's private app
//! directory so a locked or superseded Keychain item cannot disable on-device project access.
use super::{GRANT_KEY, Grant};
use copilot_client::auth::{AuthError, SecretStore};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    io::{Read, Write},
    path::PathBuf,
    sync::{Arc, Mutex},
};
use uuid::Uuid;

const GRANT: &str = "work-project-connector-v2-";
const ALIAS: &str = "work-project-owner-v2-";
const PRESENT: &str = "work-project-connectors-v2";
const MAX_RECORD: u64 = 64 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Record {
    Value { value: String },
    Project { grant: Box<Grant>, token_slot: Option<Uuid> },
    Removed,
}
type Result<T> = std::result::Result<T, AuthError>;
fn damaged() -> AuthError {
    AuthError::Store("Couldn't read this Mac’s saved project settings.".into())
}
fn occupied() -> AuthError {
    AuthError::Store("This account already has a project. Refresh its connection before replacing it.".into())
}
fn io_error(_: impl std::fmt::Display) -> AuthError {
    AuthError::Store("Couldn't access this Mac’s private project settings.".into())
}

pub(crate) struct MacProjectStore {
    root: PathBuf,
    secrets: Arc<dyn SecretStore>,
    // Serialize file updates; failed legacy reads are retried only on an explicit refresh.
    legacy_checks: Mutex<HashMap<String, bool>>,
}
impl MacProjectStore {
    pub fn new(root: PathBuf, secrets: Arc<dyn SecretStore>) -> Self {
        Self { root, secrets, legacy_checks: Default::default() }
    }
    fn path(&self, key: &str) -> PathBuf {
        self.root.join(copilot_client::api::sha256_hex(key.as_bytes()))
    }
    fn read(&self, key: &str) -> Result<Option<Record>> {
        let file = match fs::File::open(self.path(key)) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(io_error(e)),
        };
        let mut buf = Vec::new();
        file.take(MAX_RECORD + 1).read_to_end(&mut buf).map_err(io_error)?;
        if buf.len() as u64 > MAX_RECORD {
            return Err(damaged());
        }
        serde_json::from_slice(&buf).map(Some).map_err(|_| damaged())
    }
    fn write(&self, key: &str, record: &Record) -> Result<()> {
        let mut dirs = fs::DirBuilder::new();
        dirs.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            dirs.mode(0o700);
        }
        dirs.create(&self.root).map_err(io_error)?;
        let bytes = serde_json::to_vec(record).map_err(io_error)?;
        if bytes.len() as u64 > MAX_RECORD {
            return Err(damaged());
        }
        let mut temp = tempfile::NamedTempFile::new_in(&self.root).map_err(io_error)?;
        temp.write_all(&bytes).map_err(io_error)?;
        temp.as_file().sync_all().map_err(io_error)?;
        temp.persist(self.path(key)).map_err(io_error)?;
        // After the rename the visible grant already refers to the new bearer. A directory
        // sync error must never roll back that bearer or keep a retired worker running.
        #[cfg(unix)]
        if fs::File::open(&self.root).and_then(|dir| dir.sync_all()).is_err() {
            tracing::warn!("Could not sync the project settings directory");
        }
        Ok(())
    }
    fn slot(key: &str, id: Uuid) -> String {
        format!("work-project-bearer-v3-{}-{id}", copilot_client::api::sha256_hex(key.as_bytes()))
    }
    fn legacy(&self, key: &str, checks: &mut HashMap<String, bool>) -> Result<Option<String>> {
        if checks.contains_key(key) {
            return Ok(None);
        }
        match self.secrets.get(key) {
            // A legacy item is optional. The OS may report either denied interaction
            // or an unavailable/outdated Keychain backend, including vendor-specific codes.
            Err(_) => {
                checks.insert(key.into(), true);
                Ok(None)
            }
            Ok(None) => {
                checks.insert(key.into(), false);
                Ok(None)
            }
            result => result,
        }
    }
    fn local_record(&self, key: &str, record: Record) -> Result<Option<String>> {
        match record {
            Record::Removed => Ok(None),
            Record::Value { value } if key == PRESENT || key.starts_with(ALIAS) => Ok(Some(value)),
            Record::Project { mut grant, token_slot }
                if key.strip_prefix(GRANT) == Some(grant.owner_namespace.as_str())
                    && grant.device_token.is_empty()
                    && grant.local_only == token_slot.is_none() =>
            {
                if let Some(slot) = token_slot {
                    // Keep the authorized folder available and pause the relay on any
                    // protected read failure. Private metadata reads above stay strict.
                    grant.device_token =
                        self.secrets.get(&Self::slot(key, slot)).ok().flatten().unwrap_or_default();
                }
                serde_json::to_string(&grant).map(Some).map_err(io_error)
            }
            _ => Err(damaged()),
        }
    }
    fn save_project(&self, key: &str, mut grant: Grant) -> Result<()> {
        if key.strip_prefix(GRANT) != Some(grant.owner_namespace.as_str())
            || (grant.local_only && !grant.device_token.is_empty())
        {
            return Err(damaged());
        }
        let old = match self.read(key)? {
            Some(Record::Project { grant: old, token_slot }) if old.id == grant.id => token_slot,
            Some(Record::Project { .. }) => return Err(occupied()),
            Some(Record::Value { .. }) => return Err(damaged()),
            Some(Record::Removed) | None => None,
        };
        let token = std::mem::take(&mut grant.device_token);
        // New enrollments use their own Keychain slot, independently of older restricted ACLs.
        // Updating settings on an existing connection has no need to write the bearer again.
        let slot = if grant.local_only {
            None
        } else if let Some(id) = old {
            Some(id)
        } else {
            if token.is_empty() {
                return Err(AuthError::InteractionRequired);
            }
            let id = Uuid::new_v4();
            self.secrets.set(&Self::slot(key, id), &token).map_err(|_| AuthError::InteractionRequired)?;
            Some(id)
        };
        if let Err(err) = self.write(key, &Record::Project { grant: Box::new(grant), token_slot: slot }) {
            if old.is_none()
                && let Some(id) = slot
            {
                let _ = self.secrets.delete(&Self::slot(key, id));
            }
            return Err(err);
        }
        Ok(())
    }
}
impl super::pairing::ProjectStorage for MacProjectStore {
    fn retired(&self, owner: &str) -> Result<bool> {
        let _guard = self.legacy_checks.lock().unwrap_or_else(|e| e.into_inner());
        Ok(matches!(self.read(&format!("{GRANT}{owner}"))?, Some(Record::Removed)))
    }
    fn legacy_unavailable(&self, owner: &str) -> Result<bool> {
        let key = format!("{GRANT}{owner}");
        let mut checks = self.legacy_checks.lock().unwrap_or_else(|e| e.into_inner());
        if self.read(&key)?.is_some() {
            return Ok(false);
        }
        self.legacy(&key, &mut checks)?;
        Ok(checks.get(&key) == Some(&true))
    }
    fn retry_legacy(&self) {
        self.legacy_checks.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }
}
impl SecretStore for MacProjectStore {
    fn get(&self, key: &str) -> Result<Option<String>> {
        let mut checks = self.legacy_checks.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(record) = self.read(key)? {
            return self.local_record(key, record);
        }
        if key != GRANT_KEY && key != PRESENT && !key.starts_with(ALIAS) && !key.starts_with(GRANT) {
            return Err(damaged());
        }
        let value = self.legacy(key, &mut checks)?;
        if let Some(value) = value.as_deref() {
            if key == PRESENT || key.starts_with(ALIAS) {
                self.write(key, &Record::Value { value: value.into() })?;
            }
            if key.starts_with(GRANT)
                && let Ok(grant) = serde_json::from_str::<Grant>(value)
            {
                // Readable legacy grants remain available even when a newer credential slot
                // cannot be created. Never overwrite or delete the original during this import.
                if grant.owner_namespace == key[GRANT.len()..] {
                    let _ = self.save_project(key, grant);
                }
            }
        }
        Ok(value)
    }
    fn set(&self, key: &str, value: &str) -> Result<()> {
        let mut checks = self.legacy_checks.lock().unwrap_or_else(|e| e.into_inner());
        if key == PRESENT || key.starts_with(ALIAS) {
            return self.write(key, &Record::Value { value: value.into() });
        }
        if !key.starts_with(GRANT) {
            return Err(damaged());
        }
        let grant: Grant = serde_json::from_str(value).map_err(|_| damaged())?;
        if self.read(key)?.is_none() {
            // Presence and grant items can have different ACLs. Even if startup found
            // no connection, an existing readable scoped grant still owns this slot.
            if let Some(previous) = self.legacy(key, &mut checks)? {
                let previous: Grant = serde_json::from_str(&previous).map_err(|_| damaged())?;
                if previous.id != grant.id || previous.owner_namespace != grant.owner_namespace {
                    return Err(occupied());
                }
            }
            if !grant.local_only && checks.get(key) == Some(&true) {
                return Err(AuthError::InteractionRequired);
            }
        }
        self.save_project(key, grant)
    }
    fn delete(&self, key: &str) -> Result<()> {
        let _guard = self.legacy_checks.lock().unwrap_or_else(|e| e.into_inner());
        if key != GRANT_KEY && !key.starts_with(GRANT) {
            return Err(damaged());
        }
        // The authorized clear must also work when the scoped metadata is corrupted.
        // Reading it is only needed to clean up a superseded, inaccessible bearer slot.
        let existing = self.read(key).ok().flatten();
        // A committed tombstone prevents later unlocks and older app records from reviving access.
        self.write(key, &Record::Removed)?;
        if let Some(Record::Project { token_slot: Some(id), .. }) = existing {
            let _ = self.secrets.delete(&Self::slot(key, id));
        }
        // Best-effort removal after the local authorization was retired. A protected old item can
        // remain in the system store but will never be used through this key again.
        if !_guard.contains_key(key) {
            let _ = self.secrets.delete(key);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::work_connector::{agent::Provider, pairing};
    use copilot_client::auth::MemorySecretStore;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    #[derive(Default)]
    struct Protected {
        denied: AtomicBool,
        unavailable: AtomicBool,
        denied_key: Mutex<Option<String>>,
        writes: AtomicUsize,
        native: MemorySecretStore,
    }
    impl Protected {
        fn denies(&self, key: &str) -> bool {
            self.denied.load(Ordering::Relaxed) || self.denied_key.lock().unwrap().as_deref() == Some(key)
        }
    }
    impl SecretStore for Protected {
        fn get(&self, k: &str) -> Result<Option<String>> {
            if self.unavailable.load(Ordering::Relaxed) {
                return Err(AuthError::Store("unavailable backend".into()));
            }
            if self.denies(k) { Err(AuthError::InteractionRequired) } else { self.native.get(k) }
        }
        fn set(&self, k: &str, v: &str) -> Result<()> {
            self.writes.fetch_add(1, Ordering::Relaxed);
            if self.unavailable.load(Ordering::Relaxed) {
                return Err(AuthError::Store("unavailable backend".into()));
            }
            if self.denies(k) { Err(AuthError::InteractionRequired) } else { self.native.set(k, v) }
        }
        fn delete(&self, k: &str) -> Result<()> {
            if self.denies(k) { Err(AuthError::InteractionRequired) } else { self.native.delete(k) }
        }
    }
    fn grant(owner: &str, name: &str, local_only: bool) -> Grant {
        Grant {
            local_only,
            id: Uuid::now_v7(),
            label: name.into(),
            provider: Provider::Claude,
            agent_profile_id: None,
            agent_label: None,
            launch_pin: None,
            settings: Default::default(),
            project_path: PathBuf::from(name),
            api_base: if local_only { String::new() } else { "https://test.example/v1".into() },
            owner_namespace: owner.into(),
            device_token: if local_only { String::new() } else { "wkc1.sensitive-fixture-bearer".into() },
        }
    }
    #[test]
    fn locked_legacy_keys_do_not_block_local_setup_status_restore_or_clear() {
        let dir = tempfile::tempdir().unwrap();
        let native = Arc::new(Protected::default());
        let old = grant("legacy-owner", "old-project", true);
        native.native.set(GRANT_KEY, &serde_json::to_string(&old).unwrap()).unwrap();
        native.denied.store(true, Ordering::Relaxed);
        let store = MacProjectStore::new(dir.path().into(), native.clone());
        assert!(!pairing::exists(&store).unwrap());
        assert!(pairing::cached_owner(&store, "login-a").unwrap().is_none());
        let chosen = grant("login-a", "chosen-project", true);
        pairing::remember_owner(&store, "login-a", "login-a").unwrap();
        pairing::save(&store, &chosen).unwrap();
        assert_eq!(native.writes.load(Ordering::Relaxed), 0);
        let reopened = MacProjectStore::new(dir.path().into(), native.clone());
        assert!(pairing::exists(&reopened).unwrap());
        assert_eq!(pairing::load(&reopened, "login-a", "login-a", "origin").unwrap().unwrap().id, chosen.id);
        assert!(pairing::load(&reopened, "unrelated", "unrelated", "origin").unwrap().is_none());
        pairing::verified(&reopened, "login-a", "account-a").unwrap();
        assert_eq!(pairing::cached_owner(&reopened, "login-a").unwrap().as_deref(), Some("login-a"));
        assert_eq!(pairing::load(&reopened, "login-a", "login-a", "origin").unwrap().unwrap().id, chosen.id);
        native.denied.store(false, Ordering::Relaxed);
        let reopened = MacProjectStore::new(dir.path().into(), native.clone());
        pairing::verified(&reopened, "login-a", "account-a").unwrap();
        assert_eq!(pairing::cached_owner(&reopened, "login-a").unwrap().as_deref(), Some("account-a"));
        assert_eq!(
            pairing::load(&reopened, "account-a", "login-a", "origin").unwrap().unwrap().id,
            chosen.id
        );
        pairing::forget(&reopened, "account-a").unwrap();
        native.denied.store(false, Ordering::Relaxed);
        let reopened = MacProjectStore::new(dir.path().into(), native.clone());
        assert!(pairing::load(&reopened, "account-a", "login-a", "origin").unwrap().is_none());
        assert!(native.native.get(GRANT_KEY).unwrap().is_some());
        assert_eq!(
            pairing::load(&reopened, "legacy-owner", "legacy-owner", "origin").unwrap().unwrap().id,
            old.id
        );
    }
    #[test]
    fn remote_bearers_remain_protected_and_a_locked_remote_can_still_be_used_locally() {
        let root = tempfile::tempdir().unwrap();
        let native = Arc::new(Protected::default());
        let store = MacProjectStore::new(root.path().into(), native.clone());
        let remote = grant("a", "remote-project", false);
        pairing::save(&store, &remote).unwrap();
        let restored = pairing::load(&store, "a", "actor-a", "origin").unwrap().unwrap();
        assert_eq!(restored.device_token, remote.device_token);
        for entry in fs::read_dir(root.path()).unwrap() {
            let file = entry.unwrap().path();
            assert!(!fs::read_to_string(&file).unwrap().contains("sensitive-fixture-bearer"));
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                assert_eq!(fs::metadata(&file).unwrap().permissions().mode() & 0o077, 0);
            }
        }
        native.denied.store(true, Ordering::Relaxed);
        let mut paused = pairing::load(&store, "a", "actor-a", "origin").unwrap().unwrap();
        assert_eq!(paused.id, remote.id);
        assert!(!paused.local_only && paused.device_token.is_empty());
        let mut controller = crate::work_connector::Controller::default();
        controller.start(
            paused.clone(),
            tokio::sync::watch::channel(()).1,
            |_, _, _| async { panic!("no relay credential should start a remote worker") },
            || {},
        );
        assert!(controller.status().enabled && controller.task.is_none());
        assert!(controller.status().last_error.unwrap().contains("Remote sharing is paused"));
        paused.settings.model = Some("sonnet".into());
        pairing::save(&store, &paused).unwrap();
        assert!(pairing::save(&store, &grant("b", "new-remote", false)).is_err());
        native.denied.store(false, Ordering::Relaxed);
        assert_eq!(
            pairing::load(&store, "a", "actor-a", "origin").unwrap().unwrap().device_token,
            remote.device_token
        );
        assert!(pairing::load(&store, "b", "actor-b", "origin").unwrap().is_none());
    }
    #[test]
    fn a_local_selection_does_not_replace_an_inaccessible_canonical_legacy_pairing() {
        let root = tempfile::tempdir().unwrap();
        let native = Arc::new(Protected::default());
        let old = grant("account", "legacy-remote", false);
        native.native.set(&format!("{GRANT}account"), &serde_json::to_string(&old).unwrap()).unwrap();
        native.denied.store(true, Ordering::Relaxed);
        let store = MacProjectStore::new(root.path().into(), native.clone());
        let local = grant("login", "new local project", true);
        pairing::save(&store, &local).unwrap();
        pairing::verified(&store, "login", "account").unwrap();
        assert_eq!(pairing::cached_owner(&store, "login").unwrap().as_deref(), Some("login"));
        native.denied.store(false, Ordering::Relaxed);
        let store = MacProjectStore::new(root.path().into(), native.clone());
        pairing::verified(&store, "login", "account").unwrap();
        assert_eq!(pairing::load(&store, "login", "login", "origin").unwrap().unwrap().id, local.id);
        assert_eq!(pairing::load(&store, "account", "other-login", "origin").unwrap().unwrap().id, old.id);
    }
    #[test]
    fn a_denied_presence_flag_preserves_a_readable_canonical_project_during_new_setup() {
        let root = tempfile::tempdir().unwrap();
        let native = Arc::new(Protected::default());
        let remote = grant("account", "existing project", false);
        native.native.set(&format!("{GRANT}account"), &serde_json::to_string(&remote).unwrap()).unwrap();
        native.native.set(&format!("{ALIAS}login"), "account").unwrap();
        *native.denied_key.lock().unwrap() = Some(PRESENT.into());
        let store = MacProjectStore::new(root.path().into(), native);
        assert!(!pairing::exists(&store).unwrap());
        assert!(pairing::save(&store, &grant("account", "new remote", false)).is_err());
        let cached = pairing::cached_owner(&store, "login").unwrap();
        let owner = pairing::local_owner(&store, "login", cached).unwrap();
        assert_eq!(owner, "login");
        pairing::save(&store, &grant(&owner, "explicit local folder", true)).unwrap();
        assert_eq!(pairing::load(&store, "account", "login", "origin").unwrap().unwrap().id, remote.id);
    }
    #[test]
    fn an_unavailable_native_backend_allows_direct_setup_and_pauses_an_existing_remote() {
        let root = tempfile::tempdir().unwrap();
        let native = Arc::new(Protected::default());
        let store = MacProjectStore::new(root.path().into(), native.clone());
        let remote = grant("shared-account", "shared folder", false);
        pairing::save(&store, &remote).unwrap();
        native.unavailable.store(true, Ordering::Relaxed);
        let paused = pairing::load(&store, "shared-account", "login", "origin").unwrap().unwrap();
        assert_eq!(paused.id, remote.id);
        assert!(paused.device_token.is_empty());
        assert!(pairing::load(&store, "local-login", "login", "origin").unwrap().is_none());
        let local = grant("local-login", "local folder", true);
        pairing::save(&store, &local).unwrap();
        assert_eq!(pairing::load(&store, "local-login", "login", "origin").unwrap().unwrap().id, local.id);
        assert!(pairing::save(&store, &grant("new-share", "other folder", false)).is_err());
        assert!(pairing::disconnect(&store, "local-login", "origin", Some("local-login")).unwrap());
        native.unavailable.store(false, Ordering::Relaxed);
        assert_eq!(
            pairing::load(&store, "shared-account", "login", "origin").unwrap().unwrap().device_token,
            remote.device_token
        );
    }
    #[test]
    fn a_readable_owner_alias_and_global_grant_cannot_mask_an_unreadable_scoped_grant() {
        use super::super::ProjectStorage;

        let root = tempfile::tempdir().unwrap();
        let native = Arc::new(Protected::default());
        let old = grant("account", "previous remote project", false);
        let global = grant("login", "older global project", false);
        let key = format!("{GRANT}account");
        native.native.set(&format!("{ALIAS}login"), "account").unwrap();
        native.native.set(&key, &serde_json::to_string(&old).unwrap()).unwrap();
        native.native.set(GRANT_KEY, &serde_json::to_string(&global).unwrap()).unwrap();
        *native.denied_key.lock().unwrap() = Some(key);
        let store = MacProjectStore::new(root.path().into(), native.clone());
        assert!(pairing::load(&store, "account", "login", "origin").unwrap().is_none());
        let cached = pairing::cached_owner(&store, "login").unwrap();
        assert_eq!(cached.as_deref(), Some("account"));
        let owner = pairing::local_owner(&store, "login", cached).unwrap();
        assert_eq!(owner, "login");
        let local = grant(&owner, "new local selection", true);
        pairing::remember_owner(&store, "login", &owner).unwrap();
        pairing::save(&store, &local).unwrap();

        *native.denied_key.lock().unwrap() = None;
        assert!(pairing::load(&store, "account", "login", "origin").unwrap().is_none());
        store.retry_legacy();
        assert_eq!(pairing::load(&store, "account", "login", "origin").unwrap().unwrap().id, old.id);
        pairing::verified(&store, "login", "account").unwrap();
        assert_eq!(pairing::load(&store, "login", "login", "origin").unwrap().unwrap().id, local.id);
        assert!(native.native.get(GRANT_KEY).unwrap().is_some());
    }
    #[test]
    fn a_cleared_owner_cannot_resurrect_from_an_unreadable_global_legacy_grant() {
        let root = tempfile::tempdir().unwrap();
        let native = Arc::new(Protected::default());
        let remote = grant("old-login", "legacy path", false);
        native.native.set(GRANT_KEY, &serde_json::to_string(&remote).unwrap()).unwrap();
        native.denied.store(true, Ordering::Relaxed);
        let store = MacProjectStore::new(root.path().into(), native.clone());
        pairing::forget_legacy(&store, "old-login", "origin").unwrap();
        pairing::forget(&store, "old-login").unwrap();
        drop(store);
        native.denied.store(false, Ordering::Relaxed);
        let store = MacProjectStore::new(root.path().into(), native.clone());
        assert!(pairing::load(&store, "old-login", "old-login", "origin").unwrap().is_none());
        assert!(native.native.get(GRANT_KEY).unwrap().is_some());
        let chosen = grant("old-login", "new authorized folder", true);
        pairing::save(&store, &chosen).unwrap();
        assert_eq!(pairing::load(&store, "old-login", "old-login", "origin").unwrap().unwrap().id, chosen.id);
    }

    #[test]
    fn disconnect_commits_for_a_damaged_grant_even_when_an_auxiliary_write_fails() {
        let root = tempfile::tempdir().unwrap();
        let store = MacProjectStore::new(root.path().into(), Arc::new(Protected::default()));
        let local = grant("owner", "selected folder", true);
        pairing::save(&store, &local).unwrap();
        fs::write(store.path(&format!("{GRANT}owner")), b"invalid record").unwrap();
        fs::create_dir(store.path(&format!("{ALIAS}login"))).unwrap();
        assert!(!pairing::disconnect(&store, "owner", "origin", Some("login")).unwrap());
        assert!(pairing::load(&store, "owner", "login", "origin").unwrap().is_none());
        use super::super::ProjectStorage;
        assert!(store.retired("owner").unwrap() && store.retired("login").unwrap());
    }
}
