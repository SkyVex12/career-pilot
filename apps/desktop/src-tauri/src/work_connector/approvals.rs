//! A provider may ask for a decision only after it identifies a permitted read.
//! Each decision belongs to one invocation and expires with its question.
use serde::{Deserialize, Serialize};
use std::{future::Future, pin::Pin, sync::Arc, time::Duration};
use uuid::Uuid;

#[derive(Clone, Debug, Serialize)]
pub(super) struct ApprovalRequest {
    pub approval_id: Uuid,
    pub server: String,
    pub tool: String,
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
    pending: Arc<tokio::sync::Mutex<()>>,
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
        let request =
            ApprovalRequest { approval_id: Uuid::new_v4(), server: server.into(), tool: tool.into() };
        tokio::time::timeout(Duration::from_secs(75), ask(request)).await.unwrap_or(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
