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
      for env in values(local.env) : !contains(keys(env), "COPILOT_SESSION_AUDIT_TOKEN")
    ])
    error_message = "Operators must be able to provision the secret before any service reads it."
  }
}

run "enable_only_for_api" {
  command = plan
  variables {
    enable_session_audit = true
  }
  assert {
    condition = local.env.api.COPILOT_SESSION_AUDIT_TOKEN == local.secret["session-audit-token"] && alltrue([
      for name, env in local.env : !contains(keys(env), "COPILOT_SESSION_AUDIT_TOKEN") if name != "api"
    ])
    error_message = "Only the CoRuby API may receive the dedicated staff audit credential."
  }
}
