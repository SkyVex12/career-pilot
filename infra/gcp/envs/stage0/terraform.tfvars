# infra/gcp/envs/stage0/terraform.tfvars
#
# Stage 0 on GCP (ARCHITECTURE.md, "Stage 0 on GCP"): one VM runs every container, Postgres,
# Valkey and ElasticMQ on its data disk, no load balancer, no TLS, port 80 behind an IP
# allow-list. The allow-lists, the billing account and the budget emails are not in git: put
# them in allowlist.auto.tfvars (gitignored) as
#   allowed_cidrs   = ["203.0.113.7/32"]
#   allowed_emails  = ["you@gmail.com"]
#   billing_account = "000000-AAAAAA-000000"
#   budget_emails   = ["you@gmail.com"]

name           = "copilot-stage0"
project_id     = "career-pilot-512115"
project_number = "869820620165"
region         = "us-central1" # Iowa: central to the team (US Central time), OpenAI and Deepgram
zone           = "us-central1-a"
copilot_env    = "staging"

# The review credential is provisioned before the API metadata is applied.
enable_session_audit             = true
enable_session_audit_vercel_oidc = true

# 2 shared vCPUs (one full vCPU sustained), 4 GiB. The e2-small (half that) ran above its CPU
# share in every live session (130 to 163% in October 2026). Keep the e2-medium warm
# between sessions so a new project question can be routed immediately.
machine_type = "e2-medium"
boot_image   = "projects/cos-cloud/global/images/family/cos-stable"
boot_disk_gb = 10
data_disk_gb = 10

postgres_image  = "pgvector/pgvector:0.8.7-pg16" # as in docker-compose.yml
valkey_image    = "valkey/valkey:8.1-alpine"
elasticmq_image = "softwaremill/elasticmq-native:1.7.1"

# The Desktop app OAuth client from the Console (README.md, "Deploying Stage 0"); its secret
# goes into Secret Manager, not here.
google_oauth_client_id = "869820620165-h5j6m5ietjjb2d3ipfvfj7kft4mkei14.apps.googleusercontent.com"

# Calendar consent returns to the hosted HTTPS API. Secrets live in Secret Manager.
calendar_callback_origin   = "https://coruby.xruby.tech"
google_calendar_client_id  = "869820620165-87orrt9ksmh1a4edbd3bjb24qf2ritgg.apps.googleusercontent.com"
outlook_calendar_client_id = "e6fec0b6-96e0-464f-8a86-7107468ad73c"

# Email sign-in stays off while this is unset. Set a sender on a domain verified at Resend
# (ARCHITECTURE.md, "Email sign-in"), apply, then fill the new secrets before the next deploy.
# email_from = "Copilot <sign-in@example.com>"

# The gateway and worker use Terra Fast with reasoning off for deep and background calls.
openai_models = {
  detector = "gpt-6-luna"
  fast     = "gpt-6-luna"
  deep     = "gpt-6.1-terra"
  extract  = "gpt-6.1-terra"
  job      = "gpt-6.1-terra"
  pack     = "gpt-6.1-terra"
  postcall = "gpt-6.1-terra"
  embed    = "text-embedding-3-large"
}
openai_reasoning = {
  detector = "none"
  fast     = "none"
  deep     = "none"
  extract  = "none"
  job      = "none"
  pack     = "none"
  postcall = "none"
}
openai_first_token_timeout_ms      = 3000
openai_deep_first_token_timeout_ms = 6000
model_prices = {
  "gpt-6-luna"  = { input = 0.1, cached = 0.01, output = 0.5 }
  "gpt-6.1-sol" = { input = 2, cached = 0.1, output = 10 }
  "gpt-6-astra" = { input = 10, cached = 1, output = 50 }
}

scheduler_minutes  = 5
backup_time_utc    = "08:30:00" # 3:30 in the morning, US Central (or at the next start)
idle_minutes       = 0          # disable idle shutdown, keep scheduled backups
backup_days        = 7
image_keep_count   = 30 # about 10 deploys: each multi-arch tag is three versions
budget_monthly_usd = 25
github_repo        = "SkyVex12/career-pilot"

# The HubRuby backend (Cloud Run, project-045de1e9-8f62-42ef-b6d, us-east1), for linking
# accounts and pulling applications (ARCHITECTURE.md, "Career-OS link"). Its web app is
# https://hub.xruby.tech, where users make the link code.
career_os_url      = "https://career-os-backend-27mjonenmq-ue.a.run.app"
career_os_site_url = "https://hub.xruby.tech"

# The same HubRuby API owns team and personal Ruby usage. The pricing release
# controls activation. No payment credentials belong in Terraform variables.
hubruby_billing_origin          = "https://career-os-backend-27mjonenmq-ue.a.run.app"
hubruby_billing_service_account = "hubruby-api-runtime@project-045de1e9-8f62-42ef-b6d.iam.gserviceaccount.com"

hubruby_support_chat_origin          = "https://career-os-backend-27mjonenmq-ue.a.run.app"
hubruby_support_chat_service_account = "hubruby-api-runtime@project-045de1e9-8f62-42ef-b6d.iam.gserviceaccount.com"

# Preserve the existing website secret for rollback during the direct HubRuby rollout.
xruby_support_chat_origin = "https://xruby.tech"

# Claude Web and Desktop use the same remote MCP callback.
personal_ai_oauth = {
  issuer  = "https://coruby.xruby.tech"
  clients = { claude = ["https://claude.ai/api/mcp/auth_callback"] }
}

# Every account must link a Career-OS account before it can use the app (decided 2026-10-29,
# with sign-in open to any Google account).
require_career_os = true

# Allow the active host to select one assistant to share a private return screen.
enable_screen_return = true

# Guest seats' voice (ARCHITECTURE.md, "Guest seats"): the LiveKit Cloud project. Its API
# secret is in Secret Manager (`stage.py secrets set livekit-api-secret`), never here.
livekit_url     = "wss://career-pilot-ddkho0gw.livekit.cloud"
livekit_api_key = "API2nBeE9wrk399"
