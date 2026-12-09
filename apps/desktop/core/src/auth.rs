//! Access tokens for the gateway (ARCHITECTURE.md, "Connection and auth").
//!
//! The client only sees [`TokenProvider`]: a token for the upgrade request, and a fresh one
//! on `auth.expiring`, before expiry, and after a `4401`. Locally, [`DevTokenProvider`]
//! hands out the gateway's static dev token, kept in the OS credential store (Windows
//! Credential Manager) rather than in the settings file. [`crate::oauth`] is the browser
//! sign-in for a deployed stage (Google or Cognito: OAuth with PKCE, refresh token in the
//! credential store) behind the same trait; nothing else changes.

mod login_recovery;
pub use login_recovery::RecoverableLoginStore;

use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Token {
    pub access_token: String,
    /// None for tokens that do not expire (the dev token).
    pub expires_at: Option<SystemTime>,
}

#[derive(Debug, Clone, thiserror::Error, PartialEq, Eq)]
pub enum AuthError {
    #[error("not signed in: {0}")]
    NotSignedIn(String),
    #[error("credential store: {0}")]
    Store(String),
    #[error("the credential store requires user interaction")]
    InteractionRequired,
}

pub trait TokenProvider: Send + Sync {
    /// Identifies the local login that owns a saved display preference, without refreshing it.
    fn stored_login_id(&self) -> Option<String> {
        None
    }
    /// The authenticated login will be forgotten at application exit.
    fn session_only(&self) -> bool {
        false
    }
    /// The token to connect with.
    fn current(&self) -> BoxFuture<'_, Result<Token, AuthError>>;
    /// A new token: before the current one expires, or after the gateway rejected it.
    fn refresh(&self) -> BoxFuture<'_, Result<Token, AuthError>>;
}

/// Where secrets live. The OS store in the app, memory in tests.
pub trait SecretStore: Send + Sync {
    fn get(&self, key: &str) -> Result<Option<String>, AuthError>;
    fn set(&self, key: &str, value: &str) -> Result<(), AuthError>;
    fn delete(&self, key: &str) -> Result<(), AuthError>;

    fn login_value(&self, _login: &str, field: &str) -> Result<Option<String>, AuthError> {
        self.get(field)
    }
    fn save_login(
        &self,
        key: &str,
        user_key: Option<&str>,
        credential: &str,
        user: &str,
    ) -> Result<(), AuthError> {
        if let Some(user_key) = user_key {
            save_login(self, key, user_key, credential, user)
        } else {
            self.set(key, credential)
        }
    }
    fn rotate_login(&self, key: &str, _previous: &str, credential: &str) -> Result<(), AuthError> {
        self.set(key, credential)
    }
    fn retire_login(
        &self,
        key: &str,
        user_key: Option<&str>,
        revoke: bool,
    ) -> (Option<String>, Result<(), AuthError>) {
        let previous = if revoke { self.get(key).ok().flatten() } else { None };
        let credential = self.delete(key);
        let user = user_key.map_or(Ok(()), |key| self.delete(key));
        (previous, credential.and(user))
    }
    fn login_is_session_only(&self, _key: &str) -> bool {
        false
    }
}

/// The refresh key's presence marks a complete sign-in. Keep it absent while changing the
/// displayed identity, including during rollback after a partial credential-store write.
fn save_login<S: SecretStore + ?Sized>(
    store: &S,
    refresh_key: &str,
    user_key: &str,
    refresh: &str,
    user: &str,
) -> Result<(), AuthError> {
    let previous = store.get(refresh_key)?.zip(store.get(user_key)?);
    store.delete(refresh_key)?;
    let saved = store.set(user_key, user).and_then(|()| store.set(refresh_key, refresh));
    if saved.is_err() && store.delete(refresh_key).is_ok() {
        match previous {
            Some((old_refresh, old_user)) if store.set(user_key, &old_user).is_ok() => {
                let _ = store.set(refresh_key, &old_refresh);
            }
            _ => {
                let _ = store.delete(user_key);
            }
        }
    }
    saved
}

#[derive(Clone)]
struct LoginMetadata {
    user: String,
    id: String,
}

