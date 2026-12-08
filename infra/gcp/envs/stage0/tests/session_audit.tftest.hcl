mock_provider "google" {}
mock_provider "archive" {}

variables {
  allowed_cidrs   = ["192.0.2.1/32"]
  billing_account = "000000-000000-000000"
  budget_emails   = ["billing@example.invalid"]
}

run "provision_secret_before_activation" {
  command = plan
  variables {
    enable_session_audit = false
  }
  assert {
    condition = contains(keys(local.secrets), "session-audit-token") && alltrue([
      for env in values(local.env) : !contains(keys(env), "COPILOT_SESSION_AUDIT_TOKEN") && !contains(keys(env), "COPILOT_SESSION_AUDIT_VERCEL_OIDC_ENABLED")
    ])
    error_message = "Operators must be able to provision the secret before any service reads it."
  }
}

run "enable_only_for_api" {
  command = plan
  variables {
    enable_session_audit             = true
    enable_session_audit_vercel_oidc = true
  }
  assert {
    condition = local.env.api.COPILOT_SESSION_AUDIT_TOKEN == local.secret["session-audit-token"] && local.env.api.COPILOT_SESSION_AUDIT_VERCEL_OIDC_ENABLED == "true" && alltrue([
      for name, env in local.env : !contains(keys(env), "COPILOT_SESSION_AUDIT_TOKEN") && !contains(keys(env), "COPILOT_SESSION_AUDIT_VERCEL_OIDC_ENABLED") if name != "api"
    ])
    error_message = "Only the CoRuby API may receive the dedicated staff audit credential."
  }
}


run "static_audit_does_not_imply_oidc" {
  command = plan
  variables {
    enable_session_audit             = true
    enable_session_audit_vercel_oidc = false
  }
  assert {
    condition     = local.env.api.COPILOT_SESSION_AUDIT_VERCEL_OIDC_ENABLED == "false"
    error_message = "Workload trust requires a separate deployment opt-in."
  }
}
