use super::{GRANT_KEY, Grant};
use copilot_client::auth::{AuthError, SecretStore};

const PRESENT: &str = "work-project-connectors-v2";
const CREDENTIAL_UNAVAILABLE: &str = "Remote sharing needs its protected pairing credential. You can connect a project for use on this computer.";
const SETTINGS_UNAVAILABLE: &str =
    "Couldn't access the saved project connection on this computer. Retry from Agents.";
pub(super) fn storage_error(error: AuthError) -> String {
    match error {
        AuthError::InteractionRequired => CREDENTIAL_UNAVAILABLE.into(),
        _ => SETTINGS_UNAVAILABLE.into(),
    }
}
// Best-effort cleanup also calls the storage operations. Only a failure surfaced
// to a specific operation's owner belongs in their diagnostic journal.
pub(super) fn note_storage_failure(recorder: &crate::support_reports::Recorder, error: &str) {
    if matches!(error, CREDENTIAL_UNAVAILABLE | SETTINGS_UNAVAILABLE) {
        recorder
            .code(crate::support_reports::Code::Project(crate::support_reports::Project::StorageUnavailable));
    }
}
pub(crate) trait ProjectStorage: SecretStore {
    fn retired(&self, _owner: &str) -> Result<bool, AuthError> {
        Ok(false)
    }
    fn legacy_unavailable(&self, _owner: &str) -> Result<bool, AuthError> {
        Ok(false)
    }
    fn retry_legacy(&self) {}
}
impl ProjectStorage for copilot_client::auth::OsSecretStore {}
#[cfg(test)]
impl ProjectStorage for copilot_client::auth::MemorySecretStore {}

pub(super) fn local_owner(
    store: &dyn ProjectStorage,
    marker: &str,
    cached: Option<String>,
) -> Result<String, String> {
    if let Some(owner) = cached
        && owner != marker
        && store.get(&key(&owner)).map_err(storage_error)?.is_none()
        && !store.legacy_unavailable(&owner).map_err(storage_error)?
    {
        return Ok(owner);
    }
    Ok(marker.to_owned())
}

pub(super) fn exists(secrets: &dyn ProjectStorage) -> Result<bool, String> {
    Ok(secrets.get(PRESENT).map_err(storage_error)?.is_some()
        || secrets.get(GRANT_KEY).map_err(storage_error)?.is_some())
}

/// Only read the signed-in identity after finding a connector record on this computer.
pub(super) fn saved_login(
    secrets: &dyn ProjectStorage,
    read_login: impl FnOnce() -> Result<Option<String>, String>,
) -> Result<Option<String>, String> {
    if exists(secrets)? { read_login() } else { Ok(None) }
}

fn key(owner: &str) -> String {
    format!("work-project-connector-v2-{owner}")
}

pub(super) fn cached_owner(secrets: &dyn ProjectStorage, login: &str) -> Result<Option<String>, String> {
    secrets.get(&format!("work-project-owner-v2-{login}")).map_err(storage_error)
}

pub(super) fn remember_owner(secrets: &dyn ProjectStorage, login: &str, owner: &str) -> Result<(), String> {
    secrets.set(&format!("work-project-owner-v2-{login}"), owner).map_err(storage_error)
}

/// A local-only grant created before the first verified Me response belongs to the
/// current persisted login. Re-key only that login's explicit grant after verification.
pub(super) fn verified(secrets: &dyn ProjectStorage, marker: &str, owner: &str) -> Result<(), String> {
    if let Some(saved) = secrets.get(&key(marker)).map_err(storage_error)? {
        let mut grant: Grant =
            serde_json::from_str(&saved).map_err(|_| "Couldn’t read this computer’s saved project.")?;
        if grant.local_only && grant.owner_namespace == marker {
            if let Some(existing) = secrets.get(&key(owner)).map_err(storage_error)? {
                let canonical: Grant = serde_json::from_str(&existing)
                    .map_err(|_| "Couldn’t read this computer’s saved project.")?;
                if canonical.id != grant.id {
                    return remember_owner(secrets, marker, marker);
                }
            }
            // An unreadable older pairing might still own the canonical slot on this Mac.
            // Keep this login's new explicit selection separate until that can be established.
            if secrets.legacy_unavailable(owner).map_err(storage_error)? {
                return remember_owner(secrets, marker, marker);
            }
            grant.owner_namespace = owner.to_owned();
            save(secrets, &grant)?;
            remember_owner(secrets, marker, owner)?;
            return forget(secrets, marker);
        }
    }
    remember_owner(secrets, marker, owner)
}