#[derive(Default)]
enum LoginLookup {
    #[default]
    Unknown,
    Ready(Option<LoginMetadata>),
    Unavailable {
        at: Instant,
        error: AuthError,
        fallback: Option<LoginMetadata>,
    },
}

impl LoginLookup {
    fn matching(&mut self, id: &str) -> Option<&mut LoginMetadata> {
        match self {
            Self::Ready(Some(login)) | Self::Unavailable { fallback: Some(login), .. } if login.id == id => {
                Some(login)
            }
            _ => None,
        }
    }
}

const LOGIN_LOOKUP_RETRY: Duration = Duration::from_secs(60);

fn defer_login_retry(error: &AuthError, elapsed: Duration) -> bool {
    matches!(error, AuthError::InteractionRequired) || elapsed < LOGIN_LOOKUP_RETRY
}

type RotationObserver = fn(&str, &str);
static ROTATION_OBSERVER: std::sync::OnceLock<RotationObserver> = std::sync::OnceLock::new();
/// Observe only hashed login fingerprints to keep account-local files usable across token rotation.
pub fn observe_login_rotations(observer: RotationObserver) {
    let _ = ROTATION_OBSERVER.set(observer);
}

/// Settings and provider selection share the display identity. An actual token
/// refresh still obtains the credential from the OS.
pub(crate) struct StoredLogin {
    store: Arc<dyn SecretStore>,
    pub(crate) key: String,
    pub(crate) user_key: Option<String>,
    lookup: Mutex<LoginLookup>,
}

impl StoredLogin {
    pub(crate) fn new(store: Arc<dyn SecretStore>, key: String, user_key: Option<String>) -> Self {
        Self { store, key, user_key, lookup: Mutex::new(LoginLookup::Unknown) }
    }

    fn fingerprint(&self, credential: &str) -> String {
        crate::api::sha256_hex(format!("{}\n{credential}", self.key).as_bytes())
    }

    fn metadata(&self) -> Option<LoginMetadata> {
        let mut lookup = self.lookup.lock().unwrap();
        match &*lookup {
            LoginLookup::Ready(value) => return value.clone(),
            LoginLookup::Unavailable { at, error, fallback } if defer_login_retry(error, at.elapsed()) => {
                return fallback.clone();
            }
            _ => {}
        }
        let id = match self.store.login_value(&self.key, &self.key) {
            Ok(Some(credential)) => self.fingerprint(&credential),
            Ok(None) => {
                *lookup = LoginLookup::Ready(None);
                return None;
            }
            Err(error) => {
                *lookup = LoginLookup::Unavailable { at: Instant::now(), error, fallback: None };
                return None;
            }
        };
        let user = self.user_key.as_ref().map(|key| self.store.login_value(&self.key, key)).transpose();
        let value = match user {
            Ok(user) => LoginMetadata { user: user.flatten().unwrap_or_default(), id },
            Err(error) => {
                // The credential still belongs to this provider when its optional display
                // name is locked. An explicit retry can reload the name.
                let fallback = Some(LoginMetadata { user: String::new(), id });
                *lookup = LoginLookup::Unavailable { at: Instant::now(), error, fallback: fallback.clone() };
                return fallback;
            }
        };
        *lookup = LoginLookup::Ready(Some(value.clone()));
        Some(value)
    }

    pub(crate) fn signed_in_as(&self) -> Option<String> {
        self.metadata().map(|login| login.user)
    }

    pub(crate) fn id(&self) -> Option<String> {
        self.metadata().map(|login| login.id)
    }

    pub(crate) fn session_only(&self) -> bool {
        self.store.login_is_session_only(&self.key)
    }

    pub(crate) fn retry_lookup(&self) {
        let mut lookup = self.lookup.lock().unwrap();
        if matches!(*lookup, LoginLookup::Unavailable { .. }) {
            *lookup = LoginLookup::Unknown;
        }
    }

