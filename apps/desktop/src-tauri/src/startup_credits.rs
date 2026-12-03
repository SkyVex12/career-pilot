//! The title bar can paint the last confirmed balance before the account API answers.
use std::sync::Mutex;

use copilot_client::{api::ApiError, auth::SecretStore};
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
pub(crate) struct StartupCredits {
    // Serializes logout with late responses and stays stable through token refreshes.
    revision: Mutex<u64>,
}

impl StartupCredits {
    pub(crate) fn revision(&self) -> u64 {
        *self.revision.lock().unwrap()
    }

    pub(crate) fn change_login(&self, secrets: &dyn SecretStore) {
        let mut revision = self.revision.lock().unwrap();
        *revision += 1;
        let _ = secrets.delete(KEY);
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
        let current = self.revision.lock().unwrap();
        if revision != *current {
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
        restarted.change_login(&secrets);
        restarted.record(0, &secrets, "stage", "login A", &totals);
        assert!(restarted.load(&secrets, "stage", "login A").is_none());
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
