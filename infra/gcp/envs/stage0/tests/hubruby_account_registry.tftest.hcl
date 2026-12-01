mock_provider "google" {}
mock_provider "archive" {}

variables {
  allowed_cidrs   = ["192.0.2.1/32"]
  billing_account = "000000-000000-000000"
  budget_emails   = ["billing@example.invalid"]
}

run "off_by_default" {
  command = plan
  assert {
    condition = !contains(keys(local.secrets), "hubruby-account-registry-token") && alltrue([
      for env in values(local.env) : !contains(keys(env), "HUBRUBY_ACCOUNT_REGISTRY_TOKEN")
    ])
    error_message = "An unconfigured stage must have no registry secret or binding."
  }
}

run "bind_only_to_worker" {
  command = plan
  variables {
    hubruby_account_registry_url = "https://hub.example.invalid"
  }
  assert {
    condition = local.env.worker.HUBRUBY_ACCOUNT_REGISTRY_URL == var.hubruby_account_registry_url && (
      local.env.worker.HUBRUBY_ACCOUNT_REGISTRY_TOKEN == local.secret["hubruby-account-registry-token"]
      ) && alltrue([
        for name, env in local.env : !contains(keys(env), "HUBRUBY_ACCOUNT_REGISTRY_TOKEN") if name != "worker"
    ])
    error_message = "Only the worker should receive the registry secret reference."
  }
}

run "pause_retains_secret" {
  command = plan
  variables {
    hubruby_account_registry_url    = "https://hub.example.invalid"
    hubruby_account_registry_paused = true
  }
  assert {
    condition = try(local.env.worker.HUBRUBY_ACCOUNT_REGISTRY_PAUSED, "") == "true" && contains(keys(local.secrets), "hubruby-account-registry-token") && (
      !contains(keys(local.env.worker), "HUBRUBY_ACCOUNT_REGISTRY_TOKEN") && !contains(keys(local.env.worker), "HUBRUBY_ACCOUNT_REGISTRY_URL")
    )
    error_message = "Pausing should retain the secret and omit both worker settings."
  }
}