    pub(crate) fn credential(&self) -> Result<Option<String>, AuthError> {
        let mut lookup = self.lookup.lock().unwrap();
        if let LoginLookup::Unavailable { at, error, fallback: None } = &*lookup
            && defer_login_retry(error, at.elapsed())
        {
            return Err(error.clone());
        }
        match self.store.login_value(&self.key, &self.key) {
            Ok(value) => {
                // A genuine token read can observe an external change to the OS store.
                if !value.as_deref().is_some_and(|token| lookup.matching(&self.fingerprint(token)).is_some())
                {
                    *lookup = LoginLookup::Unknown;
                }
                Ok(value)
            }
            Err(error) => {
                *lookup =
                    LoginLookup::Unavailable { at: Instant::now(), error: error.clone(), fallback: None };
                Err(error)
            }
        }
    }

    pub(crate) fn save(&self, credential: &str, user: &str) -> Result<(), AuthError> {
        let mut lookup = self.lookup.lock().unwrap();
        *lookup = LoginLookup::Unknown;
        self.store.save_login(&self.key, self.user_key.as_deref(), credential, user)?;
        *lookup =
            LoginLookup::Ready(Some(LoginMetadata { user: user.into(), id: self.fingerprint(credential) }));
        Ok(())
    }

    pub(crate) fn rotate(&self, previous: &str, rotated: &str) -> Result<(), AuthError> {
        let mut lookup = self.lookup.lock().unwrap();
        let mut previous_lookup = std::mem::take(&mut *lookup);
        if let Some(observer) = ROTATION_OBSERVER.get() {
            // Bind the new fingerprint before committing the credential, so a restart cannot strand
            // this sign-in's journal. Both credentials belong to this provider's authenticated refresh.
            observer(&self.fingerprint(previous), &self.fingerprint(rotated));
        }
        self.store.rotate_login(&self.key, previous, rotated)?;
        if let Some(login) = previous_lookup.matching(&self.fingerprint(previous)) {
            login.id = self.fingerprint(rotated);
            *lookup = previous_lookup;
        }
        Ok(())
    }

    pub(crate) fn clear(&self) -> (Option<String>, Result<(), AuthError>) {
        let mut lookup = self.lookup.lock().unwrap();
        *lookup = LoginLookup::Unknown;
        let (previous, result) = self.store.retire_login(&self.key, self.user_key.as_deref(), true);
        if result.is_ok() {
            *lookup = LoginLookup::Ready(None);
        }
        (previous, result)
    }

    pub(crate) fn delete_credential(&self) -> Result<(), AuthError> {
        let mut lookup = self.lookup.lock().unwrap();
        *lookup = LoginLookup::Unknown;
        self.store.retire_login(&self.key, None, false).1?;
        *lookup = LoginLookup::Ready(None);
        Ok(())
    }
}

/// Windows Credential Manager and the macOS Keychain, through `keyring`.
pub struct OsSecretStore {
    service: String,
}

impl OsSecretStore {
    pub fn new(service: impl Into<String>) -> Self {
        Self { service: service.into() }
    }

    fn error(error: keyring::Error) -> AuthError {
        #[cfg(target_os = "macos")]
        match &error {
            keyring::Error::NoStorageAccess(_) => return AuthError::InteractionRequired,
            keyring::Error::PlatformFailure(cause) => {
                if let Some(status) = cause.downcast_ref::<security_framework::base::Error>()
                    && matches!(status.code(), -128 | -25293 | -25308 | -25315)
                {
                    return AuthError::InteractionRequired;
                }
            }
            _ => {}
        }
        AuthError::Store(error.to_string())
    }

    fn entry(&self, key: &str) -> Result<keyring::Entry, AuthError> {
        #[cfg(target_os = "macos")]
        {
            // The file-based login Keychain's interaction policy belongs to this process.
            // Set it before the first native entry, and keep it off for all threads and writes.
            static POLICY: std::sync::OnceLock<i32> = std::sync::OnceLock::new();
            let status = POLICY.get_or_init(|| unsafe {
                security_framework_sys::keychain::SecKeychainSetUserInteractionAllowed(0)
            });
            if *status != 0 {
                return Err(AuthError::InteractionRequired);
            }
        }
        keyring::Entry::new(&self.service, key).map_err(Self::error)
    }
}

