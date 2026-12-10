use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

pub(crate) mod catalog;
mod project_agents;
use project_agents::ApprovalEdit;
#[cfg(test)]
pub(crate) use project_agents::ProjectAgent;
pub(crate) use project_agents::{ProjectAgents, project_agents};
const BUILTINS: [(&str, &str); 2] = [("codex", "Codex"), ("claude", "Claude Code")];
static LOCK: Mutex<()> = Mutex::new(());
static CHOSEN: Mutex<Option<PathBuf>> = Mutex::new(None);

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct AgentLaunch {
    pub(crate) program: PathBuf,
    pub(crate) args: Vec<String>,
}
#[derive(Clone, Deserialize, Serialize)]
struct Profile {
    id: String,
    name: String,
    launch: AgentLaunch,
    #[serde(default)]
    catalog_id: Option<String>,
}
#[derive(Deserialize, Serialize)]
#[serde(default)]
struct Registry {
    default_id: String,
    behavior: String,
    profiles: Vec<Profile>,
}
impl Default for Registry {
    fn default() -> Self {
        Self { default_id: "codex".into(), behavior: String::new(), profiles: vec![] }
    }
}
#[derive(Serialize)]
struct ProfileView {
    id: String,
    name: String,
    provider: &'static str,
    available: bool,
    program: Option<PathBuf>,
    args: Vec<String>,
    catalog_id: Option<String>,
}
#[derive(Serialize)]
pub(crate) struct HubState {
    default_id: String,
    behavior: String,
    profiles: Vec<ProfileView>,
}

fn main_window(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "main" { Ok(()) } else { Err("Open Agents in the main CoRuby window.".into()) }
}
fn root(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|path| path.join("agents"))
        .map_err(|_| "Could not locate local agent settings.".into())
}
fn read(dir: &Path) -> Result<Registry, String> {
    match std::fs::read(dir.join("profiles.json")) {
        Ok(bytes) => {
            serde_json::from_slice(&bytes).map_err(|_| "Could not read local agent settings.".into())
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Registry::default()),
        Err(_) => Err("Could not open local agent settings.".into()),
    }
}
fn write(dir: &Path, r: &Registry) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|_| "Could not create the agent settings folder.")?;
    let mut file =
        tempfile::NamedTempFile::new_in(dir).map_err(|_| "Could not create the agent settings file.")?;
    let bytes = serde_json::to_vec_pretty(r).map_err(|_| "Could not encode agent settings.")?;
    file.write_all(&bytes)
        .and_then(|_| file.as_file().sync_all())
        .map_err(|_| "Could not write local agent settings.")?;
    file.persist(dir.join("profiles.json")).map_err(|_| "Could not replace local agent settings.")?;
    Ok(())
}
fn change(
    app: &AppHandle,
    update: impl FnOnce(&mut Registry) -> Result<Option<ApprovalEdit>, String>,
) -> Result<HubState, String> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let dir = root(app)?;
    let mut registry = read(&dir)?;
    if let Some(approval) = update(&mut registry)? {
        approval.commit(app.state::<crate::AppState>().secrets.as_ref(), || write(&dir, &registry))?;
    } else {
        write(&dir, &registry)?;
    }
    Ok(view(registry))
}
fn available(path: &Path) -> bool {
    if !path.is_absolute() || !path.is_file() {
        return false;
    }
    #[cfg(windows)]
    {
        path.extension().is_some_and(|e| e.eq_ignore_ascii_case("exe"))
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        path.metadata().is_ok_and(|m| m.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(any(windows, unix)))]
    {
        true
    }
}
fn view(r: Registry) -> HubState {
    let mut profiles: Vec<_> = BUILTINS
        .iter()
        .map(|&(id, name)| {
            let program = crate::work_connector::installed_program(id);
            ProfileView {
                id: id.into(),
                name: name.into(),
                provider: id,
                available: program.is_some(),
                program,
                args: vec![],
                catalog_id: None,
            }
        })
        .collect();
    profiles.extend(r.profiles.into_iter().map(|p| ProfileView {
        id: p.id,
        name: p.name,
        provider: "acp",
        available: catalog::launch_available(&p.launch, p.catalog_id.as_deref()),
        program: Some(p.launch.program),
        args: p.launch.args,
        catalog_id: p.catalog_id,
    }));
    HubState { default_id: r.default_id, behavior: r.behavior, profiles }
}
fn exists(r: &Registry, id: &str) -> bool {
    BUILTINS.iter().any(|(k, _)| *k == id) || r.profiles.iter().any(|p| p.id == id)
}

