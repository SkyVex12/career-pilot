mock_provider "google" {}
mock_provider "archive" {}

variables {
  allowed_cidrs   = ["192.0.2.1/32"]
  billing_account = "000000-000000-000000"
  budget_emails   = ["billing@example.invalid"]
}

run "gateway_billing_disabled" {
  command = plan
  assert {
    condition     = !contains(keys(local.secrets), "coruby-usage-token") && !contains(keys(local.env.gateway), "HUBRUBY_BILLING_ORIGIN")
    error_message = "Unconfigured installations must retain their existing interview policy."
  }
}

run "gateway_billing_credential" {
  command = plan
  variables {
    hubruby_billing_origin = "https://hub.example.invalid"
  }
  assert {
    condition = local.env.gateway.HUBRUBY_BILLING_ORIGIN == var.hubruby_billing_origin && (
      local.env.gateway.XRUBY_CORUBY_USAGE_TOKEN == local.secret["coruby-usage-token"]
      ) && alltrue([
        for name, env in local.env : !contains(keys(env), "XRUBY_CORUBY_USAGE_TOKEN") if name != "gateway"
    ])
    error_message = "Only the live gateway may receive the CoRuby usage credential."
  }
}
