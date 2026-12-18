variable "name" {
  type        = string
  description = "Prefix for every resource name"
}

variable "project_id" {
  type = string
}

variable "project_number" {
  type        = string
  description = "For the budget's project filter (gcloud projects describe <id> --format='value(projectNumber)')"
}

variable "billing_account" {
  type        = string
  description = "The billing account the budget watches, e.g. 000000-AAAAAA-000000 (in allowlist.auto.tfvars)"
}

variable "region" {
  type = string
}

variable "zone" {
  type = string
}

variable "copilot_env" {
  type        = string
  description = "COPILOT_ENV for the services: staging or prod (dev and test refuse to run on Compute Engine)"
  validation {
    condition     = contains(["staging", "prod"], var.copilot_env)
    error_message = "Cloud deployments use staging or prod."
  }
}

variable "min_desktop_version" {
  type        = string
  default     = "0.1.0"
  description = "The oldest desktop app the gateway and the API serve (COPILOT_MIN_CLIENT_VERSION); older apps are told to update at once. Raise it only once the newer version is published (README.md, \"Releasing the desktop app\")."
  validation {
    condition     = can(regex("^[0-9]+[.][0-9]+[.][0-9]+$", var.min_desktop_version))
    error_message = "min_desktop_version is a version such as 0.2.0."
  }
}

# --- The VM --------------------------------------------------------------------------------------

variable "machine_type" {
  type = string
}

variable "boot_image" {
  type = string
}

variable "boot_disk_gb" {
  type = number
}

variable "data_disk_gb" {
  type = number
}

variable "allowed_cidrs" {
  type        = list(string)
  default     = []
  description = "Addresses allowed to reach port 80, at creation (later: stage.py allow). Kept out of git, in allowlist.auto.tfvars"
  validation {
    condition     = alltrue([for c in var.allowed_cidrs : can(cidrhost(c, 0)) && c != "0.0.0.0/0"])
    error_message = "Each entry must be a CIDR such as 203.0.113.7/32. To open port 80 to everyone, set open_to_internet = true instead."
  }
}

variable "open_to_internet" {
  type        = bool
  default     = false
  description = "Port 80 open to every address (0.0.0.0/0) instead of allowed_cidrs. Stage 0 has no TLS, so tokens and call text then cross any network in the clear; only the Google sign-in allow-list keeps strangers out"
}

# --- Images --------------------------------------------------------------------------------------

variable "postgres_image" {
  type = string
}

variable "valkey_image" {
  type = string
}

variable "elasticmq_image" {
  type = string
}

# --- Sign-in (Google, allow-listed) --------------------------------------------------------------

variable "personal_ai_oauth" {
  type = object({
    issuer  = string
    clients = map(list(string))
  })
  default     = null
  description = "Public API origin and registered redirect URIs for personal AI MCP clients."
  validation {
    condition = var.personal_ai_oauth == null ? true : (
      can(regex("^https://[A-Za-z0-9][A-Za-z0-9.-]*(:[0-9]+)?$", var.personal_ai_oauth.issuer)) &&
      length(var.personal_ai_oauth.clients) > 0 &&
      alltrue([for name, redirects in var.personal_ai_oauth.clients : trimspace(name) != "" && length(redirects) > 0])
    )
    error_message = "Specify the HTTPS API origin and at least one redirect URI per registered client."
  }
}

variable "calendar_callback_origin" {
  type        = string
  default     = ""
  description = "Public HTTPS origin serving the calendar OAuth callbacks."
  validation {
    condition     = var.calendar_callback_origin == "" || can(regex("^https://[A-Za-z0-9][A-Za-z0-9.-]*(:[0-9]+)?$", var.calendar_callback_origin))
    error_message = "Use the public HTTPS origin without a path or trailing slash."
  }
  validation {
    condition     = var.calendar_callback_origin != "" || (var.google_calendar_client_id == "" && var.outlook_calendar_client_id == "")
    error_message = "Set calendar_callback_origin before enabling a calendar provider."
  }
}

variable "google_calendar_client_id" {
  type        = string
  default     = ""
  description = "Google web OAuth client ID for Calendar. Set after seeding calendar-google-client-secret and configuring the HTTPS callback at calendar_callback_origin."
  validation {
    condition     = var.google_calendar_client_id == "" || can(regex("^[a-zA-Z0-9._-]+$", var.google_calendar_client_id))
    error_message = "Provide a Google web client ID or leave it empty to disable Google Calendar."
  }
}

variable "outlook_calendar_client_id" {
  type        = string
  default     = ""
  description = "Microsoft Entra web application client ID for Outlook Calendar. Set after seeding calendar-outlook-client-secret and configuring the HTTPS callback at calendar_callback_origin."
  validation {
    condition     = var.outlook_calendar_client_id == "" || can(regex("^[a-zA-Z0-9-]+$", var.outlook_calendar_client_id))
    error_message = "Provide a Microsoft application client ID or leave it empty to disable Outlook Calendar."
  }
}