pub(super) fn save(secrets: &dyn ProjectStorage, grant: &Grant) -> Result<(), String> {
    save_grant(secrets, grant).map_err(storage_error)
}

fn save_grant(secrets: &dyn ProjectStorage, grant: &Grant) -> Result<(), AuthError> {
    let stored =
        serde_json::to_string(grant).map_err(|_| AuthError::Store("Couldn't encode the pairing.".into()))?;
    secrets.set(PRESENT, "1")?;
    secrets.set(&key(&grant.owner_namespace), &stored)
}

pub(super) fn forget(secrets: &dyn ProjectStorage, owner: &str) -> Result<(), String> {
    secrets.delete(&key(owner)).map_err(storage_error)
}

/// An error means the authoritative grant is still active. Once it is retired, callers
/// must stop both direct and relay work, even if an older marker could not be cleaned up.
#[cfg(any(target_os = "macos", test))]
pub(super) fn disconnect(
    store: &dyn ProjectStorage,
    owner: &str,
    origin: &str,
    login_marker: Option<&str>,
) -> Result<bool, String> {
    forget(store, owner)?;
    let mut cleaned = forget_legacy(store, owner, origin).is_ok();
    if let Some(marker) = login_marker {
        if marker != owner {
            cleaned &= forget(store, marker).is_ok();
        }
        cleaned &= remember_owner(store, marker, marker).is_ok();
    }
    Ok(cleaned)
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

pub(super) fn forget_legacy(secrets: &dyn ProjectStorage, owner: &str, origin: &str) -> Result<(), String> {
    if let Some(stored) = secrets.get(GRANT_KEY).map_err(storage_error)?
        && let Ok(grant) = serde_json::from_str::<Grant>(&stored)
        && same_legacy_account(&grant, owner, origin)
    {
        secrets.delete(GRANT_KEY).map_err(storage_error)?;
    }
    Ok(())
}

pub(super) fn load(
    secrets: &dyn ProjectStorage,
    owner: &str,
    login: &str,
    origin: &str,
) -> Result<Option<Grant>, String> {
    let decode = |text: &str| {
        serde_json::from_str::<Grant>(text)
            .map_err(|_| "Could not read this laptop's saved project connection.".to_owned())
    };
    if let Some(text) = secrets.get(&key(owner)).map_err(storage_error)? {
        let grant = decode(&text)?;
        if grant.owner_namespace != owner {
            return Err("This saved connection belongs to another account.".into());
        }
        return Ok(Some(grant));
    }
    if secrets.retired(owner).map_err(storage_error)?
        || secrets.legacy_unavailable(owner).map_err(storage_error)?
    {
        return Ok(None);
    }
    // An older desktop saved one credential for the whole computer. Only its original
    // signed-in identity and API origin may claim it. A different login leaves it intact.
    if let Some(text) = secrets.get(GRANT_KEY).map_err(storage_error)? {
        // A corrupted or unrelated old global record must not block authorizing a new local project.
        let Ok(mut grant) = decode(&text) else { return Ok(None) };
        if grant.owner_namespace == login || same_legacy_account(&grant, owner, origin) {
            grant.owner_namespace = owner.to_owned();
            match save_grant(secrets, &grant) {
                Ok(()) => secrets.delete(GRANT_KEY).map_err(storage_error)?,
                // The verified legacy record remains a valid, protected credential. It can
                // still run this grant if its replacement Keychain slot cannot be written.
                Err(AuthError::InteractionRequired) => {}
                Err(error) => return Err(storage_error(error)),
            }
            return Ok(Some(grant));
        }
    }
    Ok(None)
}
