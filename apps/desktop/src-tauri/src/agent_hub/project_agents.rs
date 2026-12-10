use super::{AgentLaunch, BUILTINS, LOCK, Registry, catalog, read, root};
use crate::work_connector::{Provider, installed_program, launch_fingerprint};
use copilot_client::auth::SecretStore;
use serde::Serialize;
use tauri::{AppHandle, Manager};

const PIN_ERROR: &str = "Unlock the system credential store to approve this agent for projects.";
const SHARED_AGENT_LIMIT: usize = 256;

fn pin_key(id: &str) -> String {
    format!("work-project-agent-launch-v1-{id}")
}

pub(super) struct ApprovalEdit {
    key: String,
    pin: Option<String>,
}

impl ApprovalEdit {
    pub fn approve(id: &str, launch: &AgentLaunch) -> Result<Self, String> {
        Ok(Self { key: pin_key(id), pin: Some(launch_fingerprint(&mut launch.clone())?) })
    }

    pub fn remove(id: &str) -> Self {
        Self { key: pin_key(id), pin: None }
    }

    fn write(&self, store: &dyn SecretStore, pin: Option<&str>) -> Result<(), String> {
        match pin {
            Some(pin) => store.set(&self.key, pin),
            None => store.delete(&self.key),
        }
        .map_err(|_| PIN_ERROR.into())
    }

    pub fn commit(
        &self,
        store: &dyn SecretStore,
        save_registry: impl FnOnce() -> Result<(), String>,
    ) -> Result<(), String> {
        let previous = store.get(&self.key).map_err(|_| PIN_ERROR)?;
        if self.pin == previous {
            return save_registry();
        }
        self.write(store, self.pin.as_deref())?;
        if let Err(error) = save_registry() {
            self.write(store, previous.as_deref()).map_err(|_| {
                format!("{error} Unlock the system credential store and save this agent again to restore its approval.")
            })?;
            return Err(error);
        }
        Ok(())
    }
}

#[derive(Clone, Serialize)]
pub(crate) struct ProjectAgent {
    pub id: String,
    pub name: String,
    pub provider: Provider,
    #[serde(skip)]
    pub launch: Option<AgentLaunch>,
}

#[derive(Default, Serialize)]
pub(crate) struct ProjectAgents {
    pub agents: Vec<ProjectAgent>,
    pub default_agent_id: Option<String>,
    #[serde(skip)]
    pub behavior: String,
}

impl ProjectAgents {
    pub fn advertise(&self, descriptor: &mut serde_json::Value, shared: bool) {
        let mut agents: Vec<_> = self.agents.iter().collect();
        if shared && agents.len() > SHARED_AGENT_LIMIT {
            if let Some(position) = agents.iter().position(|a| Some(&a.id) == self.default_agent_id.as_ref())
                && position >= SHARED_AGENT_LIMIT
            {
                agents.swap(SHARED_AGENT_LIMIT - 1, position);
            }
            agents.truncate(SHARED_AGENT_LIMIT);
        }
        descriptor["agents"] = serde_json::json!(agents);
        descriptor["default_agent_id"] = serde_json::json!(self.default_agent_id);
    }

    pub fn selected(&self, requested: Option<&str>) -> Option<&ProjectAgent> {
        let id = requested.or(self.default_agent_id.as_deref())?;
        self.agents.iter().find(|agent| agent.id == id)
    }
}

