//! Machine-local MCP profiles exported to the user's selected client.
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs,
    io::{ErrorKind, Write},
    net::IpAddr,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{Manager, WebviewWindow};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "transport", rename_all = "lowercase", deny_unknown_fields)]
pub enum Profile {
    Http { name: String, url: String, token_env: Option<String> },
    Stdio { name: String, command: String, args: Vec<String> },
}

static STORE: Mutex<()> = Mutex::new(());
const STORE_ERROR: &str = "Could not access MCP profiles on this computer.";

fn is_identifier(s: &str, env: bool) -> bool {
    if s.is_empty() || s.len() > 128 {
        return false;
    }
    let mut chars = s.bytes();
    if env && !chars.next().is_some_and(|c| c == b'_' || c.is_ascii_alphabetic()) {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == b'_' || (!env && c == b'-'))
}

fn validate(profiles: &[Profile]) -> Result<(), String> {
    if profiles.len() > 128 {
        return Err("At most 128 MCP servers can be saved.".into());
    }
    let mut names = HashSet::new();
    for profile in profiles {
        let name = match profile {
            Profile::Http { name, url, token_env } => {
                let endpoint = reqwest::Url::parse(url).map_err(|_| "Enter a valid MCP server URL.")?;
                let host = endpoint.host_str().unwrap_or("").trim_matches(['[', ']']);
                let local = host.eq_ignore_ascii_case("localhost")
                    || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback());
                if host.is_empty()
                    || url.chars().any(char::is_control)
                    || url.len() > 2048
                    || !(endpoint.scheme() == "https" || (endpoint.scheme() == "http" && local))
                {
                    return Err("Use HTTPS, or HTTP on a loopback address.".into());
                }
                if !endpoint.username().is_empty()
                    || endpoint.password().is_some()
                    || endpoint.fragment().is_some()
                    || endpoint.query_pairs().any(|(key, _)| {
                        matches!(
                            key.to_ascii_lowercase().as_str(),
                            "token"
                                | "access_token"
                                | "api_key"
                                | "apikey"
                                | "key"
                                | "authorization"
                                | "password"
                                | "signature"
                                | "x-amz-signature"
                        )
                    })
                {
                    return Err(
                        "Remove credentials or fragments from the URL and authenticate in the MCP client."
                            .into(),
                    );
                }
                if token_env.as_deref().is_some_and(|key| !is_identifier(key, true)) {
                    return Err("Enter an environment variable name such as DOCS_TOKEN.".into());
                }
                name
            }
            Profile::Stdio { name, command, args } => {
                if command.trim().is_empty() || command.len() > 1024 || command.chars().any(char::is_control)
                {
                    return Err("Enter one executable name or path.".into());
                }
                if args.len() > 64 || args.iter().any(|arg| arg.len() > 4096 || arg.contains('\0')) {
                    return Err("Use at most 64 arguments of up to 4,096 bytes each.".into());
                }
                name
            }
        };
        if !is_identifier(name, false) {
            return Err("Use letters, numbers, underscores or hyphens for the server name.".into());
        }
        if !names.insert(name.to_ascii_lowercase()) {
            return Err("Choose a unique server name.".into());
        }
    }
    Ok(())
}

fn path(window: &WebviewWindow) -> Result<PathBuf, String> {
    if window.label() != "main" {
        return Err("Manage MCP servers in the main window.".into());
    }
    Ok(window.app_handle().path().app_config_dir().map_err(|_| STORE_ERROR)?.join("agent-mcp-profiles.json"))
}

fn read(path: &Path) -> Result<Vec<Profile>, String> {
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err(STORE_ERROR.into()),
    };
    let profiles: Vec<Profile> =
        serde_json::from_reader(file).map_err(|_| "Could not read saved MCP profiles.")?;
    validate(&profiles)?;
    Ok(profiles)
}

fn save(path: &Path, expected: &[Profile], profiles: &[Profile]) -> Result<(), String> {
    validate(profiles)?;
    if read(path)? != expected {
        return Err("MCP profiles changed. Reload them before saving.".into());
    }
    let dir = path.parent().ok_or(STORE_ERROR)?;
    fs::create_dir_all(dir).map_err(|_| STORE_ERROR)?;
    let mut temp = tempfile::NamedTempFile::new_in(dir).map_err(|_| STORE_ERROR)?;
    serde_json::to_writer(temp.as_file_mut(), profiles).map_err(|_| STORE_ERROR)?;
    temp.flush().and_then(|_| temp.as_file().sync_all()).map_err(|_| STORE_ERROR)?;
    temp.persist(path).map_err(|_| STORE_ERROR)?;
    Ok(())
}

#[tauri::command]
pub fn agent_mcp_list(window: WebviewWindow) -> Result<Vec<Profile>, String> {
    read(&path(&window)?)
}

#[tauri::command]
pub fn agent_mcp_save(
    window: WebviewWindow,
    expected: Vec<Profile>,
    profiles: Vec<Profile>,
) -> Result<(), String> {
    let file = path(&window)?;
    let _guard = STORE.lock().map_err(|_| STORE_ERROR)?;
    save(&file, &expected, &profiles)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn remote(url: &str) -> Profile {
        Profile::Http { name: "docs".into(), url: url.into(), token_env: None }
    }

    #[test]
    fn accepts_https_and_loopback_but_rejects_embedded_credentials() {
        for url in
            ["https://docs.example/mcp?version=2", "http://127.0.0.2:8001/mcp", "http://[::1]:8001/mcp"]
        {
            assert!(validate(&[remote(url)]).is_ok());
        }
        for url in [
            "http://docs.example/mcp",
            "https://a:secret@docs.example",
            "https://docs.example/mcp?access_token=s",
            "file:///secret",
        ] {
            assert!(validate(&[remote(url)]).is_err());
        }
    }
    #[test]
    fn atomically_edits_profiles_and_preserves_other_changes() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("profiles.json");
        let first = vec![remote("https://example.test/mcp")];
        save(&file, &[], &first).unwrap();
        let next = vec![Profile::Stdio {
            name: "local".into(),
            command: "docs-tool".into(),
            args: vec!["file with spaces".into()],
        }];
        assert!(save(&file, &[], &next).is_err());
        assert_eq!(read(&file).unwrap(), first);
        save(&file, &first, &next).unwrap();
        assert_eq!(read(&file).unwrap(), next);
        save(&file, &next, &[]).unwrap();
        assert!(read(&file).unwrap().is_empty());
    }
}
