use std::time::{Duration, Instant};

/// Restoring, showing and focusing a window often happen in one burst.
pub const FOREGROUND_COOLDOWN: Duration = Duration::from_secs(10);

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum CheckTrigger {
    Scheduled,
    Foreground,
    Reopen,
    User,
}

/// One pending or active check includes the package download, so a focus or a manual check
/// never queues another download behind it. Explicit checks bypass the foreground cooldown.
#[derive(Default)]
pub struct CheckQueue {
    active: bool,
    pub by_user: bool,
    finished: Option<Instant>,
}

impl CheckQueue {
    pub fn request(&mut self, trigger: CheckTrigger, now: Instant) -> bool {
        if self.active {
            self.by_user |= trigger == CheckTrigger::User;
            return false;
        }
        if trigger == CheckTrigger::Foreground
            && self.finished.is_some_and(|last| now.saturating_duration_since(last) < FOREGROUND_COOLDOWN)
        {
            return false;
        }
        self.active = true;
        self.by_user = trigger == CheckTrigger::User;
        true
    }

    /// A user can join after the current manifest request receives its response.
    pub fn finish(&mut self, now: Instant) -> bool {
        self.finished = Some(now);
        self.active = false;
        std::mem::take(&mut self.by_user)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const S: Duration = Duration::from_secs(1);

    #[test]
    fn cold_start_show_restore_and_focus_share_the_same_check() {
        let start = Instant::now();
        let mut checks = CheckQueue::default();
        assert!(checks.request(CheckTrigger::Scheduled, start));
        assert!(!checks.request(CheckTrigger::Foreground, start));
        assert!(!checks.request(CheckTrigger::Foreground, start + 20 * S));
        assert!(!checks.request(CheckTrigger::User, start + 21 * S));
        assert!(checks.by_user);
        let finished = start + 25 * S;
        assert!(checks.finish(finished));
        assert!(!checks.by_user);
        assert!(!checks.request(CheckTrigger::Foreground, finished + FOREGROUND_COOLDOWN - S));
        assert!(checks.request(CheckTrigger::Foreground, finished + FOREGROUND_COOLDOWN));
    }

    #[test]
    fn explicit_requests_and_timers_bypass_only_the_foreground_cooldown() {
        let start = Instant::now();
        let mut checks = CheckQueue::default();
        assert!(checks.request(CheckTrigger::Foreground, start));
        assert!(!checks.request(CheckTrigger::Scheduled, start));
        checks.finish(start);
        assert!(checks.request(CheckTrigger::User, start));
        assert!(checks.by_user);
        assert!(!checks.request(CheckTrigger::User, start));
        checks.finish(start);
        assert!(checks.request(CheckTrigger::Scheduled, start));
        assert!(!checks.by_user);
    }

    #[test]
    fn deliberate_reopen_probes_again_immediately_and_shares_its_result_with_the_focus_burst() {
        let now = Instant::now();
        let mut queue = CheckQueue::default();
        assert!(queue.request(CheckTrigger::Scheduled, now));
        queue.finish(now);
        assert!(!queue.request(CheckTrigger::Foreground, now));
        assert!(queue.request(CheckTrigger::Reopen, now));
        assert!(!queue.request(CheckTrigger::Reopen, now));
        assert!(!queue.request(CheckTrigger::Foreground, now));
        queue.finish(now);
        assert!(queue.request(CheckTrigger::Reopen, now));
        assert!(!queue.by_user);
    }

    #[test]
    fn simultaneous_foreground_signals_only_wake_one_worker() {
        use std::sync::{Barrier, Mutex};
        let queue = Mutex::new(CheckQueue::default());
        let barrier = Barrier::new(8);
        let accepted = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..8)
                .map(|_| {
                    scope.spawn(|| {
                        barrier.wait();
                        queue.lock().unwrap().request(CheckTrigger::Foreground, Instant::now())
                    })
                })
                .collect();
            handles.into_iter().map(|handle| handle.join().unwrap()).filter(|accepted| *accepted).count()
        });
        assert_eq!(accepted, 1);
    }
}