/// Only a profile selected on the work laptop can determine the program and arguments.
pub(crate) fn binding(
    app: &AppHandle,
    profile_id: Option<&str>,
    provider: &str,
) -> Result<(Option<AgentLaunch>, String, String), String> {
    let r = read(&root(app)?)?;
    if let Some((id, name)) = BUILTINS.iter().find(|(id, _)| *id == provider) {
        if profile_id.is_some_and(|p| p != *id) {
            return Err("Select the matching local agent profile.".into());
        }
        return Ok((None, (*name).into(), r.behavior));
    }
    let p = r
        .profiles
        .into_iter()
        .find(|p| Some(p.id.as_str()) == profile_id && provider == "acp")
        .ok_or("Choose a configured ACP agent on this work laptop.")?;
    if !catalog::launch_available(&p.launch, p.catalog_id.as_deref()) {
        return Err("The selected agent executable is unavailable on this laptop.".into());
    }
    Ok((Some(p.launch), p.name, r.behavior))
}
pub(crate) fn behavior(app: &AppHandle, profile_id: &str) -> Result<String, String> {
    let r = read(&root(app)?)?;
    if !exists(&r, profile_id) {
        return Err("This agent was removed. Choose an agent on the work laptop.".into());
    }
    Ok(r.behavior)
}

