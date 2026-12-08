use serde::Serialize;
use serde_json::Value;
use tokio::sync::watch;

#[derive(Clone, Default)]
pub(super) struct Progress {
    pub text: String,
    pub usage: Usage,
}

pub(super) type Publisher = watch::Sender<Progress>;

/// Provider payloads can include billing data, identifiers and arbitrary descriptions.
/// Only the numerical fields and fixed statuses below leave the work laptop.
#[derive(Clone, Default, PartialEq, Serialize)]
pub(super) struct Usage {
    #[serde(skip_serializing_if = "Option::is_none")]
    input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cached_input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning_output_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    context_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    context_window: Option<u64>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    rate_limits: Vec<RateWindow>,
}

#[derive(Clone, Default, PartialEq, Serialize)]
struct RateWindow {
    #[serde(skip_serializing_if = "Option::is_none")]
    window_minutes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    used_percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    resets_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<&'static str>,
}

fn count(v: &Value) -> Option<u64> {
    v.as_u64().filter(|n| *n <= 1_000_000_000_000)
}

fn positive(v: &Value) -> Option<u64> {
    count(v).filter(|n| *n > 0)
}

fn epoch_seconds(v: &Value) -> Option<u64> {
    v.as_u64().filter(|n| *n <= 253_402_300_799)
}

fn percent(v: &Value, maximum: f64) -> Option<f64> {
    v.as_f64().filter(|p| (0.0..=maximum).contains(p)).map(|p| p * (100.0 / maximum))
}

impl Usage {
    pub(super) fn is_empty(&self) -> bool {
        self == &Self::default()
    }

    fn codex_tokens(&mut self, usage: &Value) {
        let last = &usage["last"];
        // The cumulative total counts repeated context, while last is the latest request.
        self.input_tokens = count(&last["inputTokens"]).or(self.input_tokens);
        self.cached_input_tokens = count(&last["cachedInputTokens"]).or(self.cached_input_tokens);
        self.output_tokens = count(&last["outputTokens"]).or(self.output_tokens);
        self.reasoning_output_tokens = count(&last["reasoningOutputTokens"]).or(self.reasoning_output_tokens);
        self.context_tokens = count(&last["totalTokens"]).or(self.context_tokens);
        self.context_window = positive(&usage["modelContextWindow"]).or(self.context_window);
    }

    fn window(&mut self, window: RateWindow) {
        if window.used_percent.is_none() && window.resets_at.is_none() && window.status.is_none() {
            return;
        }
        if let Some(old) = self.rate_limits.iter_mut().find(|w| w.window_minutes == window.window_minutes) {
            // Never carry a previous reset period's percentage into a new window.
            if old.resets_at.is_some() && window.resets_at.is_some() && old.resets_at != window.resets_at {
                *old = window;
            } else {
                old.resets_at = window.resets_at.or(old.resets_at);
                old.used_percent = window.used_percent.or(old.used_percent);
                old.status = window.status.or(old.status);
            }
        } else if self.rate_limits.len() < 4 {
            self.rate_limits.push(window);
            self.rate_limits.sort_by_key(|w| w.window_minutes);
        }
    }

    fn codex_limits(&mut self, snapshot: &Value) {
        if snapshot["limitId"].as_str().is_some_and(|id| id != "codex") {
            return;
        }
        for key in ["primary", "secondary"] {
            let w = &snapshot[key];
            if let Some(used_percent) = percent(&w["usedPercent"], 100.0) {
                self.window(RateWindow {
                    window_minutes: positive(&w["windowDurationMins"]),
                    used_percent: Some(used_percent),
                    resets_at: epoch_seconds(&w["resetsAt"]),
                    status: None,
                });
            }
        }
    }

    fn claude_tokens(&mut self, usage: &Value, current_message: bool) {
        let read = count(&usage["cache_read_input_tokens"]);
        let writes = count(&usage["cache_creation_input_tokens"]).unwrap_or(0);
        if let Some(uncached) = count(&usage["input_tokens"]) {
            let total = uncached + read.unwrap_or(0) + writes;
            self.input_tokens = Some(total);
            if current_message {
                // Claude measures context from the last input, including cache reads and writes.
                self.context_tokens = Some(total);
            }
        }
        self.cached_input_tokens = read.or(self.cached_input_tokens);
        self.output_tokens = count(&usage["output_tokens"]).or(self.output_tokens);
        self.reasoning_output_tokens =
            count(&usage["output_tokens_details"]["thinking_tokens"]).or(self.reasoning_output_tokens);
    }

