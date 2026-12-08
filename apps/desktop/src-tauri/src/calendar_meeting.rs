use tauri::{Manager, Url, WebviewWindow};
use tauri_plugin_opener::OpenerExt;

use crate::Res;

/// Parse a web link only after checking its literal authority. The commands below pass the
/// resulting URL directly to the system browser from an explicit click in the main window.
fn web_url(raw: &str, max_bytes: usize) -> Option<Url> {
    if raw.len() > max_bytes || raw.chars().any(|c| c.is_control() || c.is_whitespace() || c == '\\') {
        return None;
    }
    let (scheme, rest) = raw.split_once("://")?;
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next()?;
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    url.has_host().then_some(url)
}

fn meeting_url(raw: &str) -> Option<Url> {
    web_url(raw, 4096).filter(|url| url.scheme() == "https")
}

fn open_in_browser(window: WebviewWindow, url: Option<Url>, invalid: &str) -> Res<()> {
    if window.label() != "main" {
        return Err("Open links from the main workspace.".into());
    }
    let address = url.ok_or(invalid)?;
    window
        .app_handle()
        .opener()
        .open_url(address.as_str(), None::<&str>)
        .map_err(|_| "Couldn’t open the link in your browser.".into())
}

#[tauri::command]
pub(crate) fn open_calendar_meeting_url(window: WebviewWindow, url: String) -> Res<()> {
    open_in_browser(window, meeting_url(&url), "This meeting link needs a valid HTTPS address.")
}

#[tauri::command]
pub(crate) fn open_calendar_invitation_url(window: WebviewWindow, url: String) -> Res<()> {
    open_in_browser(window, web_url(&url, 65_536), "This invitation link needs a valid web address.")
}

#[tauri::command]
pub(crate) fn open_application_posting(window: WebviewWindow, url: String) -> Res<()> {
    open_in_browser(window, web_url(&url, 65_536), "This job posting needs a valid web address.")
}

#[cfg(test)]
mod tests {
    use super::{meeting_url, web_url};

    #[test]
    fn invitation_links_preserve_full_web_destinations() {
        let safe_link = format!(
            "https://nam01.safelinks.protection.outlook.com/?url=https%3A%2F%2Fexample.org%2Fm&data={}#join",
            "a".repeat(6000)
        );
        assert_eq!(web_url(&safe_link, 65_536).unwrap().as_str(), safe_link);
        let room = "http://calendar.example.test/building?room=4";
        assert_eq!(web_url(room, 65_536).unwrap().as_str(), room);
        for invalid in [
            "file:///calendar",
            "http:///missing-authority",
            "http://user@calendar.example.test",
            "mailto:someone@example.test",
        ] {
            assert!(web_url(invalid, 65_536).is_none());
        }
        assert!(web_url(&safe_link, 500).is_none());
    }

    #[test]
    fn keeps_join_parameters_for_internet_and_corporate_https_meetings() {
        for link in [
            "https://meet.google.com/abc-defg-hij",
            "https://teams.microsoft.com/l/meetup-join/19%3Ameeting%40thread.v2/0?context=%7B%7D",
            "https://acme.zoom.us/j/123?pwd=a%2Bb%2Fc#success",
            "https://rooms.acme.org:8443/join/alex@example.org?ticket=1",
            "https://conference.internal/join",
            "https://meetbox/join",
            "https://192.168.24.5/room",
            "https://[fd00::35]:8443/join",
        ] {
            assert_eq!(meeting_url(link).unwrap().as_str(), link);
        }
    }

    #[test]
    fn rejects_credentials_missing_hosts_and_ambiguous_meeting_addresses() {
        for link in [
            "http://meet.google.com/room",
            "javascript:alert(1)",
            "file:///room",
            "zoommtg://zoom.us/join",
            "https:rooms.acme.org",
            "https:////rooms.acme.org",
            "https://@rooms.acme.org/",
            "https://person:secret@rooms.acme.org",
            "https://rooms.acme.org\\@localhost",
            "https://rooms.\nacme.org",
            "https://rooms.acme.org/a b",
            "https://rooms.acme.org/\u{7}",
            "https://",
            "https://?join=123",
            "https://[broken-host",
            "https://acme.zoom.us:70000/room",
        ] {
            assert!(meeting_url(link).is_none(), "accepted {link:?}");
        }
        assert!(meeting_url(&format!("https://rooms.acme.org/{}", "a".repeat(4096))).is_none());
    }
}
