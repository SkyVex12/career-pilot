use tauri::{Manager, Url, WebviewWindow};
use tauri_plugin_opener::OpenerExt;

use crate::Res;

/// Conferencing vendors may use a customer's own HTTPS domain. Keep this opener separate from
/// the fixed calendar sign-in providers and pass a parsed URL directly to the system browser.
fn meeting_url(raw: &str) -> Option<Url> {
    if raw.len() > 4096 || raw.chars().any(|c| c.is_control() || c.is_whitespace() || c == '\\') {
        return None;
    }
    let prefix = raw.get(..8)?;
    if !prefix.eq_ignore_ascii_case("https://") {
        return None;
    }
    let authority = raw[8..].split(['/', '?', '#']).next()?;
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    url.has_host().then_some(url)
}

#[tauri::command]
pub(crate) fn open_calendar_meeting_url(window: WebviewWindow, url: String) -> Res<()> {
    if window.label() != "main" {
        return Err("Open calendar meetings from the main workspace.".into());
    }
    let meeting = meeting_url(&url).ok_or("This meeting link needs a valid HTTPS address.")?;
    window
        .app_handle()
        .opener()
        .open_url(meeting.as_str(), None::<&str>)
        .map_err(|_| "Couldn’t open the meeting link in your browser.".into())
}

#[cfg(test)]
mod tests {
    use super::meeting_url;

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
