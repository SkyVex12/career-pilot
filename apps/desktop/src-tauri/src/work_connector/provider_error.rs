//! Local provider failures may contain credentials or project text. Only fixed guidance leaves this laptop.
use serde_json::Value;

// A specific cause takes precedence over a generic HTTP status from the same error.
#[derive(Clone, Copy, Eq, Ord, PartialEq, PartialOrd)]
enum Cause {
    Region,
    Billing,
    Quota,
    Context,
    Model,
    Rate,
    Auth,
    Permission,
    Unavailable,
    Network,
    CliVersion,
    NodeRuntime,
}

impl Cause {
    fn guidance(self) -> &'static str {
        match self {
            Self::Region => {
                "The AI provider does not support the region it sees for the work laptop. If you use a VPN, check that its location matches your supported work location, then retry."
            }
            Self::Billing => {
                "The AI provider reported a billing or spending limit. Check credits and spending limits for the work laptop’s AI account before retrying."
            }
            Self::Quota => {
                "The work laptop’s AI account has reached its usage limit. Check Usage for a reset time, or review the account’s limits before retrying."
            }
            Self::Context => {
                "This request exceeded the model’s context limit. Start a new question with a shorter prompt, or select a model with a larger context window."
            }
            Self::Model => {
                "The selected model or reasoning effort is unavailable for this AI account. Choose a supported model or the CLI default and send a new question."
            }
            Self::Rate => {
                "The AI provider temporarily limited requests from the work laptop. Wait for the provider’s retry window, then try again."
            }
            Self::Auth => {
                "The work laptop’s AI sign-in was rejected. Open the selected AI on that laptop, sign in again, then retry."
            }
            Self::Permission => {
                "The AI provider denied access. Check the work laptop account’s model permissions and your organization’s access settings, then retry."
            }
            Self::Unavailable => "The AI provider is temporarily unavailable. Wait a moment and retry.",
            Self::CliVersion => {
                "The installed agent CLI does not recognize a required option. Check the executable shown in Agents on the computer running it."
            }
            Self::NodeRuntime => {
                "The installed agent CLI could not find Node.js. Repair its installation or install its native CLI on the work laptop, then reopen CoRuby."
            }
            Self::Network => {
                "The work laptop could not reach the AI provider. Check its network or proxy connection, then retry."
            }
        }
    }
}

pub(super) fn diagnostic_code(guidance: &str) -> crate::support_reports::Agent {
    use crate::support_reports::Agent;
    if guidance == Cause::Region.guidance() {
        return Agent::RegionRestricted;
    }
    if [Cause::Quota, Cause::Billing, Cause::Rate].iter().any(|c| c.guidance() == guidance) {
        return Agent::UsageLimit;
    }
    if [Cause::Auth, Cause::Permission].iter().any(|c| c.guidance() == guidance) {
        return Agent::AuthenticationFailed;
    }
    if is_cli_rejection(guidance) {
        return Agent::LaunchOptionRejected;
    }
    if [Cause::Unavailable, Cause::Network, Cause::NodeRuntime, Cause::Model]
        .iter()
        .any(|c| c.guidance() == guidance)
    {
        return Agent::Unavailable;
    }
    if guidance.ends_with("closed the stream before finishing its answer.") {
        return Agent::Interrupted;
    }
    Agent::RequestFailed
}

fn status(code: u64) -> Option<Cause> {
    match code {
        401 => Some(Cause::Auth),
        402 => Some(Cause::Billing),
        403 => Some(Cause::Permission),
        429 => Some(Cause::Rate),
        500 | 502..=504 | 529 => Some(Cause::Unavailable),
        _ => None,
    }
}

