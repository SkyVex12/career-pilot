use super::{GRANT_KEY, Grant};
use copilot_client::auth::{AuthError, SecretStore};

use std::sync::Mutex;
use uuid::Uuid;

const DAMAGED: &str = "Could not read this laptop's saved project connection.";
// A page of 24 UUIDs also fits a Windows UTF-16 Credential Manager password.
const PAGE_SIZE: usize = 24;
static WRITES: Mutex<()> = Mutex::new(());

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

fn old_key(owner: &str) -> String {
    format!("work-project-connector-v2-{owner}")
}

fn page_key(owner: &str, page: usize) -> String {
    format!("work-project-index-v3-{owner}-{page}")
}

fn grant_key(owner: &str, id: Uuid) -> String {
    format!("work-project-grant-v3-{owner}-{id}")
}

pub(super) fn cached_owner(secrets: &dyn ProjectStorage, login: &str) -> Result<Option<String>, String> {
    secrets.get(&format!("work-project-owner-v2-{login}")).map_err(storage_error)
}

pub(super) fn remember_owner(secrets: &dyn ProjectStorage, login: &str, owner: &str) -> Result<(), String> {
    secrets.set(&format!("work-project-owner-v2-{login}"), owner).map_err(storage_error)
}

fn pages(secrets: &dyn ProjectStorage, owner: &str) -> Result<Vec<Vec<Uuid>>, String> {
    let mut pages = Vec::new();
    while let Some(text) = secrets.get(&page_key(owner, pages.len())).map_err(storage_error)? {
        pages.push(serde_json::from_str(&text).map_err(|_| DAMAGED)?);
    }
    Ok(pages)
}

fn write_page(secrets: &dyn ProjectStorage, owner: &str, index: usize, ids: &[Uuid]) -> Result<(), String> {
    let value = serde_json::to_string(ids).map_err(|_| DAMAGED)?;
    secrets.set(&page_key(owner, index), &value).map_err(storage_error)
}

fn read_grant(secrets: &dyn ProjectStorage, owner: &str, id: Uuid) -> Result<Option<Grant>, String> {
    let Some(text) = secrets.get(&grant_key(owner, id)).map_err(storage_error)? else { return Ok(None) };
    let grant: Grant = serde_json::from_str(&text).map_err(|_| DAMAGED)?;
    if grant.id != id || grant.owner_namespace != owner {
        return Err("This saved connection belongs to another account or project.".into());
    }
    Ok(Some(grant))
}

fn store_grant(secrets: &dyn ProjectStorage, grant: &Grant) -> Result<(), String> {
    let owner = &grant.owner_namespace;
    let stored = serde_json::to_string(grant).map_err(|_| "Couldn't encode the pairing.")?;
    secrets.set(PRESENT, "1").map_err(storage_error)?;
    let primary = read_primary(secrets, owner)?;
    if primary.as_ref().is_some_and(|g| g.id == grant.id) {
        return secrets.set(&old_key(owner), &stored).map_err(storage_error);
    }
    let mut index = pages(secrets, owner)?;
    // Keep the original account slot usable by existing Mac installations and their bearer storage.
    if primary.is_none() && index.is_empty() && !secrets.retired(owner).map_err(storage_error)? {
        return secrets.set(&old_key(owner), &stored).map_err(storage_error);
    }
    if !index.iter().flatten().any(|id| *id == grant.id) {
        let page = index.iter().position(|ids| ids.len() < PAGE_SIZE).unwrap_or(index.len());
        if page == index.len() {
            index.push(Vec::new());
        }
        index[page].push(grant.id);
        // Publish the index first. An interrupted insert leaves only a missing entry, never an untracked credential.
        write_page(secrets, owner, page, &index[page])?;
    }
    secrets.set(&grant_key(owner, grant.id), &stored).map_err(storage_error)
}

fn read_primary(secrets: &dyn ProjectStorage, owner: &str) -> Result<Option<Grant>, String> {
    let Some(text) = secrets.get(&old_key(owner)).map_err(storage_error)? else { return Ok(None) };
    let grant: Grant = serde_json::from_str(&text).map_err(|_| DAMAGED)?;
    if grant.owner_namespace != owner {
        return Err("This saved connection belongs to another account.".into());
    }
    Ok(Some(grant))
}

fn load_owner(secrets: &dyn ProjectStorage, owner: &str) -> Result<Vec<Grant>, String> {
    let mut grants: Vec<Grant> = read_primary(secrets, owner)?.into_iter().collect();
    for id in pages(secrets, owner)?.into_iter().flatten() {
        if let Some(grant) = read_grant(secrets, owner, id)? {
            grants.push(grant);
        }
    }
    Ok(grants)
}

