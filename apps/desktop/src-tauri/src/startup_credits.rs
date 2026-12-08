//! The title bar can paint the last confirmed balance before the account API answers.
use std::sync::{Arc, Mutex};

use copilot_client::api::ApiError;
use copilot_client::auth::{AuthError, BoxFuture, SecretStore, Token, TokenProvider};
use serde::{Deserialize, Serialize};
use serde_json::Value;

const KEY: &str = "last-known-credits-v1";

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub(crate) struct Balance {
    remaining_minutes: f64,
    as_of: String,
}

#[derive(Deserialize, Serialize)]
struct Receipt {
    origin: String,
    login: String,
    balance: Balance,
}

#[derive(Default)]
struct LoginState {
    revision: u64,
    pending: usize,
}

#[derive(Default)]
pub(crate) struct StartupCredits {
    login: Mutex<LoginState>,
}

/// Even a 401 retry or a token refresh that began before sign-out must use the original login.
struct ScopedTokens {
    login: Arc<StartupCredits>,
    revision: u64,
    provider: Arc<dyn TokenProvider>,
}

impl ScopedTokens {
    fn check(&self) -> Result<(), AuthError> {
        if self.login.active_revision() == Some(self.revision) {
            Ok(())
        } else {
            Err(AuthError::NotSignedIn("Your sign-in changed. Reopen this page.".into()))
        }
    }

    fn token(&self, refresh: bool) -> BoxFuture<'_, Result<Token, AuthError>> {
        Box::pin(async move {
            self.check()?;
            let token = if refresh { self.provider.refresh().await } else { self.provider.current().await };
            self.check()?;
            token
        })
    }
}

impl TokenProvider for ScopedTokens {
    fn stored_login_id(&self) -> Option<String> {
        self.login.with_login(|scope| {
            (scope == Some(self.revision)).then(|| self.provider.stored_login_id()).flatten()
        })
    }
    fn current(&self) -> BoxFuture<'_, Result<Token, AuthError>> {
        self.token(false)
    }
    fn refresh(&self) -> BoxFuture<'_, Result<Token, AuthError>> {
        self.token(true)
    }
}

impl StartupCredits {
    /// Read the saved settings and credentials as one snapshot relative to local sign-in changes.
    pub(crate) fn with_login<T>(&self, read: impl FnOnce(Option<u64>) -> T) -> T {
        let login = self.login.lock().unwrap();
        read((login.pending == 0).then_some(login.revision))
    }

    pub(crate) fn active_revision(&self) -> Option<u64> {
        self.with_login(|scope| scope)
    }

    pub(crate) fn scoped(
        self: &Arc<Self>,
        revision: u64,
        provider: Arc<dyn TokenProvider>,
    ) -> Arc<dyn TokenProvider> {
        Arc::new(ScopedTokens { login: self.clone(), revision, provider })
    }

    pub(crate) fn begin_change(&self, secrets: &dyn SecretStore) -> u64 {
        self.begin_change_if(None, secrets).unwrap()
    }

    pub(crate) fn begin_change_if(&self, expected: Option<u64>, secrets: &dyn SecretStore) -> Option<u64> {
        let mut login = self.login.lock().unwrap();
        if expected.is_some_and(|revision| login.pending != 0 || login.revision != revision) {
            return None;
        }
        login.revision += 1;
        login.pending += 1;
        let _ = secrets.delete(KEY);
        Some(login.revision)
    }

    pub(crate) fn finish_change(&self) -> Option<u64> {
        let mut login = self.login.lock().unwrap();
        login.pending -= 1;
        (login.pending == 0).then_some(login.revision)
    }

    pub(crate) fn load(&self, secrets: &dyn SecretStore, origin: &str, login: &str) -> Option<Balance> {
        let text = secrets.get(KEY).ok().flatten()?;
        let receipt: Receipt = serde_json::from_str(&text).ok()?;
        (receipt.origin == origin && receipt.login == login).then_some(receipt.balance)
    }

