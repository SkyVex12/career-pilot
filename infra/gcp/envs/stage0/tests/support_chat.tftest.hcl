mock_provider "google" {}
mock_provider "archive" {}

variables {
  allowed_cidrs   = ["192.0.2.1/32"]
  billing_account = "000000-000000-000000"
  budget_emails   = ["billing@example.invalid"]

  xruby_support_chat_origin            = "https://website.example.invalid"
  hubruby_support_chat_service_account = "test-runtime@test-project.iam.gserviceaccount.com"
}

run "existing_website_integration" {
  command = plan
  variables {
    hubruby_support_chat_origin = ""
  }
  assert {
    condition = (
      local.env.api.COPILOT_XRUBY_CORUBY_SUPPORT_CHAT_TOKEN == local.secret["coruby-support-chat"] &&
      !contains(keys(local.secrets), "coruby-hubruby-support-chat") &&
      length(google_secret_manager_secret_iam_member.hubruby_support_chat) == 0
    )
    error_message = "Legacy installations use the existing website credential."
  }
}

run "direct_desktop_integration" {
  command = plan
  variables {
    hubruby_support_chat_origin = "https://hubruby.example.invalid"
  }
  assert {
    condition = (
      local.env.api.COPILOT_HUBRUBY_SUPPORT_CHAT_ORIGIN == var.hubruby_support_chat_origin &&
      local.env.api.COPILOT_HUBRUBY_SUPPORT_CHAT_TOKEN == local.secret["coruby-hubruby-support-chat"] &&
      !contains(keys(local.env.api), "COPILOT_XRUBY_CORUBY_SUPPORT_CHAT_TOKEN") &&
      !contains(keys(local.env.api), "COPILOT_XRUBY_SUPPORT_CHAT_ORIGIN") &&
      contains(keys(local.secrets), "coruby-support-chat") &&
      alltrue([for k, env in local.env : !contains(keys(env), "COPILOT_HUBRUBY_SUPPORT_CHAT_TOKEN") if k != "api"])
    )
    error_message = "Only the CoRuby API receives the direct chat credential. The legacy secret is retained for rollback."
  }
  assert {
    condition = (
      google_secret_manager_secret_iam_member.hubruby_support_chat[0].member == "serviceAccount:${var.hubruby_support_chat_service_account}" &&
      google_secret_manager_secret_iam_member.hubruby_support_chat[0].role == "roles/secretmanager.secretAccessor"
    )
    error_message = "The selected HubRuby runtime must be able to read its desktop chat credential."
  }
}