fn erase_owner(secrets: &dyn ProjectStorage, owner: &str) -> Result<(), String> {
    let index = pages(secrets, owner)?;
    secrets.delete(&old_key(owner)).map_err(storage_error)?;
    // Remove highest pages first so an interrupted account deletion is retryable.
    for (page, ids) in index.into_iter().enumerate().rev() {
        for id in ids {
            secrets.delete(&grant_key(owner, id)).map_err(storage_error)?;
        }
        secrets.delete(&page_key(owner, page)).map_err(storage_error)?;
    }
    Ok(())
}

/// Promote this signed-in login's offline grants without replacing previously verified projects.
pub(super) fn verified(secrets: &dyn ProjectStorage, marker: &str, owner: &str) -> Result<(), String> {
    let _guard = WRITES.lock().unwrap_or_else(|e| e.into_inner());
    if marker == owner {
        return remember_owner(secrets, marker, owner);
    }
    let offline = load_owner(secrets, marker)?;
    if offline.iter().any(|grant| !grant.local_only) {
        return Err("This offline project record could not be verified for this account.".into());
    }
    if !offline.is_empty() {
        if secrets.legacy_unavailable(owner).map_err(storage_error)? {
            return remember_owner(secrets, marker, marker);
        }
        let existing = load_owner(secrets, owner)?;
        for mut grant in offline {
            if !existing.iter().any(|saved| saved.id == grant.id) {
                grant.owner_namespace = owner.to_owned();
                store_grant(secrets, &grant)?;
            }
        }
        remember_owner(secrets, marker, owner)?;
        return erase_owner(secrets, marker);
    }
    remember_owner(secrets, marker, owner)
}

pub(super) fn save(secrets: &dyn ProjectStorage, grant: &Grant) -> Result<(), String> {
    let _guard = WRITES.lock().unwrap_or_else(|e| e.into_inner());
    store_grant(secrets, grant)
}

pub(super) fn retire_project(
    store: &dyn ProjectStorage,
    owner: &str,
    id: Uuid,
    origin: &str,
) -> Result<(), String> {
    // A machine-wide credential may have survived a previous interrupted migration.
    if let Some(saved) = store.get(GRANT_KEY).map_err(storage_error)?
        && let Ok(grant) = serde_json::from_str::<Grant>(&saved)
        && grant.id == id
        && (grant.owner_namespace == owner || same_legacy_account(&grant, owner, origin))
    {
        store.delete(GRANT_KEY).map_err(storage_error)?;
    }
    remove(store, owner, id)
}

pub(super) fn remove(secrets: &dyn ProjectStorage, owner: &str, id: Uuid) -> Result<(), String> {
    let _guard = WRITES.lock().unwrap_or_else(|e| e.into_inner());
    if read_primary(secrets, owner)?.is_some_and(|grant| grant.id == id) {
        return secrets.delete(&old_key(owner)).map_err(storage_error);
    }
    let index = pages(secrets, owner)?;
    for (page, mut ids) in index.into_iter().enumerate() {
        if let Some(position) = ids.iter().position(|item| *item == id) {
            secrets.delete(&grant_key(owner, id)).map_err(storage_error)?;
            ids.remove(position);
            // Deleting the credential committed the removal. A stale index entry is inert.
            if let Err(error) = write_page(secrets, owner, page, &ids) {
                tracing::warn!("Could not compact the retired project index: {error}");
            }
            return Ok(());
        }
    }
    Ok(())
}

pub(super) fn forget(secrets: &dyn ProjectStorage, owner: &str) -> Result<(), String> {
    let _guard = WRITES.lock().unwrap_or_else(|e| e.into_inner());
    erase_owner(secrets, owner)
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
    store.delete(&old_key(owner)).map_err(storage_error)?;
    let mut cleaned = forget_legacy(store, owner, origin).is_ok();
    if let Some(marker) = login_marker {
        if marker != owner {
            cleaned &= store.delete(&old_key(marker)).is_ok();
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
) -> Result<Vec<Grant>, String> {
    let _guard = WRITES.lock().unwrap_or_else(|e| e.into_inner());
    let mut grants = load_owner(secrets, owner)?;
    if !grants.is_empty()
        || secrets.retired(owner).map_err(storage_error)?
        || secrets.legacy_unavailable(owner).map_err(storage_error)?
    {
        return Ok(grants);
    }
    // Only the originating identity can migrate the legacy machine-wide credential.
    if let Some(text) = secrets.get(GRANT_KEY).map_err(storage_error)?
        && let Ok(mut grant) = serde_json::from_str::<Grant>(&text)
        && (grant.owner_namespace == login || same_legacy_account(&grant, owner, origin))
    {
        if !grants.iter().any(|g| g.id == grant.id) {
            grant.owner_namespace = owner.to_owned();
            match store_grant(secrets, &grant) {
                Ok(()) => {}
                Err(error) if error == CREDENTIAL_UNAVAILABLE => {
                    // This verified legacy bearer remains usable while its replacement Keychain slot is locked.
                    return Ok(vec![grant]);
                }
                Err(error) => return Err(error),
            }
            grants.push(grant);
        }
        secrets.delete(GRANT_KEY).map_err(storage_error)?;
    }
    Ok(grants)
}
