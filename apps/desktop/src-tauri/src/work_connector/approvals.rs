//! A provider may ask for a decision only after it identifies a permitted read.
//! Each decision belongs to one invocation and expires with its question.
use serde::{Deserialize, Serialize};
use std::{
    future::Future,
    pin::Pin,
    sync::{Arc, OnceLock},
    time::Duration,
};
use uuid::Uuid;

#[derive(Clone, Debug, Serialize)]
pub(super) struct ApprovalRequest {
    pub approval_id: Uuid,
    pub server: String,
    pub tool: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grant_scope: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Decision {
    Allow,
    Deny,
}

type Answer = Pin<Box<dyn Future<Output = bool> + Send>>;
type Broker = Arc<dyn Fn(ApprovalRequest) -> Answer + Send + Sync>;

#[derive(Clone, Default)]
pub(super) struct WorkApprovals {
    broker: Option<Broker>,
    automatic: bool,
    grant_scope: Option<String>,
    pending: Arc<tokio::sync::Mutex<()>>,
    recorder: crate::support_reports::Recorder,
    reported_block: Arc<OnceLock<()>>,
}

impl WorkApprovals {
    pub(super) fn new<F, Fut>(ask: F) -> Self
    where
        F: Fn(ApprovalRequest) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = bool> + Send + 'static,
    {
        Self { broker: Some(Arc::new(move |request| Box::pin(ask(request)))), ..Self::default() }
    }

    pub(super) fn automatic(mut self, enabled: bool) -> Self {
        self.automatic = enabled;
        self
    }

    pub(super) fn with_recorder(mut self, recorder: crate::support_reports::Recorder) -> Self {
        self.recorder = recorder;
        self
    }

    /// Report an attempted external tool that the meeting policy rejected, once per question.
    pub(super) fn policy_blocked(&self, name: &str) {
        if let Some((server, tool)) = name.strip_prefix("mcp__").and_then(|s| s.split_once("__"))
            && !server.is_empty()
            && server != "coruby_project"
            && !tool.is_empty()
        {
            self.reported_block.get_or_init(|| {
                self.recorder.code(crate::support_reports::Code::Agent(
                    crate::support_reports::Agent::WorkToolPolicyBlocked,
                ));
            });
        }
    }

    pub(super) fn for_registration(mut self, pin: Option<&str>) -> Self {
        use sha2::{Digest, Sha256};
        self.grant_scope = pin.map(|pin| {
            let mut digest = Sha256::new();
            digest.update(b"coruby-work-tool-approval-v1\0");
            digest.update(pin.as_bytes());
            format!("{:x}", digest.finalize())
        });
        self
    }

    #[cfg(test)]
    pub(super) fn fixed(allow: bool) -> Self {
        Self::new(move |_| async move { allow })
    }

    pub(super) async fn allow(&self, server: &str, tool: &str) -> bool {
        // Identifiers are also the meeting-grant key. Never truncate them or include tool arguments.
        if ![server, tool].iter().all(|s| {
            !s.is_empty()
                && s.len() <= 96
                && s.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-' | b'.'))
        }) {
            return false;
        }
        if self.automatic {
            return true;
        }
        let Some(ask) = &self.broker else { return false };
        let _one_at_a_time = self.pending.lock().await;
        let request = ApprovalRequest {
            approval_id: Uuid::new_v4(),
            server: server.into(),
            tool: tool.into(),
            grant_scope: self.grant_scope.clone(),
        };
        tokio::time::timeout(Duration::from_secs(75), ask(request)).await.unwrap_or(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn custom_approval_scope_changes_with_the_registration_and_omits_the_launch_identity() {
        let (send, mut notices) = tokio::sync::mpsc::unbounded_channel();
        let approvals = WorkApprovals::new(move |request| {
            send.send(serde_json::to_value(request).unwrap()).unwrap();
            async { true }
        });
        let mut scopes = Vec::new();
        for pin in [None, Some("original-pin"), Some("original-pin"), Some("replacement-pin")] {
            assert!(approvals.clone().for_registration(pin).allow("work", "lookup").await);
            let message = notices.recv().await.unwrap();
            let scope = message.get("grant_scope").and_then(|v| v.as_str()).map(str::to_owned);
            if let Some(pin) = pin {
                assert!(!message.to_string().contains(pin));
                assert_eq!(scope.as_ref().unwrap().len(), 64);
            }
            scopes.push(scope);
        }
        assert!(scopes[0].is_none());
        assert_eq!(scopes[1], scopes[2]);
        assert_ne!(scopes[1], scopes[3]);
    }

    #[tokio::test]
    async fn auto_approval_is_opt_in_and_keeps_the_same_identifier_checks() {
        let ask = WorkApprovals::default();
        assert!(!ask.allow("jira", "get_issue").await);
        let auto = ask.automatic(true);
        assert!(auto.allow("jira", "get_issue").await);
        assert!(!auto.allow("https://example.test/?token=secret", "get_issue").await);
        assert!(!auto.allow("jira", &"x".repeat(97)).await);
    }
}
