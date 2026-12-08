use super::{GRANT_KEY, Grant};
use copilot_client::auth::SecretStore;

const PRESENT: &str = "work-project-connectors-v2";
const STORE: &str = "Unlock the system credential store to manage project sharing.";

pub(super) fn exists(secrets: &dyn SecretStore) -> Result<bool, String> {
    Ok(secrets.get(PRESENT).map_err(|_| STORE)?.is_some()
        || secrets.get(GRANT_KEY).map_err(|_| STORE)?.is_some())
}

/// Only read the signed-in identity after finding a connector record on this computer.
pub(super) fn saved_login(
    secrets: &dyn SecretStore,
    read_login: impl FnOnce() -> Result<Option<String>, String>,
) -> Result<Option<String>, String> {
    if exists(secrets)? { read_login() } else { Ok(None) }
}

fn key(owner: &str) -> String {
    format!("work-project-connector-v2-{owner}")
}

pub(super) fn cached_owner(secrets: &dyn SecretStore, login: &str) -> Result<Option<String>, String> {
    secrets.get(&format!("work-project-owner-v2-{login}")).map_err(|_| STORE.into())
}

pub(super) fn remember_owner(secrets: &dyn SecretStore, login: &str, owner: &str) -> Result<(), String> {
    secrets.set(&format!("work-project-owner-v2-{login}"), owner).map_err(|_| STORE.into())
}

/// A local-only grant created before the first verified Me response belongs to the
/// current persisted login. Re-key only that login's explicit grant after verification.
pub(super) fn verified(secrets: &dyn SecretStore, marker: &str, owner: &str) -> Result<(), String> {
    if let Some(saved) = secrets.get(&key(marker)).map_err(|_| STORE)? {
        let mut grant: Grant = serde_json::from_str(&saved).map_err(|_| STORE)?;
        if grant.local_only && grant.owner_namespace == marker {
            if let Some(existing) = secrets.get(&key(owner)).map_err(|_| STORE)? {
                let canonical: Grant = serde_json::from_str(&existing).map_err(|_| STORE)?;
                if canonical.id != grant.id {
                    return remember_owner(secrets, marker, marker);
                }
            }
            grant.owner_namespace = owner.to_owned();
            save(secrets, &grant)?;
            remember_owner(secrets, marker, owner)?;
            return forget(secrets, marker);
        }
    }
    remember_owner(secrets, marker, owner)
}

pub(super) fn save(secrets: &dyn SecretStore, grant: &Grant) -> Result<(), String> {
    let stored = serde_json::to_string(grant).map_err(|_| "Couldn't encode the pairing.")?;
    secrets.set(PRESENT, "1").map_err(|_| STORE)?;
    secrets.set(&key(&grant.owner_namespace), &stored).map_err(|_| STORE.into())
}

pub(super) fn forget(secrets: &dyn SecretStore, owner: &str) -> Result<(), String> {
    secrets.delete(&key(owner)).map_err(|_| STORE.into())
}

fn same_legacy_account(grant: &Grant, owner: &str, origin: &str) -> bool {
    grant
        .device_token
        .strip_prefix("wkc1.")
        .and_then(|t| t.split_once('.'))
        .and_then(|(id, _)| uuid::Uuid::parse_str(id).ok())
        .and_then(|id| crate::local_recording::account_key(origin, &serde_json::json!({"id":id})).ok())
        .is_some_and(|key| key == owner)
        && super::relay::api_base(origin).is_ok_and(|url| url == grant.api_base)
}

pub(super) fn forget_legacy(secrets: &dyn SecretStore, owner: &str, origin: &str) -> Result<(), String> {
    if let Some(stored) = secrets.get(GRANT_KEY).map_err(|_| STORE)?
        && let Ok(grant) = serde_json::from_str::<Grant>(&stored)
        && same_legacy_account(&grant, owner, origin)
    {
        secrets.delete(GRANT_KEY).map_err(|_| STORE)?;
    }
    Ok(())
}

pub(super) fn load(
    secrets: &dyn SecretStore,
    owner: &str,
    login: &str,
    origin: &str,
) -> Result<Option<Grant>, String> {
    let decode = |text: &str| {
        serde_json::from_str::<Grant>(text)
            .map_err(|_| "Could not read this laptop's saved project connection.".to_owned())
    };
    if let Some(text) = secrets.get(&key(owner)).map_err(|_| STORE)? {
        let grant = decode(&text)?;
        if grant.owner_namespace != owner {
            return Err("This saved connection belongs to another account.".into());
        }
        return Ok(Some(grant));
    }
    // An older desktop saved one credential for the whole computer. Only its original
    // signed-in identity and API origin may claim it. A different login leaves it intact.
    if let Some(text) = secrets.get(GRANT_KEY).map_err(|_| STORE)? {
        // A corrupted or unrelated old global record must not block authorizing a new local project.
        let Ok(mut grant) = decode(&text) else { return Ok(None) };
        if grant.owner_namespace == login || same_legacy_account(&grant, owner, origin) {
            grant.owner_namespace = owner.to_owned();
            save(secrets, &grant)?;
            secrets.delete(GRANT_KEY).map_err(|_| STORE)?;
            return Ok(Some(grant));
        }
    }
    Ok(None)
}
