mock_provider "google" {}
mock_provider "archive" {}

variables {
  allowed_cidrs   = ["192.0.2.1/32"]
  billing_account = "000000-000000-000000"
  budget_emails   = ["billing@example.invalid"]
}

run "gateway_billing_disabled" {
  command = plan
  variables {
    hubruby_billing_origin = ""
  }
  assert {
    condition = alltrue([
      !contains(keys(local.secrets), "coruby-usage-token"),
      !contains(keys(local.secrets), "hubruby-billing-read"),
      !contains(keys(local.env.gateway), "HUBRUBY_BILLING_ORIGIN"),
      !contains(keys(local.env.api), "HUBRUBY_BILLING_ORIGIN"),
      length(google_secret_manager_secret_iam_member.hubruby_billing) == 0,
    ])
    error_message = "Unconfigured installations must retain their existing interview policy."
  }
}

run "gateway_billing_credential" {
  command = plan
  variables {
    hubruby_billing_origin          = "https://hub.example.invalid"
    hubruby_billing_service_account = "billing-api@example-test.iam.gserviceaccount.com"
  }
  assert {
    condition = toset(keys(google_secret_manager_secret_iam_member.hubruby_billing)) == toset([
      "coruby-usage-token", "hubruby-billing-read"
      ]) && alltrue([
      for binding in google_secret_manager_secret_iam_member.hubruby_billing :
      binding.member == "serviceAccount:${var.hubruby_billing_service_account}" && binding.role == "roles/secretmanager.secretAccessor"
    ])
    error_message = "Only the two product credentials are shared with HubRuby's API."
  }
  assert {
    condition = local.env.gateway.HUBRUBY_BILLING_ORIGIN == var.hubruby_billing_origin && (
      local.env.gateway.XRUBY_CORUBY_USAGE_TOKEN == local.secret["coruby-usage-token"]
      ) && alltrue([
        for name, env in local.env : !contains(keys(env), "XRUBY_CORUBY_USAGE_TOKEN") if name != "gateway"
    ])
    error_message = "Only the live gateway may receive the CoRuby usage credential."
  }
  assert {
    condition = local.env.api.HUBRUBY_BILLING_ORIGIN == var.hubruby_billing_origin && (
      local.env.api.XRUBY_BILLING_READ_TOKEN == local.secret["hubruby-billing-read"]
      ) && alltrue([
        for name, env in local.env : !contains(keys(env), "XRUBY_BILLING_READ_TOKEN") if name != "api"
    ])
    error_message = "Only the CoRuby API may receive the wallet read credential."
  }
}