    fn claude_limits(&mut self, info: &Value) {
        // Some CLI versions report both windows while omitting the representative utilization.
        for (name, minutes) in [("five_hour", 300), ("seven_day", 10_080)] {
            let win = &info["unifiedWindows"][name];
            if win.is_object() {
                self.window(RateWindow {
                    window_minutes: Some(minutes),
                    used_percent: percent(&win["utilization"], 1.0),
                    resets_at: epoch_seconds(&win["resetsAt"]),
                    status: None,
                });
            }
        }
        let status = match info["status"].as_str() {
            Some("allowed") => Some("allowed"),
            Some("allowed_warning") => Some("warning"),
            Some("rejected") => Some("limited"),
            _ => None,
        };
        // Model-specific and overage buckets are separate from the two account-wide windows.
        let duration = match info["rateLimitType"].as_str() {
            Some("five_hour") => Some(300),
            Some("seven_day") => Some(10_080),
            Some(_) => return,
            None => None,
        };
        self.window(RateWindow {
            window_minutes: duration,
            used_percent: percent(&info["utilization"], 1.0),
            resets_at: epoch_seconds(&info["resetsAt"]),
            status,
        });
    }
}

fn observe(publish: &Publisher, update: impl FnOnce(&mut Usage)) {
    publish.send_if_modified(|progress| {
        let before = progress.usage.clone();
        update(&mut progress.usage);
        progress.usage != before
    });
}

pub(super) fn codex_event(publish: &Publisher, msg: &Value, thread: &str) {
    if msg["method"] == "thread/tokenUsage/updated" && msg["params"]["threadId"] == thread {
        observe(publish, |u| u.codex_tokens(&msg["params"]["tokenUsage"]));
    } else if msg["method"] == "account/rateLimits/updated" {
        observe(publish, |u| u.codex_limits(&msg["params"]["rateLimits"]));
    } else if msg["id"] == 5 && msg.get("method").is_none() && msg["result"].is_object() {
        let result = &msg["result"];
        let window = result["rateLimitsByLimitId"].get("codex").unwrap_or(&result["rateLimits"]);
        observe(publish, |u| u.codex_limits(window));
    }
}

pub(super) fn claude_event(publish: &Publisher, msg: &Value, model: &mut Option<String>) {
    if !msg["parent_tool_use_id"].is_null() {
        return;
    }
    let event = &msg["event"];
    let message = match msg["type"].as_str() {
        Some("assistant") => &msg["message"],
        Some("stream_event") if event["type"] == "message_start" => &event["message"],
        Some("stream_event") if event["type"] == "message_delta" => {
            observe(publish, |u| u.claude_tokens(&event["usage"], true));
            return;
        }
        Some("rate_limit_event") => {
            observe(publish, |u| u.claude_limits(&msg["rate_limit_info"]));
            return;
        }
        Some("result") if msg["subtype"] == "success" => {
            let models = msg["modelUsage"].as_object();
            let selected = models.and_then(|all| {
                model
                    .as_deref()
                    .and_then(|id| all.get(id))
                    .or_else(|| if all.len() == 1 { all.values().next() } else { None })
            });
            observe(publish, |u| {
                u.claude_tokens(&msg["usage"], false);
                if let Some(stats) = selected {
                    u.context_window = positive(&stats["contextWindow"]).or(u.context_window);
                }
            });
            return;
        }
        _ => return,
    };
    if let Some(id) = message["model"].as_str().filter(|s| s.len() <= 256) {
        *model = Some(id.into());
    }
    observe(publish, |u| u.claude_tokens(&message["usage"], true));
}