variable "outlook_calendar_tenant" {
  type        = string
  default     = "common"
  description = "Tenant ID or tenant audience used for Outlook calendar consent."
  validation {
    condition     = can(regex("^[a-zA-Z0-9.-]{1,128}$", var.outlook_calendar_tenant))
    error_message = "Provide an Outlook tenant ID, domain or supported tenant audience."
  }
}

variable "google_oauth_client_id" {
  type        = string
  description = "The Desktop app OAuth client made in the Console (README.md, Deploying Stage 0)"
}

variable "allowed_emails" {
  type        = list(string)
  description = "Google accounts that may sign in; empty lets any Google account with a verified email in. Kept out of git, in allowlist.auto.tfvars. The same list covers email sign-in."
  default     = []
  validation {
    condition     = alltrue([for e in var.allowed_emails : can(regex("^[^@\\s]+@[^@\\s]+$", e))])
    error_message = "Each entry must be an email."
  }
}

variable "email_from" {
  type        = string
  default     = ""
  description = "Sender for sign-in codes, e.g. Copilot <sign-in@example.com>, on a domain verified at Resend. Empty leaves email sign-in off and creates no secrets (ARCHITECTURE.md, \"Email sign-in\")."
  validation {
    condition     = !can(regex("[\\r\\n]", var.email_from)) && (var.email_from == "" || can(regex("@", var.email_from)))
    error_message = "email_from is empty, or an address (a display name and <address> is fine). No line breaks."
  }
}

# --- Models (OpenAI only in Stage 0) -------------------------------------------------------------

variable "openai_models" {
  type        = map(string)
  description = "Model per job: detector, fast, deep, extract, job, pack, postcall, embed"
}

variable "openai_reasoning" {
  type        = map(string)
  description = "Reasoning effort per job (empty: the model's default)"
}

variable "openai_first_token_timeout_ms" {
  type = number
}

variable "openai_deep_first_token_timeout_ms" {
  type = number
}

variable "model_prices" {
  type        = map(object({ input = number, cached = number, output = number }))
  description = "Per million tokens, for answers.cost_usd"
}

# --- Operations ----------------------------------------------------------------------------------

variable "scheduler_minutes" {
  type        = number
  description = "copilot-scheduler --once runs every this many minutes (a systemd timer on the VM)"
}

variable "backup_time_utc" {
  type = string
}

variable "idle_minutes" {
  type        = number
  description = "Stop the VM after this many minutes with no session, request or job (the desktop app starts it again through the wake function); 0: never"
}

variable "backup_days" {
  type        = number
  description = "How long the backups bucket keeps each nightly dump"
}

variable "image_keep_count" {
  type        = number
  description = "Images kept per repository (older ones are deleted; rollbacks go back that far)"
}

variable "budget_monthly_usd" {
  type = number
}

variable "budget_emails" {
  type = list(string)
}

variable "github_repo" {
  type = string
}

variable "require_career_os" {
  description = "An account works only once it has linked a Career-OS account (the API and the gateway refuse it before)"
  type        = bool
  default     = false
}

variable "career_os_url" {
  description = "Career-OS's API base URL (https://...), for linking accounts and pulling applications; empty turns the link off"
  type        = string
  default     = ""
  validation {
    condition     = var.career_os_url == "" || startswith(var.career_os_url, "https://")
    error_message = "career_os_url must be an https:// URL (it carries the link token)."
  }
}

variable "career_os_site_url" {
  description = "Career-OS's own site (https://...), where a person signs in and approves Career Pilot. Empty leaves Career-OS sign-in off. Needs career_os_url. Creates the token keypair secrets if email sign-in has not already (about $0.06 each per month once they hold a version). Does not turn email sending on."
  type        = string
  default     = ""
  validation {
    condition     = var.career_os_site_url == "" || startswith(var.career_os_site_url, "https://")
    error_message = "career_os_site_url must be an https:// URL."
  }
}

variable "enable_session_audit_vercel_oidc" {
  type        = bool
  default     = false
  description = "Trust the pinned production XRuby Admin workload for retained session review."
}

variable "enable_session_audit" {
  type        = bool
  default     = false
  description = "Pass the staff review credential to the API. Enable after populating the session-audit-token secret."
}

variable "enable_usage_admin" {
  type        = bool
  default     = false
  description = "Enable minute assignments from an external admin service. Populate the usage-admin-token secret before restarting the API."
}

