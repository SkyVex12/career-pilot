use std::sync::OnceLock;

use super::ProcessTree;

/// Retain process identities observed together at launch. Windows' snapshot only
/// keeps the PID of an exited parent, which may later belong to a different process.
#[derive(Default)]
pub(super) struct LaunchAncestry {
    // Youngest first. Each accepted parent was alive and older than its child.
    chain: Vec<(u32, u64)>,
    reached_root: bool,
}

impl LaunchAncestry {
    fn capture(mut tree: ProcessTree, mut pid: u32) -> Self {
        let mut ancestry = Self::default();
        while let Some(birth) = tree.birth(pid) {
            if ancestry.chain.last().is_some_and(|&(_, child_birth)| birth >= child_birth)
                || ancestry.chain.iter().any(|&(seen, _)| seen == pid)
            {
                break;
            }
            ancestry.chain.push((pid, birth));
            match tree.parents.get(&pid) {
                Some(0) => {
                    ancestry.reached_root = true;
                    break;
                }
                Some(&parent) => pid = parent,
                None => break,
            }
        }
        ancestry
    }

    pub(super) fn contains_ancestor(&self, pid: u32, birth: u64) -> Option<bool> {
        if self.chain.contains(&(pid, birth)) {
            Some(true)
        } else if self.reached_root || self.chain.last().is_some_and(|&(_, oldest)| oldest < birth) {
            // Every earlier ancestor had already started before this candidate existed.
            Some(false)
        } else {
            None
        }
    }

    fn covers_launch_of(&self, pid: u32, birth: u64) -> Option<bool> {
        let &(_, oldest) = self.chain.last()?;
        Some(self.reached_root || oldest < birth || self.chain.contains(&(pid, birth)))
    }
}

pub(super) fn current() -> &'static LaunchAncestry {
    static AT_LAUNCH: OnceLock<LaunchAncestry> = OnceLock::new();
    AT_LAUNCH.get_or_init(|| {
        ProcessTree::snapshot()
            .map(|tree| LaunchAncestry::capture(tree, std::process::id()))
            .unwrap_or_default()
    })
}

/// Snapshot CoRuby's launcher before an installer or updater exits. Reports
/// whether Windows supplied a verifiable immediate parent for this process.
pub fn remember_windows_launch_ancestry() -> bool {
    current().chain.len() >= 2
}

/// Whether our verified startup history reaches back to the live desktop shell.
/// A missing process identity leaves the result unknown.
pub fn windows_launch_predates_or_includes(shell_pid: u32) -> Option<bool> {
    let chain = current();
    if chain.reached_root {
        return Some(true);
    }
    let shell = super::SelectedProcess::pin(shell_pid).ok()??;
    chain.covers_launch_of(shell_pid, shell.birth)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshot(parents: &[(u32, u32)], births: &[(u32, Option<u64>)]) -> LaunchAncestry {
        LaunchAncestry::capture(
            ProcessTree {
                parents: parents.iter().copied().collect(),
                births: births.iter().copied().collect(),
                system: Default::default(),
            },
            40,
        )
    }

    #[test]
    fn a_short_lived_launcher_does_not_hide_independent_headset_apps() {
        // The shell predates the headset app. Its own parent was already gone
        // at launch. The installer and shell can both disappear before a call.
        let chain = snapshot(
            &[(40, 30), (30, 20), (20, 10)],
            &[(40, Some(8)), (30, Some(7)), (20, Some(2)), (10, None)],
        );
        assert_eq!(chain.contains_ancestor(15, 4), Some(false));
        assert_eq!(chain.contains_ancestor(30, 7), Some(true));
        assert_eq!(chain.contains_ancestor(20, 2), Some(true));
        assert_eq!(chain.contains_ancestor(30, 10), Some(false));
        assert_eq!(chain.contains_ancestor(15, 1), None);
    }

    #[test]
    fn an_unverified_link_cannot_rule_out_older_ancestors() {
        for parent_birth in [None, Some(8), Some(9)] {
            let chain = snapshot(&[(40, 30), (30, 0)], &[(40, Some(8)), (30, parent_birth)]);
            assert_eq!(chain.chain.len(), 1);
            assert_eq!(chain.contains_ancestor(15, 4), None);
            assert_eq!(chain.contains_ancestor(15, 9), Some(false));
        }
    }

    #[test]
    fn a_complete_snapshot_can_rule_out_even_an_older_candidate() {
        let chain = snapshot(&[(40, 30), (30, 0)], &[(40, Some(8)), (30, Some(3))]);
        assert_eq!(chain.contains_ancestor(15, 1), Some(false));
        assert_eq!(chain.contains_ancestor(30, 3), Some(true));
        assert_eq!(chain.covers_launch_of(15, 1), Some(true));
    }

    #[test]
    fn a_partial_snapshot_must_reach_the_shell_or_predate_it() {
        let chain = snapshot(&[(40, 30), (30, 15)], &[(40, Some(8)), (30, Some(4)), (15, None)]);
        assert_eq!(chain.covers_launch_of(30, 4), Some(true));
        assert_eq!(chain.covers_launch_of(20, 5), Some(true));
        assert_eq!(chain.covers_launch_of(20, 4), Some(false));
        assert_eq!(chain.covers_launch_of(20, 3), Some(false));
        assert_eq!(LaunchAncestry::default().covers_launch_of(20, 5), None);
    }
}
