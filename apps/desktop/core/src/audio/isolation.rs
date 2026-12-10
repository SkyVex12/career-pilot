//! The route actually opened by one live capture source. A candidate replacement has its
//! own handle so a failed device switch cannot grant playback on the previous source.
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

#[derive(Clone)]
pub struct Isolation(Arc<Route>);

struct Route {
    state: Mutex<State>,
    changed: Condvar,
}

struct State {
    route: Result<String, String>,
    capture_failed: bool,
    retry_output: Option<String>,
    revision: u64,
    #[cfg(windows)]
    sensed_jacks: Option<Vec<u32>>,
}

impl Default for Isolation {
    fn default() -> Self {
        Self(Arc::new(Route {
            state: Mutex::new(State {
                route: Err("Playback isolation is unavailable for this call.".into()),
                capture_failed: false,
                retry_output: None,
                revision: 0,
                #[cfg(windows)]
                sensed_jacks: None,
            }),
            changed: Condvar::new(),
        }))
    }
}

impl Isolation {
    /// A fresh capture must verify its own route. When reopening the same physical
    /// endpoint, also carry forward the connectors that were actually plugged in.
    pub fn for_same_output(&self) -> Self {
        let next = Self::default();
        #[cfg(windows)]
        {
            let pins = self.0.state.lock().unwrap().sensed_jacks.clone();
            next.0.state.lock().unwrap().sensed_jacks = pins;
        }
        next
    }

    #[cfg(windows)]
    pub(super) fn verify_jacks(&self, pins: &[u32]) -> bool {
        self.0.state.lock().unwrap().sensed_jacks.get_or_insert_with(|| pins.to_vec()) == pins
    }
    pub fn ready(&self, output_id: String) {
        self.update_route(Ok(output_id), None);
    }

    pub fn unavailable(&self, reason: impl Into<String>) {
        self.unavailable_with_retry(reason, None);
    }

    pub fn unavailable_with_retry(&self, reason: impl Into<String>, retry_output: Option<String>) {
        self.update_route(Err(reason.into()), retry_output);
    }

    fn update_route(&self, route: Result<String, String>, retry_output: Option<String>) {
        let mut state = self.0.state.lock().unwrap();
        // A late device notification cannot revive a failed capture source. Recovery
        // installs a new Isolation handle after its native stream opens.
        if !state.capture_failed && (state.route != route || state.retry_output != retry_output) {
            state.route = route;
            state.retry_output = retry_output;
            self.notify(&mut state);
        }
    }

    pub fn capture_failed(&self, reason: impl Into<String>) {
        self.capture_failed_with_retry(reason, None);
    }

    pub fn capture_failed_with_retry(&self, reason: impl Into<String>, retry_output: Option<String>) {
        let mut state = self.0.state.lock().unwrap();
        state.route = Err(reason.into());
        state.retry_output = retry_output;
        state.capture_failed = true;
        self.notify(&mut state);
    }

    pub fn needs_fallback(&self) -> bool {
        self.0.state.lock().unwrap().capture_failed
    }

    pub fn retry_output(&self) -> Option<String> {
        self.0.state.lock().unwrap().retry_output.clone()
    }

    pub fn status(&self) -> Result<String, String> {
        self.0.state.lock().unwrap().route.clone()
    }

    fn notify(&self, state: &mut State) {
        state.revision = state.revision.wrapping_add(1);
        self.0.changed.notify_all();
    }

    pub fn revision(&self) -> u64 {
        self.0.state.lock().unwrap().revision
    }

    /// The hardware callback can fire while the caller is checking or publishing its
    /// status. A revision recorded before that work also catches a change before waiting.
    pub fn wait_for_change(&self, observed: u64, timeout: Duration) -> bool {
        let state = self.0.state.lock().unwrap();
        let (_state, timeout) =
            self.0.changed.wait_timeout_while(state, timeout, |s| s.revision == observed).unwrap();
        !timeout.timed_out()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn a_shared_endpoint_must_reconnect_its_original_physical_jacks() {
        let initial = Isolation::default();
        assert!(initial.verify_jacks(&[1, 2]));
        initial.ready("headphones".into());
        let retry = initial.for_same_output();
        assert!(retry.status().is_err());
        assert!(!retry.verify_jacks(&[2]));
        assert!(!retry.verify_jacks(&[0, 1]));
        assert!(!retry.verify_jacks(&[]));
        assert!(retry.verify_jacks(&[1, 2]));
    }

    #[test]
    fn only_the_remembered_output_may_be_retried_on_a_new_capture() {
        let route = Isolation::default();
        route.unavailable_with_retry("Another app is changing its output.", Some("earbuds".to_owned()));
        assert_eq!(route.retry_output().as_deref(), Some("earbuds"));
        route.unavailable("This call ended.");
        assert!(route.retry_output().is_none());
        route.capture_failed_with_retry("One app is using two outputs.", Some("earbuds".to_owned()));
        route.ready("speakers".to_owned());
        assert!(route.status().is_err());
        assert_eq!(route.retry_output().as_deref(), Some("earbuds"));
    }

    #[test]
    fn device_loss_between_status_check_and_wait_is_observed_immediately() {
        let route = Isolation::default();
        route.ready("headset".into());
        let before = route.revision();
        assert!(route.status().is_ok());
        route.unavailable("The selected headset disconnected.");
        assert!(route.wait_for_change(before, Duration::ZERO));
        assert!(!route.wait_for_change(route.revision(), Duration::ZERO));
    }
}