fn classify(text: &str) -> Option<Cause> {
    let lower = text.to_ascii_lowercase();
    let patterns: &[(Cause, &[&str])] = &[
        (
            Cause::Region,
            &[
                "unsupported_country_region_territory",
                "region_not_supported",
                "unsupported_region",
                "country, region, or territory not supported",
                "region is not supported",
                "region is restricted",
                "not available in your region",
                "not supported in your country",
                "unsupported country or region",
                "not available in your country",
                "not supported in your region",
                "not available in your location",
            ],
        ),
        (
            Cause::Billing,
            &[
                "credit_balance_exhausted",
                "spend_limit_exceeded",
                "enforced_spend_limit_reached",
                "billing_error",
                "credit balance is too low",
                "insufficient credits",
                "spending limit reached",
            ],
        ),
        (
            Cause::Quota,
            &[
                "insufficient_quota",
                "usagelimitexceeded",
                "usage_limit_exceeded",
                "sessionbudgetexceeded",
                "usage limit reached",
                "usage limit exceeded",
                "reached your usage limit",
                "hit your usage limit",
                "hit your limit",
                "reached your api usage limit",
                "exceeded your current quota",
                "quota exceeded",
            ],
        ),
        (
            Cause::Context,
            &[
                "contextwindowexceeded",
                "context_length_exceeded",
                "context_window_exceeded",
                "maximum context length",
                "prompt is too long",
            ],
        ),
        (
            Cause::Model,
            &[
                "modelnotfound",
                "model_not_found",
                "unsupported_model",
                "model not found",
                "unsupported reasoning effort",
                "unsupported effort",
                "does not support effort",
                "does not support reasoning effort",
            ],
        ),
        (
            Cause::Rate,
            &[
                "ratelimitexceeded",
                "rate_limit",
                "rate limit",
                "too many requests",
                "slow_down",
                "http 429",
                "status code 429",
            ],
        ),
        (
            Cause::Auth,
            &[
                "authentication_error",
                "authentication_failed",
                "invalid_api_key",
                "cloud_credential_error",
                "invalid api key",
                "not logged in",
                "unauthorized",
                "401 authentication",
                "status code 401",
                "http 401",
            ],
        ),
        (
            Cause::Permission,
            &[
                "permission_error",
                "oauth_org_not_allowed",
                "permission_denied",
                "permission denied",
                "access denied",
                "forbidden",
                "http 403",
                "status code 403",
            ],
        ),
        (
            Cause::Unavailable,
            &[
                "serveroverloaded",
                "overloaded_error",
                "server_is_overloaded",
                "server_error",
                "service unavailable",
                "internalservererror",
                "service_unavailable_error",
            ],
        ),
        (
            Cause::Network,
            &[
                "connection refused",
                "connection timed out",
                "could not resolve host",
                "dns error",
                "failed to connect to",
            ],
        ),
    ];
    patterns.iter().find(|(_, terms)| terms.iter().any(|s| lower.contains(s))).map(|(cause, _)| *cause)
}

fn error_payload(node: &Value, depth: usize) -> Option<Cause> {
    if depth > 4 {
        return None;
    }
    if let Some(text) = node.as_str() {
        return classify(text);
    }
    if let Some(items) = node.as_array() {
        return items.iter().take(12).filter_map(|v| error_payload(v, depth + 1)).min();
    }
    let fields = node.as_object()?;
    // Descend only into error fields. RPC data, provider headers and request bodies can hold private data.
    let named = [
        "code",
        "type",
        "error_code",
        "error",
        "errors",
        "details",
        "message",
        "additionalDetails",
        "codexErrorInfo",
        "httpConnectionFailed",
        "responseStreamConnectionFailed",
        "responseStreamDisconnected",
        "responseTooManyFailedAttempts",
    ];
    let detailed =
        named.iter().filter_map(|key| fields.get(*key)).filter_map(|v| error_payload(v, depth + 1)).min();
    let http = ["httpStatusCode", "status_code", "status"]
        .iter()
        .filter_map(|key| fields.get(*key))
        .filter_map(Value::as_u64)
        .find_map(status);
    detailed.into_iter().chain(http).min()
}

pub(super) fn from_event(event: &Value) -> Option<&'static str> {
    let errors = [event.pointer("/params/turn/error"), event.pointer("/params/error"), event.get("error")];
    let direct = errors.into_iter().flatten().filter_map(|v| error_payload(v, 0)).min();
    let terminal =
        if event["is_error"] == true || event["subtype"].as_str().is_some_and(|s| s.starts_with("error_")) {
            [event.get("errors"), event.get("result")]
                .into_iter()
                .flatten()
                .filter_map(|v| error_payload(v, 0))
                .min()
        } else {
            None
        };
    // Claude can flag an assistant API-error message before emitting a generic terminal result.
    let flagged = if event["type"] == "assistant" && event["error"].is_string() {
        event
            .pointer("/message/content")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .take(8)
            .filter(|v| v["type"] == "text")
            .filter_map(|v| v["text"].as_str())
            .filter_map(classify)
            .min()
    } else {
        None
    };
    // The CLI can exit after a rejected subscription window, before it writes a result frame.
    let rejected = (event["type"] == "rate_limit_event" && event["rate_limit_info"]["status"] == "rejected")
        .then_some(Cause::Quota);
    direct.into_iter().chain(terminal).chain(flagged).chain(rejected).min().map(Cause::guidance)
}

