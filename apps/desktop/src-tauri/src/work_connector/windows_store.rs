//! Credential Manager limits one password to 2,560 bytes. Keep ordinary grant records intact
//! and publish larger permission maps through a single atomic update to the original credential.
use base64::{Engine, engine::general_purpose::STANDARD};
use copilot_client::auth::{AuthError, SecretStore};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::sync::{Arc, Mutex};

const UNITS: usize = 1200; // UTF-16 units, leaving room within the native limit.
const MAX_PAGES: usize = 512;
const MARKER: &str = "_coruby_policy_pages_v1";
type Result<T> = std::result::Result<T, AuthError>;

fn invalid() -> AuthError {
    AuthError::Store("Couldn't read the protected project permission records.".into())
}

fn project(key: &str) -> bool {
    key.starts_with("work-project-connector-v2-") || key.starts_with("work-project-grant-v3-")
}

#[derive(Serialize, Deserialize)]
struct Pages {
    bank: bool,
    count: usize,
    digest: String,
}

fn manifest(raw: &str) -> Result<Option<(Map<String, Value>, Pages)>> {
    if !raw.contains(MARKER) {
        return Ok(None);
    }
    let mut base: Map<String, Value> = serde_json::from_str(raw).map_err(|_| invalid())?;
    let Some(entry) = base.remove(MARKER) else {
        return Ok(None);
    };
    let pages: Pages = serde_json::from_value(entry).map_err(|_| invalid())?;
    if !(1..=MAX_PAGES).contains(&pages.count) {
        return Err(invalid());
    }
    Ok(Some((base, pages)))
}

fn prefix(key: &str, bank: bool) -> String {
    format!("work-source-v1-{}-{}", copilot_client::api::sha256_hex(key.as_bytes()), u8::from(bank))
}

pub(crate) struct WindowsProjectStore {
    native: Arc<dyn SecretStore>,
    lock: Mutex<()>,
}

impl WindowsProjectStore {
    pub(crate) fn new(native: Arc<dyn SecretStore>) -> Self {
        Self { native, lock: Mutex::new(()) }
    }

    // Record the size before staging. An interrupted write or a missing page can then
    // be retired completely, even if its manifest was never published.
    fn clear_bank(&self, key: &str, bank: bool) -> Result<()> {
        let prefix = prefix(key, bank);
        let index = format!("{prefix}-count");
        let Some(raw) = self.native.get(&index)? else { return Ok(()) };
        let count = raw.parse::<usize>().ok().filter(|n| (1..=MAX_PAGES).contains(n)).ok_or_else(invalid)?;
        for i in 0..count {
            self.native.delete(&format!("{prefix}-{i}"))?;
        }
        self.native.delete(&index)
    }

    fn retire(&self, key: &str, bank: bool) {
        if self.clear_bank(key, bank).is_err() {
            tracing::warn!("Could not clean retired Windows project permission pages");
        }
    }

