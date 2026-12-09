//! Bind private screen viewing to the desktop process attached to the host socket.
use std::sync::OnceLock;

use rand::Rng;
use uuid::Uuid;

pub(crate) const HOST_PROOF_HEADER: &str = "x-coruby-host-proof";

pub(crate) fn host_proof() -> &'static str {
    static PROOF: OnceLock<String> = OnceLock::new();
    PROOF.get_or_init(|| {
        let mut bytes = [0_u8; 32];
        rand::rng().fill(&mut bytes);
        bytes.iter().map(|byte| format!("{byte:02x}")).collect()
    })
}

/// These live authorization reads must bypass the desktop response cache.
pub fn is_grant_request(path: &str) -> bool {
    let mut parts = path.split('/');
    matches!(parts.next(), Some(""))
        && matches!(parts.next(), Some("sessions" | "seats"))
        && parts.next().is_some_and(|id| Uuid::parse_str(id).is_ok())
        && parts.next() == Some("screen-return")
        && matches!(parts.next(), None | Some("token" | "quality"))
        && parts.next().is_none()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_exact_live_grant_routes_bypass_cache() {
        let sid = "51917be2-3d56-453a-af78-556eea44ccc1";
        assert!(is_grant_request(&format!("/sessions/{sid}/screen-return")));
        assert!(is_grant_request(&format!("/seats/{sid}/screen-return/token")));
        for path in ["/sessions/live", "/sessions/fake/screen-return", "/seats/x", "/other"] {
            assert!(!is_grant_request(path));
        }
        assert!(!is_grant_request(&format!("/sessions/{sid}/screen-return/token/other")));
        assert_eq!(host_proof().len(), 64);
        assert_eq!(host_proof(), host_proof());
    }
}