/// A reconnect cannot fix these explicit provider rejections. Generic 403/429 responses
/// and interrupted streams may recover and stay with the CLI's own retry policy.
pub(super) fn requires_account_action(guidance: &str) -> bool {
    [Cause::Region, Cause::Billing, Cause::Quota].into_iter().any(|cause| cause.guidance() == guidance)
}

/// A structured provider error already has its definitive, safe user-facing explanation.
pub(super) fn is_guidance(text: &str) -> bool {
    use Cause::*;
    [
        Region,
        Billing,
        Quota,
        Context,
        Model,
        Rate,
        Auth,
        Permission,
        Unavailable,
        Network,
        CliVersion,
        NodeRuntime,
    ]
    .into_iter()
    .any(|cause| cause.guidance() == text)
}

// Report only flags used by current or older paired clients. A CLI can include paths, arguments or prompt text
// in nearby stderr lines, and a meeting on another device must never receive those.
fn known_launch_option(value: &str) -> Option<&'static str> {
    super::agent::Provider::Claude
        .args()
        .iter()
        .chain(super::agent::Provider::Codex.args())
        .chain(&[
            "--effort",
            "--model",
            "--json",
            "--listen",
            "--disable",
            "--mcp-config",
            "--safe-mode",
            "--setting-sources",
            "--settings",
            "--strict-mcp-config",
            "--input-format",
            "--permission-mode",
            "--permission-prompt-tool",
        ])
        .copied()
        .find(|flag| flag.starts_with('-') && *flag == value)
}

pub(super) fn is_cli_rejection(guidance: &str) -> bool {
    let base = Cause::CliVersion.guidance();
    guidance == base
        || guidance
            .strip_prefix(base)
            .and_then(|s| s.strip_prefix(" Rejected option "))
            .and_then(|s| s.strip_suffix('.'))
            .and_then(known_launch_option)
            .is_some()
}

pub(super) fn diagnostic_message(text: &str) -> Option<String> {
    let guidance = from_diagnostic(text)?;
    if guidance == Cause::CliVersion.guidance()
        && let Some(flag) = text.lines().rev().take(80).find_map(|line| {
            let line = line.trim();
            let raw = line
                .strip_prefix("error: unknown option ")
                .or_else(|| line.strip_prefix("error: unexpected argument "))?;
            let flag = raw.split_ascii_whitespace().next()?.trim_matches(['\'', '"', '`']);
            known_launch_option(flag)
        })
    {
        return Some(format!("{guidance} Rejected option {flag}."));
    }
    Some(guidance.into())
}

