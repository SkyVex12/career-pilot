use super::{GRANT_KEY, Grant};
use copilot_client::auth::SecretStore;
use std::sync::Mutex;
use uuid::Uuid;

const PRESENT: &str = "work-project-connectors-v2";
const STORE: &str = "Unlock the system credential store to manage project sharing.";
const DAMAGED: &str = "Could not read this laptop's saved project connection.";
// A page of 24 UUIDs also fits a Windows UTF-16 Credential Manager password.
const PAGE_SIZE: usize = 24;
static WRITES: Mutex<()> = Mutex::new(());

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

fn old_key(owner: &str) -> String {
    format!("work-project-connector-v2-{owner}")
}

fn page_key(owner: &str, page: usize) -> String {
    format!("work-project-index-v3-{owner}-{page}")
}

fn grant_key(owner: &str, id: Uuid) -> String {
    format!("work-project-grant-v3-{owner}-{id}")
}

pub(super) fn cached_owner(secrets: &dyn SecretStore, login: &str) -> Result<Option<String>, String> {
    secrets.get(&format!("work-project-owner-v2-{login}")).map_err(|_| STORE.into())
}

pub(super) fn remember_owner(secrets: &dyn SecretStore, login: &str, owner: &str) -> Result<(), String> {
    secrets.set(&format!("work-project-owner-v2-{login}"), owner).map_err(|_| STORE.into())
}

fn pages(secrets: &dyn SecretStore, owner: &str) -> Result<Vec<Vec<Uuid>>, String> {
    let mut pages = Vec::new();
    while let Some(text) = secrets.get(&page_key(owner, pages.len())).map_err(|_| STORE)? {
        pages.push(serde_json::from_str(&text).map_err(|_| DAMAGED)?);
    }
    Ok(pages)
}

fn write_page(secrets: &dyn SecretStore, owner: &str, index: usize, ids: &[Uuid]) -> Result<(), String> {
    let value = serde_json::to_string(ids).map_err(|_| DAMAGED)?;
    secrets.set(&page_key(owner, index), &value).map_err(|_| STORE.into())
}

fn read_grant(secrets: &dyn SecretStore, owner: &str, id: Uuid) -> Result<Option<Grant>, String> {
    let Some(text) = secrets.get(&grant_key(owner, id)).map_err(|_| STORE)? else { return Ok(None) };
    let grant: Grant = serde_json::from_str(&text).map_err(|_| DAMAGED)?;
    if grant.id != id || grant.owner_namespace != owner {
        return Err("This saved connection belongs to another account or project.".into());
    }
    Ok(Some(grant))
}

fn store_grant(secrets: &dyn SecretStore, grant: &Grant) -> Result<(), String> {
    let owner = &grant.owner_namespace;
    let stored = serde_json::to_string(grant).map_err(|_| "Couldn't encode the pairing.")?;
    let mut index = pages(secrets, owner)?;
    secrets.set(PRESENT, "1").map_err(|_| STORE)?;
    if !index.iter().flatten().any(|id| *id == grant.id) {
        let page = index.iter().position(|ids| ids.len() < PAGE_SIZE).unwrap_or(index.len());
        if page == index.len() {
            index.push(Vec::new());
        }
        index[page].push(grant.id);
        // Publish the index first. An interrupted insert leaves only a missing entry, never an untracked credential.
        write_page(secrets, owner, page, &index[page])?;
    }
    secrets.set(&grant_key(owner, grant.id), &stored).map_err(|_| STORE.into())
}

fn load_owner(secrets: &dyn SecretStore, owner: &str) -> Result<Vec<Grant>, String> {
    if let Some(text) = secrets.get(&old_key(owner)).map_err(|_| STORE)? {
        let old: Grant = serde_json::from_str(&text).map_err(|_| DAMAGED)?;
        if old.owner_namespace != owner {
            return Err("This saved connection belongs to another account.".into());
        }
        if read_grant(secrets, owner, old.id)?.is_none() {
            store_grant(secrets, &old)?;
        }
        secrets.delete(&old_key(owner)).map_err(|_| STORE)?;
    }
    let mut grants = Vec::new();
    for id in pages(secrets, owner)?.into_iter().flatten() {
        if let Some(grant) = read_grant(secrets, owner, id)? {
            grants.push(grant);
        }
    }
    Ok(grants)
}

fn erase_owner(secrets: &dyn SecretStore, owner: &str) -> Result<(), String> {
    let index = pages(secrets, owner)?;
    secrets.delete(&old_key(owner)).map_err(|_| STORE)?;
    // Remove highest pages first so an interrupted account deletion is retryable.
    for (page, ids) in index.into_iter().enumerate().rev() {
        for id in ids {
            secrets.delete(&grant_key(owner, id)).map_err(|_| STORE)?;
        }
        secrets.delete(&page_key(owner, page)).map_err(|_| STORE)?;
    }
    Ok(())
}

/// Promote this signed-in login's offline grants without replacing previously verified projects.
pub(super) fn verified(secrets: &dyn SecretStore, marker: &str, owner: &str) -> Result<(), String> {
    let _guard = WRITES.lock().unwrap_or_else(|e| e.into_inner());
    if marker == owner {
        return remember_owner(secrets, marker, owner);
    }
    let offline = load_owner(secrets, marker)?;
    if offline.iter().any(|grant| !grant.local_only) {
        return Err("This offline project record could not be verified for this account.".into());
    }
    if !offline.is_empty() {
        load_owner(secrets, owner)?;
        for mut grant in offline {
            if read_grant(secrets, owner, grant.id)?.is_none() {
                grant.owner_namespace = owner.to_owned();
                store_grant(secrets, &grant)?;
            }
        }
        remember_owner(secrets, marker, owner)?;
        return erase_owner(secrets, marker);
    }
    remember_owner(secrets, marker, owner)
}

pub(super) fn save(secrets: &dyn SecretStore, grant: &Grant) -> Result<(), String> {
    let _guard = WRITES.lock().unwrap_or_else(|e| e.into_inner());
    store_grant(secrets, grant)
}

pub(super) fn remove(secrets: &dyn SecretStore, owner: &str, id: Uuid) -> Result<(), String> {
    let _guard = WRITES.lock().unwrap_or_else(|e| e.into_inner());
    let index = pages(secrets, owner)?;
    for (page, mut ids) in index.into_iter().enumerate() {
        if let Some(position) = ids.iter().position(|item| *item == id) {
            secrets.delete(&grant_key(owner, id)).map_err(|_| STORE)?;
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

pub(super) fn forget(secrets: &dyn SecretStore, owner: &str) -> Result<(), String> {
    let _guard = WRITES.lock().unwrap_or_else(|e| e.into_inner());
    erase_owner(secrets, owner)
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
) -> Result<Vec<Grant>, String> {
    let _guard = WRITES.lock().unwrap_or_else(|e| e.into_inner());
    let mut grants = load_owner(secrets, owner)?;
    // Only the originating identity can migrate the legacy machine-wide credential.
    if let Some(text) = secrets.get(GRANT_KEY).map_err(|_| STORE)?
        && let Ok(mut grant) = serde_json::from_str::<Grant>(&text)
        && (grant.owner_namespace == login || same_legacy_account(&grant, owner, origin))
    {
        if !grants.iter().any(|g| g.id == grant.id) {
            grant.owner_namespace = owner.to_owned();
            store_grant(secrets, &grant)?;
            grants.push(grant);
        }
        secrets.delete(GRANT_KEY).map_err(|_| STORE)?;
    }
    Ok(grants)
}