variable "hubruby_billing_origin" {
  type        = string
  default     = ""
  description = "HubRuby HTTPS API origin for paid interviews and the wallet display. Populate the coruby-usage-token and hubruby-billing-read secrets before deployment."
  validation {
    condition     = var.hubruby_billing_origin == "" || can(regex("^https://[A-Za-z0-9.-]+(:[0-9]+)?/?$", var.hubruby_billing_origin))
    error_message = "Use an HTTPS HubRuby origin without a path or credentials."
  }
}

variable "xruby_support_origin" {
  type        = string
  default     = ""
  description = "HubRuby HTTPS origin for Ask XRuby. Configure the coruby-support-reply secret on the API and the matching reply-only credential on HubRuby."
  validation {
    condition     = var.xruby_support_origin == "" || can(regex("^https://[A-Za-z0-9.-]+(:[0-9]+)?/?$", var.xruby_support_origin))
    error_message = "Use an HTTPS HubRuby origin without a path or credentials."
  }
}

variable "hubruby_support_chat_origin" {
  type        = string
  default     = ""
  description = "HubRuby HTTPS API origin for desktop support conversations. Set the coruby-hubruby-support-chat secret to HubRuby's XRUBY_CORUBY_SUPPORT_CHAT_TOKEN."
  validation {
    condition     = var.hubruby_support_chat_origin == "" || can(regex("^https://[A-Za-z0-9.-]+(:[0-9]+)?/?$", var.hubruby_support_chat_origin))
    error_message = "Use an HTTPS HubRuby API origin without a path or credentials."
  }
}

variable "hubruby_billing_service_account" {
  type        = string
  default     = ""
  description = "HubRuby API service identity which validates CoRuby wallet and usage requests."
  validation {
    condition     = var.hubruby_billing_service_account == "" || can(regex("^[a-z0-9-]+@[a-z0-9-]+[.]iam[.]gserviceaccount[.]com$", var.hubruby_billing_service_account))
    error_message = "Use a single IAM service account email."
  }
}

variable "hubruby_support_chat_service_account" {
  type        = string
  default     = ""
  description = "Optional HubRuby runtime service account that reads the direct desktop chat credential."
  validation {
    condition     = var.hubruby_support_chat_service_account == "" || can(regex("^[a-z0-9-]+@[a-z0-9-]+[.]iam[.]gserviceaccount[.]com$", var.hubruby_support_chat_service_account))
    error_message = "Use a single IAM service account email."
  }
}

variable "xruby_support_chat_origin" {
  type        = string
  default     = ""
  description = "Legacy website HTTPS origin for desktop support conversations when hubruby_support_chat_origin is unset."
  validation {
    condition     = var.xruby_support_chat_origin == "" || can(regex("^https://[A-Za-z0-9.-]+(:[0-9]+)?/?$", var.xruby_support_chat_origin))
    error_message = "Use an HTTPS website origin without a path or credentials."
  }
}

variable "hubruby_account_registry_url" {
  type        = string
  default     = ""
  description = "HTTPS origin of the HubRuby API that receives account changes. Empty leaves delivery off and creates no registry secret."
  validation {
    condition = var.hubruby_account_registry_url == "" || (
      can(regex("^https://[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?(:[0-9]{1,5})?/?$", var.hubruby_account_registry_url)) &&
      try(tonumber(regex(":([0-9]+)/?$", var.hubruby_account_registry_url)[0]) >= 1 && tonumber(regex(":([0-9]+)/?$", var.hubruby_account_registry_url)[0]) <= 65535, true)
    )
    error_message = "Use an HTTPS API origin with an optional valid port and no credentials, path, query or fragment."
  }
}

variable "hubruby_account_registry_paused" {
  type        = bool
  default     = false
  description = "Pause native account delivery while retaining the configured registry secret and durable pending changes."
}

variable "livekit_url" {
  type        = string
  default     = ""
  description = "The LiveKit Cloud project for guest seats' voice, wss://<project>.livekit.cloud. Empty leaves voice off and creates no secret. Setting it creates the livekit-api-secret secret, to fill with `stage.py secrets set livekit-api-secret` before the next API restart."
  validation {
    condition     = var.livekit_url == "" || can(regex("^wss://[a-z0-9.-]+$", var.livekit_url))
    error_message = "livekit_url is empty, or wss://<host>."
  }
}

variable "enable_screen_return" {
  type        = bool
  default     = false
  description = "Enable private helper screen sharing when LiveKit is configured. Apply changes and restart the API with stage.py restart api."
}

variable "livekit_api_key" {
  type        = string
  default     = ""
  description = "The LiveKit project's API key (an id, not a secret: the secret is in Secret Manager)."
  validation {
    condition     = can(regex("^[A-Za-z0-9]*$", var.livekit_api_key))
    error_message = "livekit_api_key is letters and digits."
  }
}
