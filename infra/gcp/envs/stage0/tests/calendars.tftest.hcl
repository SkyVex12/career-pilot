mock_provider "google" {}
mock_provider "archive" {}

variables {
  allowed_cidrs              = ["192.0.2.1/32"]
  name                       = "calendar-test"
  billing_account            = "000000-000000-000000"
  budget_emails              = []
  google_calendar_client_id  = ""
  outlook_calendar_client_id = ""
  outlook_calendar_tenant    = "common"
  calendar_callback_origin   = "https://calendar.example.org"
  static_ip_name             = "calendar-test-ip"
}

run "providers_disabled" {
  command = plan

  assert {
    condition = alltrue(flatten([
      for workload in values(local.env) : [
        for key in keys(workload) : !startswith(key, "COPILOT_CALENDAR_")
      ]
    ]))
    error_message = "Calendar OAuth variables must be absent until a provider is enabled."
  }

  assert {
    condition = alltrue([
      for provider in ["google", "outlook"] :
      google_secret_manager_secret.app["calendar-${provider}-client-secret"].secret_id == "calendar-test-calendar-${provider}-client-secret"
    ])
    error_message = "An operator must be able to seed either provider secret before enabling it."
  }
}

run "google_only" {
  command = plan

  variables {
    google_calendar_client_id = "google-web-client"
  }

  assert {
    condition = tomap({
      for key, value in local.env.api : key => value if startswith(key, "COPILOT_CALENDAR_")
      }) == tomap({
      COPILOT_CALENDAR_GOOGLE_CLIENT_ID     = "google-web-client"
      COPILOT_CALENDAR_GOOGLE_CLIENT_SECRET = "{{secret:calendar-test-calendar-google-client-secret}}"
      COPILOT_CALENDAR_GOOGLE_REDIRECT_URI  = "https://calendar.example.org/v1/calendars/google/callback"
    })
    error_message = "Enabling Google must configure only Google's API credentials and public callback."
  }
}

run "outlook_only" {
  command = plan

  variables {
    outlook_calendar_client_id = "outlook-web-client"
    outlook_calendar_tenant    = "organizations"
  }

  assert {
    condition = tomap({
      for key, value in local.env.api : key => value if startswith(key, "COPILOT_CALENDAR_")
      }) == tomap({
      COPILOT_CALENDAR_OUTLOOK_CLIENT_ID     = "outlook-web-client"
      COPILOT_CALENDAR_OUTLOOK_CLIENT_SECRET = "{{secret:calendar-test-calendar-outlook-client-secret}}"
      COPILOT_CALENDAR_OUTLOOK_REDIRECT_URI  = "https://calendar.example.org/v1/calendars/outlook/callback"
      COPILOT_CALENDAR_OUTLOOK_TENANT        = "organizations"
    })
    error_message = "Enabling Outlook must configure only Microsoft's API credentials, tenant and public callback."
  }
}

run "both_providers" {
  command = plan

  variables {
    google_calendar_client_id  = "google-web-client"
    outlook_calendar_client_id = "outlook-web-client"
  }

  assert {
    condition = (
      local.env.api.COPILOT_CALENDAR_GOOGLE_CLIENT_ID == var.google_calendar_client_id &&
      local.env.api.COPILOT_CALENDAR_OUTLOOK_CLIENT_ID == var.outlook_calendar_client_id &&
      local.env.api.COPILOT_CALENDAR_OUTLOOK_TENANT == "common" &&
      alltrue(flatten([
        for name, workload in local.env : [
          for key in keys(workload) : !startswith(key, "COPILOT_CALENDAR_")
        ] if name != "api"
      ]))
    )
    error_message = "Both providers must coexist in the API environment without exposing credentials to other workloads."
  }
}