pub(super) fn from_diagnostic(text: &str) -> Option<&'static str> {
    // Legacy CLIs may echo the prompt. Restrict classification to diagnostic lines.
    text.lines().rev().take(80).find_map(|line| {
        let value = line.trim();
        if value.starts_with('{') {
            return serde_json::from_str::<Value>(value).ok().and_then(|event| from_event(&event));
        }
        let lower = value.to_ascii_lowercase();
        // An npm launcher can be found even when Finder does not have Node.js on its PATH.
        if matches!(
            lower.as_str(),
            "env: node: no such file or directory"
                | "/usr/bin/env: 'node': no such file or directory"
                | "/usr/bin/env: ‘node’: no such file or directory"
        ) {
            return Some(Cause::NodeRuntime.guidance());
        }
        if lower.starts_with("not logged in") && lower.contains("/login") {
            return Some(Cause::Auth.guidance());
        }
        if lower.starts_with("error: unknown option ") || lower.starts_with("error: unexpected argument ") {
            return Some(Cause::CliVersion.guidance());
        }
        let diagnostic = lower.starts_with("error")
            || lower.starts_with("api error")
            || lower.starts_with("http ")
            || lower.starts_with("failed")
            || lower.contains(" error ")
            || lower.starts_with("unexpected status ")
            || lower.as_bytes().first().is_some_and(u8::is_ascii_digit) && lower.contains(" forbidden");
        if diagnostic { classify(value).map(Cause::guidance) } else { None }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reports_launch_rejections_separately_from_agent_availability() {
        use crate::support_reports::Agent;
        assert_eq!(diagnostic_code(Cause::CliVersion.guidance()), Agent::LaunchOptionRejected);
        assert_eq!(diagnostic_code(Cause::Unavailable.guidance()), Agent::Unavailable);
        assert_eq!(diagnostic_code(Cause::NodeRuntime.guidance()), Agent::Unavailable);
        assert_eq!(diagnostic_code("error: unknown option '/private/project'"), Agent::RequestFailed);
    }

    #[test]
    fn region_guidance_requires_an_explicit_location_failure() {
        let region = json!({"error":{"type":"permission_error","message":"Request forbidden","details":{"error_code":"region_not_supported"}}});
        let denied = json!({"method":"turn/completed","params":{"turn":{"error":{"message":"Forbidden","codexErrorInfo":{"httpConnectionFailed":{"httpStatusCode":403}}}}}});
        assert_eq!(from_event(&region), Some(Cause::Region.guidance()));
        assert_eq!(from_event(&denied), Some(Cause::Permission.guidance()));
    }

    #[test]
    fn classifies_cli_launch_diagnostics_without_forwarding_unknown_arguments_or_paths() {
        let options = "error: unknown option '--private-value'";
        assert_eq!(from_diagnostic(options), Some(Cause::CliVersion.guidance()));
        assert_eq!(diagnostic_message(options).as_deref(), Some(Cause::CliVersion.guidance()));
        let precise =
            diagnostic_message("error: unknown option '--safe-mode'\n(did you mean --private-text?)")
                .unwrap();
        assert!(precise.ends_with("Rejected option --safe-mode."));
        assert!(
            diagnostic_message("error: unknown option '--mcp-config'")
                .unwrap()
                .ends_with("Rejected option --mcp-config.")
        );
        assert!(is_cli_rejection(&precise));
        assert!(!precise.contains("private"));
        assert!(!is_cli_rejection(&format!(
            "{} Rejected option --private-text.",
            Cause::CliVersion.guidance()
        )));
        assert_eq!(
            from_diagnostic("env: node: No such file or directory"),
            Some(Cause::NodeRuntime.guidance())
        );
        assert_eq!(from_diagnostic("input: env: node: No such file or directory"), None);
    }

    #[test]
    fn distinguishes_rate_limits_and_billing_on_the_same_http_status() {
        for (error, expected) in [
            (
                json!({"type":"rate_limit_error","details":{"error_code":"enforced_spend_limit_reached"}}),
                Cause::Billing,
            ),
            (
                json!({"type":"insufficient_quota","code":"credit_balance_exhausted","status":429}),
                Cause::Billing,
            ),
            (json!({"codexErrorInfo":"usageLimitExceeded","message":"429 Too Many Requests"}), Cause::Quota),
            (json!({"codexErrorInfo":"rateLimitExceeded"}), Cause::Rate),
            (json!({"type":"authentication_error"}), Cause::Auth),
            (json!({"codexErrorInfo":"contextWindowExceeded"}), Cause::Context),
            (json!({"codexErrorInfo":"modelNotFound"}), Cause::Model),
        ] {
            assert_eq!(from_event(&json!({"params":{"turn":{"error":error}}})), Some(expected.guidance()));
        }
    }

    #[test]
    fn classifies_only_failure_text_and_does_not_echo_diagnostics() {
        let terminal = json!({"type":"result","is_error":true,"errors":["API Error: 403 Country, region, or territory not supported [private diagnostic value]"]});
        assert_eq!(from_event(&terminal), Some(Cause::Region.guidance()));
        let flagged = json!({"type":"assistant","error":"invalid_request","message":{"content":[{"type":"text","text":"API Error: 403 This API is not available in your region."}]}});
        assert_eq!(from_event(&flagged), Some(Cause::Region.guidance()));
        let answer = json!({"type":"result","is_error":false,"result":"The page says usage limit exceeded."});
        assert_eq!(from_event(&answer), None);
        assert_eq!(from_diagnostic("Prompt: discuss rate limits\nRuntime stopped"), None);
        assert_eq!(
            from_diagnostic("unrelated\nERROR: unexpected status 403 Forbidden"),
            Some(Cause::Permission.guidance())
        );
    }
}