    fn publish(&self, key: &str, raw: &str, bank: bool) -> Result<()> {
        let mut base: Map<String, Value> = serde_json::from_str(raw).map_err(|_| invalid())?;
        if base.contains_key(MARKER) {
            return Err(invalid());
        }
        let mut extra = Map::new();
        for field in [
            "github_repository",
            "repository_bound",
            "work_context",
            "auto_approve",
            "project_auto_approve",
            "agent_access",
            "source_pins",
        ] {
            if let Some(value) = base.remove(field) {
                extra.insert(field.to_owned(), value);
            }
        }
        // Usually older apps can still open the inline folder grant. If the folder record
        // itself is too long, page its metadata as well. Bearers and pairing tickets are
        // always confined to the original protected credential.
        if json!(base).to_string().encode_utf16().count() + 150 > UNITS {
            for (field, value) in std::mem::take(&mut base) {
                if matches!(field.as_str(), "device_token" | "pairing_ticket") {
                    base.insert(field, value);
                } else {
                    extra.insert(field, value);
                }
            }
        }
        let bytes = serde_json::to_vec(&extra).map_err(|_| invalid())?;
        let encoded = STANDARD.encode(&bytes);
        let pages = Pages {
            bank,
            count: encoded.len().div_ceil(UNITS),
            digest: copilot_client::api::sha256_hex(&bytes),
        };
        if !(1..=MAX_PAGES).contains(&pages.count) {
            return Err(invalid());
        }
        base.insert(MARKER.into(), json!(pages));
        let manifest = serde_json::to_string(&base).map_err(|_| invalid())?;
        if manifest.encode_utf16().count() > UNITS {
            return Err(invalid());
        }
        self.clear_bank(key, bank)?;
        let prefix = prefix(key, bank);
        let publish = || {
            self.native.set(&format!("{prefix}-count"), &pages.count.to_string())?;
            for (i, chunk) in encoded.as_bytes().chunks(UNITS).enumerate() {
                self.native
                    .set(&format!("{prefix}-{i}"), std::str::from_utf8(chunk).map_err(|_| invalid())?)?;
            }
            self.native.set(key, &manifest)
        };
        if let Err(e) = publish() {
            self.retire(key, bank);
            return Err(e);
        }
        Ok(())
    }
}

impl super::ProjectStorage for WindowsProjectStore {}

impl SecretStore for WindowsProjectStore {
    fn get(&self, key: &str) -> Result<Option<String>> {
        if !project(key) {
            return self.native.get(key);
        }
        let _lock = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let Some(raw) = self.native.get(key)? else { return Ok(None) };
        let Some((mut base, pages)) = manifest(&raw)? else { return Ok(Some(raw)) };
        let prefix = prefix(key, pages.bank);
        let mut encoded = String::new();
        for i in 0..pages.count {
            let chunk = self.native.get(&format!("{prefix}-{i}"))?.ok_or_else(invalid)?;
            if chunk.len() > UNITS {
                return Err(invalid());
            }
            encoded.push_str(&chunk);
        }
        let bytes = STANDARD.decode(encoded).map_err(|_| invalid())?;
        if copilot_client::api::sha256_hex(&bytes) != pages.digest {
            return Err(invalid());
        }
        let extra: Map<String, Value> = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
        for (field, value) in extra {
            if matches!(field.as_str(), "device_token" | "pairing_ticket")
                || base.insert(field, value).is_some()
            {
                return Err(invalid());
            }
        }
        Ok(Some(json!(base).to_string()))
    }

    fn set(&self, key: &str, value: &str) -> Result<()> {
        if !project(key) {
            return self.native.set(key, value);
        }
        let _lock = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let previous =
            self.native.get(key)?.as_deref().map(manifest).transpose()?.flatten().map(|(_, p)| p.bank);
        if value.encode_utf16().count() <= UNITS {
            self.native.set(key, value)?;
        } else {
            self.publish(key, value, !previous.unwrap_or(true))?;
        }
        if let Some(bank) = previous {
            self.retire(key, bank);
        }
        Ok(())
    }