/// Exec reports turn accounting at completion but does not report a context window.
pub(super) fn codex_exec_tokens(publish: &Publisher, value: &Value) {
    observe(publish, |u| {
        u.input_tokens = count(&value["input_tokens"]);
        u.cached_input_tokens = count(&value["cached_input_tokens"]);
        u.output_tokens = count(&value["output_tokens"]);
        u.reasoning_output_tokens = count(&value["reasoning_output_tokens"]);
    });
}

pub(super) fn acp_context(publish: &Publisher, update: &Value) {
    if let (Some(used), Some(size)) = (count(&update["used"]), positive(&update["size"])) {
        observe(publish, |usage| {
            usage.context_tokens = Some(used);
            usage.context_window = Some(size);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn codex_exports_last_context_and_only_the_subscription_window_values() {
        let (send, recv) = watch::channel(Progress::default());
        let usage = json!({"last":{"inputTokens":12,"cachedInputTokens":2,"outputTokens":6,
            "reasoningOutputTokens":1,"totalTokens":18},"total":{"totalTokens":999},"modelContextWindow":100});
        codex_event(
            &send,
            &json!({"method":"thread/tokenUsage/updated","params":{"threadId":"another","tokenUsage":usage}}),
            "mine",
        );
        assert!(recv.borrow().usage.is_empty());
        codex_event(
            &send,
            &json!({"method":"thread/tokenUsage/updated","params":{"threadId":"mine","tokenUsage":usage}}),
            "mine",
        );
        codex_event(
            &send,
            &json!({"id":5,"result":{"accountId":"private","rateLimitsByLimitId":{"codex":{
            "credits":{"balance":"private"},"primary":{"usedPercent":27,"windowDurationMins":300,"resetsAt":1850000000}}}}}),
            "mine",
        );
        assert_eq!(
            json!(recv.borrow().usage),
            json!({"input_tokens":12,"cached_input_tokens":2,
            "output_tokens":6,"reasoning_output_tokens":1,"context_tokens":18,"context_window":100,
            "rate_limits":[{"window_minutes":300,"used_percent":27.0,"resets_at":1850000000}]})
        );
    }

    #[test]
    fn claude_reads_context_from_the_last_message_and_measured_limits_only() {
        let (send, recv) = watch::channel(Progress::default());
        let mut model = None;
        claude_event(
            &send,
            &json!({"type":"assistant","message":{"model":"m","usage":{
            "input_tokens":3,"cache_creation_input_tokens":5,"cache_read_input_tokens":7,"output_tokens":2}}}),
            &mut model,
        );
        claude_event(
            &send,
            &json!({"type":"result","subtype":"success","modelUsage":{"m":{"contextWindow":200},"other":{"contextWindow":100}},
            "usage":{"input_tokens":30,"cache_creation_input_tokens":50,"cache_read_input_tokens":70,"output_tokens":20,
            "output_tokens_details":{"thinking_tokens":4}}}),
            &mut model,
        );
        assert_eq!(
            json!(recv.borrow().usage),
            json!({"context_tokens":15,"context_window":200,"input_tokens":150,
            "cached_input_tokens":70,"output_tokens":20,"reasoning_output_tokens":4})
        );
        claude_event(
            &send,
            &json!({"type":"rate_limit_event","rate_limit_info":{"rateLimitType":"five_hour","status":"allowed_warning",
            "unifiedWindows":{"five_hour":{"utilization":0.75,"resetsAt":1850000000},"seven_day":{"utilization":0.25,"resetsAt":1851000000}},
            "creditBalance":"private"}}),
            &mut model,
        );
        assert_eq!(
            json!(recv.borrow().usage)["rate_limits"],
            json!([
            {"used_percent":75.0,"window_minutes":300,"resets_at":1850000000,"status":"warning"},
            {"used_percent":25.0,"window_minutes":10080,"resets_at":1851000000}])
        );
        claude_event(
            &send,
            &json!({"type":"rate_limit_event","rate_limit_info":{"rateLimitType":"five_hour",
            "status":"allowed","resetsAt":1850018000}}),
            &mut model,
        );
        assert_eq!(
            json!(recv.borrow().usage)["rate_limits"][0],
            json!({"window_minutes":300,"resets_at":1850018000,"status":"allowed"})
        );
    }
}