impl SecretStore for OsSecretStore {
    fn get(&self, key: &str) -> Result<Option<String>, AuthError> {
        match self.entry(key)?.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(Self::error(e)),
        }
    }

    fn set(&self, key: &str, value: &str) -> Result<(), AuthError> {
        self.entry(key)?.set_password(value).map_err(Self::error)
    }

    fn delete(&self, key: &str) -> Result<(), AuthError> {
        match self.entry(key)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(Self::error(e)),
        }
    }
}

#[derive(Default)]
pub struct MemorySecretStore(Mutex<std::collections::HashMap<String, String>>);

impl SecretStore for MemorySecretStore {
    fn get(&self, key: &str) -> Result<Option<String>, AuthError> {
        Ok(self.0.lock().unwrap().get(key).cloned())
    }

    fn set(&self, key: &str, value: &str) -> Result<(), AuthError> {
        self.0.lock().unwrap().insert(key.into(), value.into());
        Ok(())
    }

    fn delete(&self, key: &str) -> Result<(), AuthError> {
        self.0.lock().unwrap().remove(key);
        Ok(())
    }
}

pub const DEV_TOKEN_KEY: &str = "gateway-dev-token";

/// The gateway's `COPILOT_DEV_TOKEN`, entered in the settings screen.
pub struct DevTokenProvider {
    login: StoredLogin,
}

impl DevTokenProvider {
    pub fn new(store: Arc<dyn SecretStore>) -> Self {
        Self { login: StoredLogin::new(store, DEV_TOKEN_KEY.into(), None) }
    }

    pub fn save(&self, token: &str) -> Result<(), AuthError> {
        if token.trim().is_empty() {
            self.login.delete_credential()
        } else {
            self.login.save(token.trim(), "")
        }
    }

    pub fn is_set(&self) -> bool {
        self.login.id().is_some()
    }

    pub fn retry_login_lookup(&self) {
        self.login.retry_lookup();
    }

    fn read(&self) -> Result<Token, AuthError> {
        match self.login.credential()? {
            Some(t) => Ok(Token { access_token: t, expires_at: None }),
            None => Err(AuthError::NotSignedIn("set the gateway dev token in Settings".into())),
        }
    }
}

impl TokenProvider for DevTokenProvider {
    fn stored_login_id(&self) -> Option<String> {
        self.login.id()
    }

    fn session_only(&self) -> bool {
        self.login.session_only()
    }

    fn current(&self) -> BoxFuture<'_, Result<Token, AuthError>> {
        Box::pin(async move { self.read() })
    }

    /// The dev token never expires; refreshing re-reads it, which picks up a token changed in
    /// the settings during a call.
    fn refresh(&self) -> BoxFuture<'_, Result<Token, AuthError>> {
        Box::pin(async move { self.read() })
    }
}

/// A fixed list of tokens, one per refresh; for tests.
pub struct StaticTokens {
    tokens: Mutex<std::collections::VecDeque<Token>>,
    pub refreshes: std::sync::atomic::AtomicUsize,
}

impl StaticTokens {
    pub fn new(tokens: Vec<Token>) -> Self {
        Self { tokens: Mutex::new(tokens.into()), refreshes: Default::default() }
    }

    pub fn one(token: &str) -> Self {
        Self::new(vec![Token { access_token: token.into(), expires_at: None }])
    }
}