#[tauri::command]
pub(crate) fn agent_hub_state(window: WebviewWindow, app: AppHandle) -> Result<HubState, String> {
    main_window(&window)?;
    read(&root(&app)?).map(view)
}
#[tauri::command]
pub(crate) async fn agent_hub_choose(window: WebviewWindow) -> Result<Option<String>, String> {
    main_window(&window)?;
    let (send, recv) = tokio::sync::oneshot::channel();
    let dialog = window.dialog().file().set_title("Choose a trusted ACP agent executable");
    #[cfg(windows)]
    let dialog = dialog.add_filter("Executable", &["exe"]);
    dialog.pick_file(move |picked| {
        let _ = send.send(picked);
    });
    let Some(chosen) = recv.await.map_err(|_| "Agent selection was interrupted.")? else {
        return Ok(None);
    };
    let path = chosen.into_path().map_err(|_| "Choose a local executable.")?;
    if !available(&path) {
        return Err("Choose an executable on this computer.".into());
    }
    let display = path.to_str().ok_or("Choose a path representable as text.")?.to_owned();
    *CHOSEN.lock().unwrap_or_else(|e| e.into_inner()) = Some(path);
    Ok(Some(display))
}
fn check_profile(name: &str, args: &[String]) -> Result<(), String> {
    if name.trim().is_empty() || name.chars().count() > 80 || name.chars().any(char::is_control) {
        return Err("Enter an agent name of 1–80 characters.".into());
    }
    if args.len() > 32 || args.iter().any(|s| s.len() > 1024 || s.chars().any(char::is_control)) {
        return Err("Use up to 32 separate arguments, one per line.".into());
    }
    Ok(())
}
#[tauri::command]
pub(crate) fn agent_hub_save(
    window: WebviewWindow,
    app: AppHandle,
    id: Option<String>,
    name: String,
    program: PathBuf,
    args: Vec<String>,
    catalog_id: Option<String>,
) -> Result<HubState, String> {
    main_window(&window)?;
    check_profile(&name, &args)?;
    if let Some(key) = &catalog_id {
        catalog::require_manual_entry(key)?;
    }
    if !available(&program) {
        return Err("Choose an executable on this computer.".into());
    }
    let chosen = CHOSEN.lock().unwrap_or_else(|e| e.into_inner()).clone();
    change(&app, |r| {
        let index = if let Some(id) = &id {
            Some(r.profiles.iter().position(|p| &p.id == id).ok_or("This agent profile no longer exists.")?)
        } else {
            None
        };
        if chosen.as_ref() != Some(&program)
            && !index.is_some_and(|i| r.profiles[i].launch.program == program)
        {
            return Err("Choose the program with the file picker on this laptop.".into());
        }
        if let Some(key) = &catalog_id
            && r.profiles.iter().any(|p| p.catalog_id.as_ref() == Some(key) && Some(&p.id) != id.as_ref())
        {
            return Err("This catalog agent already has a profile. Refresh My agents to edit it.".into());
        }
        let catalog_id = catalog_id.or_else(|| {
            let previous = &r.profiles[index?];
            if previous.launch.program == program && previous.launch.args == args {
                previous.catalog_id.clone()
            } else {
                None
            }
        });
        let launch = AgentLaunch { program, args };
        let id = id.unwrap_or_else(|| uuid::Uuid::now_v7().to_string());
        let approval = ApprovalEdit::approve(&id, &launch)?;
        let profile = Profile { id, name: name.trim().into(), launch, catalog_id };
        if let Some(index) = index {
            r.profiles[index] = profile;
        } else {
            r.profiles.push(profile);
        }
        Ok(Some(approval))
    })
}
#[tauri::command]
pub(crate) fn agent_hub_remove(
    window: WebviewWindow,
    app: AppHandle,
    id: String,
) -> Result<HubState, String> {
    main_window(&window)?;
    change(&app, |r| {
        let i = r.profiles.iter().position(|p| p.id == id).ok_or("This custom agent no longer exists.")?;
        r.profiles.remove(i);
        if r.default_id == id {
            r.default_id = "codex".into();
        }
        Ok(Some(ApprovalEdit::remove(&id)))
    })
}
#[tauri::command]
pub(crate) fn agent_hub_default(
    window: WebviewWindow,
    app: AppHandle,
    id: String,
) -> Result<HubState, String> {
    main_window(&window)?;
    change(&app, |r| {
        if !exists(r, &id) {
            return Err("Select a configured agent.".into());
        }
        r.default_id = id;
        Ok(None)
    })
}
#[tauri::command]
pub(crate) fn agent_hub_behavior(
    window: WebviewWindow,
    app: AppHandle,
    instructions: String,
) -> Result<HubState, String> {
    main_window(&window)?;
    if instructions.chars().count() > 3000 {
        return Err("Use up to 3,000 characters for the meeting instructions.".into());
    }
    change(&app, |r| {
        r.behavior = instructions.trim().into();
        Ok(None)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn device_registry_round_trips_profiles_defaults_and_behavior() {
        let folder = tempfile::tempdir().unwrap();
        let old = read(folder.path()).unwrap();
        assert_eq!(old.default_id, "codex");
        let binary = std::env::current_exe().unwrap();
        let saved = Registry {
            default_id: "team".into(),
            behavior: "Answer briefly.".into(),
            profiles: vec![Profile {
                id: "team".into(),
                name: "Team assistant".into(),
                catalog_id: None,
                launch: AgentLaunch { program: binary.clone(), args: vec!["acp".into()] },
            }],
        };
        write(folder.path(), &saved).unwrap();
        let restored = read(folder.path()).unwrap();
        assert!(exists(&restored, "team"));
        assert!(exists(&restored, "claude"));
        assert_eq!(restored.default_id, "team");
        assert_eq!(restored.behavior, saved.behavior);
        assert_eq!(restored.profiles[0].launch.program, binary);
        assert_eq!(restored.profiles[0].launch.args, ["acp"]);
    }
    #[test]
    fn preserves_invalid_settings_and_bounds_profile_values() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("profiles.json");
        std::fs::write(&file, "invalid").unwrap();
        assert!(read(folder.path()).is_err());
        assert_eq!(std::fs::read_to_string(file).unwrap(), "invalid");
        assert!(check_profile("team", &[String::from("--acp")]).is_ok());
        assert!(check_profile("x\ncommand", &[]).is_err());
        assert!(check_profile("valid", &vec![String::from("x"); 33]).is_err());
    }
}
