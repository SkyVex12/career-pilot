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
    revision: u64,
}

impl Default for Isolation {
    fn default() -> Self {
        Self(Arc::new(Route {
            state: Mutex::new(State {
                route: Err("Playback isolation is unavailable for this call.".into()),
                capture_failed: false,
                revision: 0,
            }),
            changed: Condvar::new(),
        }))
    }
}

impl Isolation {
    pub fn ready(&self, output_id: String) {
        self.update_route(Ok(output_id));
    }

    pub fn unavailable(&self, reason: impl Into<String>) {
        self.update_route(Err(reason.into()));
    }

    fn update_route(&self, route: Result<String, String>) {
        let mut state = self.0.state.lock().unwrap();
        // A late device notification cannot revive a failed capture source. Recovery
        // installs a new Isolation handle after its native stream opens.
        if !state.capture_failed && state.route != route {
            state.route = route;
            self.notify(&mut state);
        }
    }

    pub fn capture_failed(&self, reason: impl Into<String>) {
        let mut state = self.0.state.lock().unwrap();
        state.route = Err(reason.into());
        state.capture_failed = true;
        self.notify(&mut state);
    }

    pub fn needs_fallback(&self) -> bool {
        self.0.state.lock().unwrap().capture_failed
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