fn roster(
    registry: Registry,
    builtin_available: impl Fn(&str) -> bool,
    store: &dyn SecretStore,
    approve_missing: bool,
) -> Result<ProjectAgents, String> {
    let mut agents = Vec::new();
    for (id, name) in BUILTINS {
        if builtin_available(id) {
            agents.push(ProjectAgent {
                id: id.into(),
                name: name.into(),
                provider: if id == "claude" { Provider::Claude } else { Provider::Codex },
                launch: None,
            });
        }
    }
    for profile in registry.profiles {
        if profile.id.is_empty()
            || profile.id.len() > 128
            || !profile.id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            || BUILTINS.iter().any(|(id, _)| *id == profile.id)
            || agents.iter().any(|a| a.id == profile.id)
            || super::check_profile(&profile.name, &profile.launch.args).is_err()
        {
            continue;
        }
        let mut launch = profile.launch;
        if !catalog::launch_available(&launch, profile.catalog_id.as_deref()) {
            continue;
        }
        let Ok(pin) = launch_fingerprint(&mut launch) else { continue };
        let key = pin_key(&profile.id);
        let approved = match store.get(&key) {
            Ok(Some(approved)) => approved == pin,
            Ok(None) if approve_missing => {
                store.set(&key, &pin).map_err(|_| PIN_ERROR)?;
                true
            }
            Err(_) if approve_missing => return Err(PIN_ERROR.into()),
            _ => false,
        };
        if approved {
            agents.push(ProjectAgent {
                id: profile.id,
                name: profile.name,
                provider: Provider::Acp,
                launch: Some(launch),
            });
        }
    }
    let default_agent_id = agents
        .iter()
        .find(|agent| agent.id == registry.default_id)
        .or_else(|| agents.first())
        .map(|agent| agent.id.clone());
    Ok(ProjectAgents { agents, default_agent_id, behavior: registry.behavior })
}

/// Missing pins from an older registry can be adopted by explicit host authorization only.
pub(crate) fn project_agents(app: &AppHandle, approve_older_profiles: bool) -> Result<ProjectAgents, String> {
    let dir = root(app)?;
    // Serialize host edits with explicit approval and snapshot the registry and trusted keychain pins together.
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    roster(
        read(&dir)?,
        |id| installed_program(id).is_some(),
        app.state::<crate::AppState>().secrets.as_ref(),
        approve_older_profiles,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_hub::Profile;

    #[test]
    fn failed_registry_changes_restore_the_previous_keychain_approval() {
        let store = copilot_client::auth::MemorySecretStore::default();
        let key = pin_key("profile");
        let approve = ApprovalEdit { key: key.clone(), pin: Some("new".into()) };
        let fail = || Err("Could not write settings".to_owned());
        assert!(approve.commit(&store, fail).is_err());
        assert_eq!(store.get(&key).unwrap(), None);
        store.set(&key, "old").unwrap();
        assert!(approve.commit(&store, fail).is_err());
        assert_eq!(store.get(&key).unwrap().as_deref(), Some("old"));
        assert!(ApprovalEdit::remove("profile").commit(&store, fail).is_err());
        assert_eq!(store.get(&key).unwrap().as_deref(), Some("old"));
        approve.commit(&store, || Ok(())).unwrap();
        assert_eq!(store.get(&key).unwrap().as_deref(), Some("new"));
    }

    #[test]
    fn published_roster_contains_only_host_approved_ids_and_never_launch_instructions() {
        let registry = Registry {
            profiles: vec![Profile {
                id: "custom".into(),
                name: "My reviewer".into(),
                catalog_id: None,
                launch: AgentLaunch {
                    program: std::env::current_exe().unwrap(),
                    args: vec!["--private-argument".into()],
                },
            }],
            default_id: "custom".into(),
            behavior: "private instructions".into(),
        };
        let store = copilot_client::auth::MemorySecretStore::default();
        let value =
            serde_json::to_value(roster(registry, |id| id == "codex", &store, true).unwrap()).unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "agents": [{"id":"codex","name":"Codex","provider":"codex"},{"id":"custom","name":"My reviewer","provider":"acp"}],
                "default_agent_id":"custom"
            })
        );
    }

    #[test]
    fn changed_and_unapproved_registrations_are_never_selected_by_a_question() {
        let mut launch = AgentLaunch { program: std::env::current_exe().unwrap(), args: Vec::new() };
        let pin = launch_fingerprint(&mut launch).unwrap();
        launch.args.push("--changed".into());
        let registry = Registry {
            profiles: vec![Profile {
                id: "custom".into(),
                name: "My agent".into(),
                launch,
                catalog_id: None,
            }],
            ..Default::default()
        };
        let store = copilot_client::auth::MemorySecretStore::default();
        store.set(&pin_key("custom"), &pin).unwrap();
        let available = roster(registry, |_| false, &store, true).unwrap();
        assert!(available.agents.is_empty());
        assert!(available.selected(Some("custom")).is_none());
        assert!(available.selected(Some("unknown")).is_none());
    }
}