    pub(crate) fn record(
        &self,
        revision: u64,
        secrets: &dyn SecretStore,
        origin: &str,
        login: &str,
        result: &Result<Value, ApiError>,
    ) {
        let totals = match result {
            Ok(value) => Some(value),
            Err(error) if matches!(error.status(), Some(401 | 403)) => None,
            Err(_) => return,
        };
        let current = self.login.lock().unwrap();
        if current.pending != 0 || revision != current.revision {
            return;
        }
        let balance = totals
            .filter(|v| v.get("session_id").is_some_and(Value::is_null))
            .and_then(|v| serde_json::from_value::<Balance>(v.clone()).ok())
            .filter(|b| b.remaining_minutes.is_finite() && b.remaining_minutes >= 0.0 && !b.as_of.is_empty());
        let Some(balance) = balance else {
            let _ = secrets.delete(KEY);
            return;
        };
        // Idle polls often report the same balance. Keep the time of the saved observation.
        if self.load(secrets, origin, login).is_some_and(|b| b.remaining_minutes == balance.remaining_minutes)
        {
            return;
        }
        let receipt = Receipt { origin: origin.into(), login: login.into(), balance };
        if let Ok(text) = serde_json::to_string(&receipt) {
            let _ = secrets.set(KEY, &text);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use copilot_client::auth::MemorySecretStore;
    use serde_json::json;

    #[test]
    fn balance_survives_a_restart_only_for_the_same_login_and_deployment() {
        let secrets = MemorySecretStore::default();
        let credits = StartupCredits::default();
        let totals = Ok(json!({"remaining_minutes":0, "as_of":"2026-12-02T14:00:00Z", "session_id":null}));
        credits.record(0, &secrets, "stage", "login A", &totals);
        let restarted = StartupCredits::default();
        assert_eq!(restarted.load(&secrets, "stage", "login A").unwrap().remaining_minutes, 0.0);
        assert!(restarted.load(&secrets, "another stage", "login A").is_none());
        assert!(restarted.load(&secrets, "stage", "login B").is_none());
        restarted.begin_change(&secrets);
        restarted.finish_change();
        restarted.record(0, &secrets, "stage", "login A", &totals);
        assert!(restarted.load(&secrets, "stage", "login A").is_none());
    }

    #[tokio::test]
    async fn pending_changes_block_old_clients_and_new_clients_until_cleanup_finishes() {
        use copilot_client::auth::DevTokenProvider;
        let secrets = Arc::new(MemorySecretStore::default());
        let credits = Arc::new(StartupCredits::default());
        let provider = Arc::new(DevTokenProvider::new(secrets.clone()));
        provider.save("first").unwrap();
        let first = credits.scoped(credits.active_revision().unwrap(), provider.clone());
        assert_eq!(first.current().await.unwrap().access_token, "first");
        credits.begin_change(secrets.as_ref());
        let next = credits.begin_change(secrets.as_ref());
        provider.save("second").unwrap();
        assert_eq!(credits.active_revision(), None);
        assert!(first.current().await.is_err());
        assert!(first.stored_login_id().is_none());
        let second = credits.scoped(next, provider);
        assert!(second.current().await.is_err());
        let totals = Ok(json!({"remaining_minutes":7, "as_of":"now", "session_id":null}));
        credits.record(next, secrets.as_ref(), "stage", "second", &totals);
        assert!(credits.load(secrets.as_ref(), "stage", "second").is_none());
        assert_eq!(credits.finish_change(), None);
        assert!(second.refresh().await.is_err());
        assert_eq!(credits.finish_change(), Some(next));
        assert!(first.refresh().await.is_err());
        assert_eq!(second.current().await.unwrap().access_token, "second");
    }

    #[tokio::test]
    async fn a_refresh_in_flight_cannot_return_a_replacement_login_to_the_old_client() {
        #[derive(Default)]
        struct Waiting {
            started: tokio::sync::Notify,
            ready: tokio::sync::Notify,
        }
        impl TokenProvider for Waiting {
            fn current(&self) -> BoxFuture<'_, Result<Token, AuthError>> {
                Box::pin(async {
                    self.started.notify_one();
                    self.ready.notified().await;
                    Ok(Token { access_token: "replacement".into(), expires_at: None })
                })
            }
            fn refresh(&self) -> BoxFuture<'_, Result<Token, AuthError>> {
                self.current()
            }
        }
        let credentials = Arc::new(Waiting::default());
        let credits = Arc::new(StartupCredits::default());
        let client = credits.scoped(0, credentials.clone());
        let (bearer, ()) = tokio::join!(client.refresh(), async {
            credentials.started.notified().await;
            credits.begin_change(&MemorySecretStore::default());
            credits.finish_change();
            credentials.ready.notify_one();
        });
        assert!(bearer.is_err());
    }

    #[test]
    fn revoked_access_or_an_unavailable_balance_discards_the_previous_receipt() {
        let secrets = MemorySecretStore::default();
        let credits = StartupCredits::default();
        let totals = Ok(json!({"remaining_minutes":12.5, "as_of":"2026-12-02T14:00:00Z", "session_id":null}));
        for replacement in [Ok(json!({"session_id":null})), Err(ApiError::Unauthorized)] {
            credits.record(0, &secrets, "stage", "login", &totals);
            credits.record(0, &secrets, "stage", "login", &Err(ApiError::Network("offline".into())));
            assert_eq!(credits.load(&secrets, "stage", "login").unwrap().remaining_minutes, 12.5);
            credits.record(0, &secrets, "stage", "login", &replacement);
            assert!(credits.load(&secrets, "stage", "login").is_none());
        }
    }
}