impl TokenProvider for StaticTokens {
    fn current(&self) -> BoxFuture<'_, Result<Token, AuthError>> {
        Box::pin(async move {
            self.tokens
                .lock()
                .unwrap()
                .front()
                .cloned()
                .ok_or_else(|| AuthError::NotSignedIn("no token".into()))
        })
    }

    fn refresh(&self) -> BoxFuture<'_, Result<Token, AuthError>> {
        Box::pin(async move {
            self.refreshes.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let mut q = self.tokens.lock().unwrap();
            if q.len() > 1 {
                q.pop_front();
            }
            q.front().cloned().ok_or_else(|| AuthError::NotSignedIn("no token".into()))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct CountingStore {
        inner: MemorySecretStore,
        reads: std::sync::atomic::AtomicUsize,
        denied: Mutex<Option<String>>,
    }

    impl SecretStore for CountingStore {
        fn get(&self, key: &str) -> Result<Option<String>, AuthError> {
            self.reads.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if self.denied.lock().unwrap().as_deref() == Some(key) {
                return Err(AuthError::InteractionRequired);
            }
            self.inner.get(key)
        }
        fn set(&self, key: &str, value: &str) -> Result<(), AuthError> {
            self.inner.set(key, value)
        }
        fn delete(&self, key: &str) -> Result<(), AuthError> {
            self.inner.delete(key)
        }
    }

    #[test]
    fn concurrent_reads_share_identity_and_rotation_keeps_existing_fingerprints() {
        use std::sync::atomic::Ordering::SeqCst;

        let store = Arc::new(CountingStore::default());
        store.set("refresh", "old").unwrap();
        store.set("user", "Sam").unwrap();
        let login = StoredLogin::new(store.clone(), "refresh".into(), Some("user".into()));
        let expected = crate::api::sha256_hex(b"refresh\nold");
        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    assert_eq!(login.signed_in_as().as_deref(), Some("Sam"));
                    assert_eq!(login.id().as_ref(), Some(&expected));
                });
            }
        });
        assert_eq!(store.reads.load(SeqCst), 2);
        login.rotate("old", "rotated").unwrap();
        assert_eq!(login.id(), Some(crate::api::sha256_hex(b"refresh\nrotated")));
        assert_eq!(login.signed_in_as().as_deref(), Some("Sam"));
        assert_eq!(store.reads.load(SeqCst), 2);
        assert_eq!(login.clear().0.as_deref(), Some("rotated"));
        assert!(login.id().is_none());
        login.save("other", "Alex").unwrap();
        assert_eq!(login.id(), Some(crate::api::sha256_hex(b"refresh\nother")));
        assert_eq!(login.signed_in_as().as_deref(), Some("Alex"));
    }

    #[test]
    fn a_denied_lookup_is_shared_and_can_be_retried_without_losing_the_login() {
        use std::sync::atomic::Ordering::SeqCst;

        let store = Arc::new(CountingStore::default());
        store.set("refresh", "token").unwrap();
        store.set("user", "Sam").unwrap();
        let login = StoredLogin::new(store.clone(), "refresh".into(), Some("user".into()));
        *store.denied.lock().unwrap() = Some("refresh".into());
        assert!(login.signed_in_as().is_none());
        assert!(login.id().is_none());
        assert_eq!(login.credential(), Err(AuthError::InteractionRequired));
        assert!(defer_login_retry(&AuthError::InteractionRequired, LOGIN_LOOKUP_RETRY * 2));
        assert!(!defer_login_retry(
            &AuthError::Store("temporarily unavailable".into()),
            LOGIN_LOOKUP_RETRY * 2
        ));
        assert_eq!(store.reads.load(SeqCst), 1);

        // The display field has its own ACL. Its denial must not change which provider
        // holds this login or make a genuine token read trigger another name prompt.
        *store.denied.lock().unwrap() = Some("user".into());
        login.retry_lookup();
        assert_eq!(login.signed_in_as().as_deref(), Some(""));
        assert_eq!(login.id(), Some(crate::api::sha256_hex(b"refresh\ntoken")));
        assert_eq!(login.credential().unwrap().as_deref(), Some("token"));
        assert_eq!(login.signed_in_as().as_deref(), Some(""));
        assert_eq!(store.reads.load(SeqCst), 4);
        *store.denied.lock().unwrap() = None;
        login.retry_lookup();
        assert_eq!(login.signed_in_as().as_deref(), Some("Sam"));
        assert_eq!(store.reads.load(SeqCst), 6);
    }

    #[tokio::test]
    async fn dev_token_round_trips_through_the_store() {
        let store = Arc::new(MemorySecretStore::default());
        let p = DevTokenProvider::new(store.clone());
        assert!(matches!(p.current().await, Err(AuthError::NotSignedIn(_))));
        p.save("  dev-token-0123456789  ").unwrap();
        assert_eq!(p.current().await.unwrap().access_token, "dev-token-0123456789");
        assert_eq!(p.refresh().await.unwrap().expires_at, None);
        p.save("").unwrap();
        assert!(!p.is_set());
    }
}
