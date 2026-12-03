mock_provider "google" {}
mock_provider "archive" {}

variables {
  name            = "personal-ai-test"
  billing_account = "000000-000000-000000"
  budget_emails   = []
  allowed_cidrs   = ["127.0.0.1/32"]
}

run "registered_claude_connector" {
  command = plan

  assert {
    condition = (
      local.env.api.COPILOT_PERSONAL_AI_OAUTH_ISSUER == "https://coruby.xruby.tech" &&
      jsondecode(local.env.api.COPILOT_PERSONAL_AI_OAUTH_CLIENTS).claude == ["https://claude.ai/api/mcp/auth_callback"] &&
      alltrue([for name, workload in local.env : !contains(keys(workload), "COPILOT_PERSONAL_AI_OAUTH_CLIENTS") if name != "api"])
    )
    error_message = "The API must advertise the production Claude registration."
  }
}

run "oauth_disabled" {
  command = plan

  variables {
    personal_ai_oauth = null
  }

  assert {
    condition = (
      !contains(keys(local.env.api), "COPILOT_PERSONAL_AI_OAUTH_CLIENTS") &&
      !contains(keys(local.env.api), "COPILOT_PERSONAL_AI_OAUTH_ISSUER")
    )
    error_message = "An unconfigured stage must omit personal AI OAuth settings."
  }
}