    fn delete(&self, key: &str) -> Result<()> {
        if !project(key) {
            return self.native.delete(key);
        }
        let _lock = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        self.native.delete(key)?;
        self.retire(key, false);
        self.retire(key, true);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    const KEY: &str = "work-project-connector-v2-owner-a";
    const OTHER: &str = "work-project-grant-v3-owner-b-4";

    #[derive(Default)]
    struct Limited {
        values: Mutex<BTreeMap<String, String>>,
        fail_next: Mutex<Option<String>>,
    }

    impl SecretStore for Limited {
        fn get(&self, key: &str) -> Result<Option<String>> {
            Ok(self.values.lock().unwrap().get(key).cloned())
        }
        fn set(&self, key: &str, value: &str) -> Result<()> {
            assert!(value.encode_utf16().count() <= 1280, "exceeded the Windows blob limit");
            let mut fault = self.fail_next.lock().unwrap();
            if fault.as_deref() == Some(key) {
                fault.take();
                return Err(invalid());
            }
            self.values.lock().unwrap().insert(key.to_owned(), value.to_owned());
            Ok(())
        }
        fn delete(&self, key: &str) -> Result<()> {
            self.values.lock().unwrap().remove(key);
            Ok(())
        }
    }

    fn grant(count: usize) -> Value {
        let agents: Map<_, _> = (0..count)
            .map(|i| {
                (
                    format!("custom-agent-{i}"),
                    json!({"work_context":true, "github_repository":"example/work", "auto_approve":i%3==0}),
                )
            })
            .collect();
        json!({"id":"project","project_path":"C:/Projects/🦀","owner_namespace":"owner","device_token":"synthetic-only-bearer",
            "pairing_ticket":"synthetic-only-ticket","repository_bound":true,
            "project_auto_approve":false,"agent_access":agents})
    }

    fn read(store: &WindowsProjectStore, key: &str) -> Value {
        serde_json::from_str(&store.get(key).unwrap().unwrap()).unwrap()
    }

    #[test]
    fn legacy_grants_grow_across_native_pages_and_shrink_or_clear_independently() {
        let raw = Arc::new(Limited::default());
        let store = WindowsProjectStore::new(raw.clone());
        let small = grant(1);
        let large = grant(256);
        raw.set(KEY, &small.to_string()).unwrap();
        assert_eq!(read(&store, KEY), small);
        store.set(KEY, &large.to_string()).unwrap();
        store.set(OTHER, &large.to_string()).unwrap();
        assert_eq!(read(&WindowsProjectStore::new(raw.clone()), KEY), large);
        let (_, pages) = manifest(&raw.get(KEY).unwrap().unwrap()).unwrap().unwrap();
        let joined = (0..pages.count)
            .map(|i| raw.get(&format!("{}-{i}", prefix(KEY, pages.bank))).unwrap().unwrap())
            .collect::<String>();
        let page_contents = String::from_utf8(STANDARD.decode(joined).unwrap()).unwrap();
        assert!(!page_contents.contains("synthetic-only"));
        assert!(page_contents.contains("custom-agent-255"));
        store.set(KEY, &small.to_string()).unwrap();
        assert_eq!(raw.get(KEY).unwrap(), Some(small.to_string()));
        assert!(!raw.values.lock().unwrap().keys().any(|k| k.starts_with(&prefix(KEY, pages.bank))));
        assert_eq!(read(&store, OTHER), large);
        store.delete(OTHER).unwrap();
        store.delete(KEY).unwrap();
        assert!(raw.values.lock().unwrap().is_empty());
    }

    #[test]
    fn failed_writes_and_missing_or_replaced_pages_never_publish_partial_authority() {
        let raw = Arc::new(Limited::default());
        let store = WindowsProjectStore::new(raw.clone());
        let old = grant(48);
        let next = grant(56);
        store.set(KEY, &old.to_string()).unwrap();
        let (_, previous) = manifest(&raw.get(KEY).unwrap().unwrap()).unwrap().unwrap();
        for fault in [format!("{}-1", prefix(KEY, !previous.bank)), KEY.to_string()] {
            *raw.fail_next.lock().unwrap() = Some(fault);
            assert!(store.set(KEY, &next.to_string()).is_err());
            assert_eq!(read(&store, KEY), old);
        }
        store.set(KEY, &next.to_string()).unwrap();
        assert_eq!(read(&store, KEY), next);
        let page = format!("{}-0", prefix(KEY, !previous.bank));
        let saved = raw.get(&page).unwrap().unwrap();
        raw.set(&page, &"x".repeat(saved.len())).unwrap();
        assert!(store.get(KEY).is_err());
        raw.delete(&page).unwrap();
        assert!(store.get(KEY).is_err());
        store.delete(KEY).unwrap();
        assert!(raw.values.lock().unwrap().is_empty());
    }
}
