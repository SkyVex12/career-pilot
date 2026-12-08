//! Driven by scripts/macos-lifecycle-keychain.py on a disposable macOS Actions runner.

use copilot_client::api::sha256_hex;
use copilot_client::auth::{AuthError, BoxFuture, OsSecretStore, SecretStore, TokenProvider};
use copilot_client::emailauth::{ApiBase, EmailTokenProvider};
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Barrier};

struct ObservedStore {
    native: OsSecretStore,
    reads: AtomicUsize,
}

impl SecretStore for ObservedStore {
    fn get(&self, key: &str) -> Result<Option<String>, AuthError> {
        self.reads.fetch_add(1, Ordering::SeqCst);
        self.native.get(key)
    }

    fn set(&self, key: &str, value: &str) -> Result<(), AuthError> {
        self.native.set(key, value)
    }

    fn delete(&self, key: &str) -> Result<(), AuthError> {
        self.native.delete(key)
    }
}

struct NoNetwork;
impl ApiBase for NoNetwork {
    fn api_url(&self) -> BoxFuture<'_, Result<String, String>> {
        panic!("Missing Keychain credentials must stop authentication before any network request")
    }
}

fn check_focus_reads(provider: &EmailTokenProvider, address: Option<&str>, login_id: Option<&str>) {
    let start = Barrier::new(6);
    std::thread::scope(|scope| {
        for _ in 0..6 {
            scope.spawn(|| {
                start.wait();
                for _ in 0..3 {
                    assert_eq!(provider.signed_in_as().as_deref(), address);
                    assert_eq!(provider.stored_login_id().as_deref(), login_id);
                }
            });
        }
    });
}

#[tokio::test]
#[ignore = "requires the macOS CI runner's disposable user Keychain"]
async fn repeated_login_metadata_reads() {
    assert_eq!(std::env::consts::OS, "macos");
    assert_eq!(std::env::var("GITHUB_ACTIONS").as_deref(), Ok("true"));
    let keychain = std::env::var("CORUBY_TEST_KEYCHAIN").unwrap();
    let service = std::env::var("CORUBY_TEST_SERVICE").unwrap();
    assert!(service.starts_with("com.coruby.test.login."));
    let default =
        Command::new("/usr/bin/security").args(["default-keychain", "-d", "user"]).output().unwrap();
    assert!(default.status.success());
    let path = std::str::from_utf8(&default.stdout).unwrap().trim().trim_matches('"');
    assert_eq!(Path::new(path).canonicalize().unwrap(), Path::new(&keychain).canonicalize().unwrap());

    // Use the production store directly. Only CoRuby's own adapter may decide how
    // to handle a read or write that would otherwise bring up a password dialog.
    let store = Arc::new(ObservedStore { native: OsSecretStore::new(service), reads: AtomicUsize::new(0) });
    let fresh_key = format!("fresh-{}", uuid::Uuid::now_v7());
    assert!(store.native.get(&fresh_key).unwrap().is_none());
    for generation in ["first", "second"] {
        store.native.set(&fresh_key, generation).unwrap();
        assert_eq!(store.native.get(&fresh_key).unwrap().as_deref(), Some(generation));
    }
    store.native.delete(&fresh_key).unwrap();
    assert!(store.native.get(&fresh_key).unwrap().is_none());

    let accepted = EmailTokenProvider::new("accepted", Arc::new(NoNetwork), store.clone());
    let address = "qa@example.invalid";
    let refresh_key = "email-refresh:accepted";
    let id = {
        let token = uuid::Uuid::now_v7().to_string();
        store.set(refresh_key, &token).unwrap();
        store.set("email-user:accepted", address).unwrap();
        sha256_hex(format!("{refresh_key}\n{token}").as_bytes())
    };
    #[cfg(target_os = "macos")]
    {
        // Read the native setting without modifying it. This distinguishes production
        // suppression from an unattended host that happens to deny a request without UI.
        let mut allowed = 1u8;
        let status =
            unsafe { security_framework_sys::keychain::SecKeychainGetUserInteractionAllowed(&mut allowed) };
        assert_eq!(status, 0);
        assert_eq!(allowed, 0, "the desktop must disable automatic Keychain dialogs");
    }
    check_focus_reads(&accepted, Some(address), Some(&id));
    assert_eq!(store.reads.load(Ordering::SeqCst), 2, "one refresh and one address lookup");

    // Derived account metadata cannot authorize a request after the source credential disappears.
    store.native.delete(refresh_key).unwrap();
    assert!(matches!(accepted.current().await, Err(AuthError::NotSignedIn(_))));
    let before = store.reads.load(Ordering::SeqCst);
    assert_eq!(before, 3, "an authenticated request must use the Keychain");

    // The wrapper seeded this item for /usr/bin/security only. Distinguish an
    // actual ACL failure from a missing item before counting attempted accesses.
    assert!(matches!(store.native.get("email-refresh:restricted"), Err(AuthError::InteractionRequired)));
    let restricted = EmailTokenProvider::new("restricted", Arc::new(NoNetwork), store.clone());
    check_focus_reads(&restricted, None, None);
    assert_eq!(store.reads.load(Ordering::SeqCst) - before, 1, "one denied authorization attempt");
    assert!(restricted.current().await.is_err());
    assert!(store.native.set("email-refresh:restricted", "synthetic-replacement").is_err());

    // Legacy Keychains may allow deleting an item without allowing its secret to be read.
    let deletion = "restricted-deletion";
    assert!(matches!(store.native.get(deletion), Err(AuthError::InteractionRequired)));
    match store.native.delete(deletion) {
        Ok(()) => assert!(store.native.get(deletion).unwrap().is_none()),
        Err(AuthError::InteractionRequired) => {
            assert!(matches!(store.native.get(deletion), Err(AuthError::InteractionRequired)));
        }
        Err(error) => panic!("Unexpected Keychain delete error: {error}"),
    }

    // macOS has a separate password UI for unlocking a Keychain. The accepted item
    // is still present; an active read must stop promptly while its Keychain is locked.
    assert!(Command::new("/usr/bin/security").args(["lock-keychain", &keychain]).status().unwrap().success());
    assert!(matches!(store.native.get("email-user:accepted"), Err(AuthError::InteractionRequired)));
}
