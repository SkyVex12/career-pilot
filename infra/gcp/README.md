# infra/gcp

Terraform for Stage 0 on Google Cloud (project `career-pilot-512115`, us-central1). The design is
in ARCHITECTURE.md ("Stage 0 on GCP"); setting up, deploying, rolling back, logs, backups and
teardown are in the main README, "Deploying Stage 0". This file covers the layout and the
maintenance steps that come up rarely. The AWS Terraform (`infra/envs`, `infra/modules`) stays
in the repository, unused.

```
bootstrap/        the Terraform state bucket (local state; once per project)
envs/stage0/      Stage 0: main.tf wires everything, terraform.tfvars sizes it;
                  allowlist.auto.tfvars (not in git) holds the IPs and the sign-in emails
modules/
  host/           the VM (ephemeral IP), firewall rules (port 80, IAP SSH), the data disk, its
                  service account, and the boot config (cloud-init.yaml.tftpl)
  ci/             Workload Identity Federation for GitHub Actions and its three accounts:
                  ci (image pushes), deploy (start the VM, IAP + OS Login), release (the
                  desktop releases bucket)
host/             files the VM gets at every boot: copilotctl.sh, elasticmq.conf
wake/             the wake function: the desktop app starts the VM through it (below)
scripts/stage.py  one command per operation (deploy, rollback, health, logs, backups,
                  allow-list, secrets, start and stop, desktop-config); it runs copilotctl on
                  the VM over IAP SSH
```

## On the VM

Container-Optimized OS: Docker, systemd and a logging agent, no package manager, `/etc` in
memory. cloud-init writes `copilotctl` and the systemd units at every boot and runs
`copilotctl boot`, which mounts the data disk at `/mnt/disks/data` (formatting it the first
time), opens port 80 in the host firewall, adds 1 GiB of swap and starts the containers. Each
container is a unit, `copilot-<name>`, whose start command is `copilotctl run <name>`: it reads
the workload's environment from the instance metadata (`copilot-env`), fetches the secrets it
names (`{{secret:<id>}}`) from Secret Manager into `/run/copilot/<name>.env` (memory, root only),
and runs the container with host networking.

| Workload | Image | Port (127.0.0.1) | Memory limit | uid |
| --- | --- | --- | --- | --- |
| proxy (nginx) | registry `proxy` | 80 (all addresses) | 96 MiB | nginx's |
| gateway | registry `gateway` | 8081 | 512 MiB | 10003 |
| api | registry `api` | 8080 | 384 MiB | 10001 |
| worker | registry `worker` | 8082 (health) | 640 MiB | 10002 |
| postgres | `pgvector/pgvector:0.8.7-pg16` | 5432 | 512 MiB | postgres's |
| valkey | `valkey/valkey:8.1-alpine` | 6379 | 320 MiB | valkey's |
| elasticmq | `softwaremill/elasticmq-native:1.7.1` | 9324 | 128 MiB | 10005 |
| migrate (one-off, every deploy) | registry `worker` | | 384 MiB | 10004 |
| scheduler (one-off, timer every 5 min) | registry `worker` | | 256 MiB | 10004 |
| backup (timer, 08:30 UTC) | `pg_dump` in the postgres container | | | |

The data disk holds `postgres/`, `valkey/`, `elasticmq/` (the jobs queue and its DLQ, in an H2
file), `copilot/` (the deployed tag and the earlier ones, for rollbacks), `backups/` (the newest
dump) and the swap file.

## Deploying across a schema boundary

Before deploying a release that changes the host helper, an operator runs:

```sh
uv run infra/gcp/scripts/stage.py prepare-host
```

This updates only the embedded `copilotctl.sh` in the existing instance `user-data` and the
installed helper. It does not restart services or apply migrations. The operator needs
`compute.instances.setMetadata`; the CI deploy account deliberately does not have it. CI
verifies that the boot helper matches the release before installing it, so a reboot cannot
silently restore an older helper. Run `prepare-host` again if the helper changes afterward.

The GCP workflow deploys with `--start --check --coordinated`. For an operator deployment:

```sh
uv run infra/gcp/scripts/stage.py deploy --tag <image-tag> --start --check --coordinated
```

Candidate images are pulled before downtime. If migrations are pending, the helper briefly
rejects new requests at nginx and checks for live connections, session leases, retained logs,
and unfinished sessions or interactive work. An occupied stage aborts and restores admission
without stopping existing calls; let the work finish before retrying. After stopping the old
app services and scheduler, it checks again, creates a fresh database backup, verifies the
uploaded bytes, and restores that backup into a separate temporary database. Only a successful
migration rehearsal permits live migration and startup of the new services together.

The persistent `/mnt/disks/data/copilot/maintenance` marker records the old/new tags and
cutover phase; `/mnt/disks/data/copilot/cutover-backup` records the verified backup URI. Before
live migration starts, an ordinary failure resumes the old services. After migration begins,
a failure keeps application writers and the scheduler stopped, including after reboot or a
manual restart attempt. A lost SSH connection is not automatically retried: inspect
`stage.py status` and the logs first, because the remote deploy may still be running.

There is no automatic image-only rollback across a schema boundary. `rollback` rejects an
image missing any applied migration or carrying different migration checksums. Recovery from
a held cutover requires operator inspection and either a compatible forward fix or a full
restore of the recorded database backup with its matched old images, while writers remain
stopped. The legacy `restore` command refuses a held cutover. Do not simply delete the marker
to bypass this protection. The helper does not automate this exceptional recovery procedure.

These changes retain the existing VM size, services, and IAM grants.

**Identity on one host.** The VM has one service account; containers share the host's
network, so the host firewall lets only root, the API (uid 10001) and the workers (10002) reach
the metadata server, which hands out its tokens. The API and the workers need it for Cloud KMS;
the gateway, the one-off tasks, ElasticMQ and the images' own users cannot reach it. Secrets
reach the containers only through their env files. On AWS each task had its own role; here the
API and the workers share the VM's, which may use the KMS key, read the stage's secrets and the
registry, write logs and use the backups bucket.

## HubRuby account registration

The regular main-branch deployment installs migration 0042 and starts the worker. The paired Stage 0 uses its existing `COPILOT_CAREER_OS_URL` and the Google identity of `copilot-stage0-vm` to authenticate to the production HubRuby registry. The VM requests a Google-signed, audience-specific identity token over its metadata interface. HubRuby verifies the service account and the Compute Engine project, zone and instance. Both the API and worker use the VM service account, as described above.

At startup the worker checks HubRuby’s permanent migration receipt. While it is pending, the worker verifies the three capture triggers and takes one bounded, read-only PostgreSQL snapshot. It submits only payer IDs, contact/display details, status and identity or integration references over HTTPS. HubRuby verifies the independent counts and digest. Native changes and deletion markers win if a payer changes during migration. A completed receipt skips later roster reads. The worker keeps delivering new changes independently and retries if the Hub release is still pending.

The deploy workflow checks the receipt through the running worker. To check it again, use `uv run infra/gcp/scripts/stage.py registry-status`. The check reports completion, a deliberate pause, or a pending migration. It does not initiate another migration. If a verified primary is intentionally empty, explicitly set `HUBRUBY_ACCOUNT_REGISTRY_CONFIRM_EMPTY=true` on the worker for that cutover. An oversized roster or unverified source stops the migration for operator review.

For a temporary pause, set `hubruby_account_registry_paused = true`, apply the reviewed Stage 0 configuration, and run `uv run infra/gcp/scripts/stage.py restart worker`. PostgreSQL retains pending deliveries. Set the flag to false and restart the worker after applying to resume. When restoring either database independently, pause first and reconcile membership and the stored per-payer revisions with the other database before resuming.

For a separately configured deployment using the optional service credential, set `hubruby_account_registry_url` to its trusted HubRuby HTTPS origin. The Terraform plan creates `<name>-hubruby-account-registry-token` and a VM read grant. Provision the matching random, printable credential on the alternate HubRuby API and use the hidden `uv run infra/gcp/scripts/stage.py secrets set hubruby-account-registry-token` prompt for CoRuby. Restart only the worker after applying. This credential supports individual changes. The one-time migration for that deployment uses HubRuby’s reviewed importer. Retain the configured origin during rotation or a temporary pause. Clearing it schedules removal of that managed secret and access grant.

## Shared Ruby allowance for live interviews

Stage 0 enforces assigned interview minutes using its gateway database even when shared Ruby billing is off. The API, staff balances and gateway use the same available-seconds calculation from migration `0082`. Paid sessions stay in the usage history without reducing the remaining personal assignment.

Set the gateway environment `HUBRUBY_BILLING_ORIGIN` to the HTTPS origin of the HubRuby API and `XRUBY_CORUBY_USAGE_TOKEN` to its dedicated CoRuby usage credential. The gateway also needs its existing `COPILOT_GATEWAY_DATABASE_URL` connection. Deploy the HubRuby billing migrations and API before enabling these settings.

For Stage 0, set `hubruby_billing_origin` and `hubruby_billing_service_account` in Terraform. Review the plan before applying it. Only the HubRuby API runtime receives access to the two shared billing secrets. Populate the gateway credential with `uv run infra/gcp/scripts/stage.py secrets set coruby-usage-token`. For the desktop balance, deploy HubRuby's `GET /v1/xruby/billing/wallet` endpoint and populate the API's read credential with `uv run infra/gcp/scripts/stage.py secrets set hubruby-billing-read`, using the value of HubRuby's `XRUBY_BILLING_READ_TOKEN`. Refresh the API and gateway through the normal Stage 0 deploy. Keep the origin configured during token rotation. For team billing, apply all migrations through `0082_interview_assigned_time.sql` before starting the new API and gateway. Drain older gateway instances before distributing the desktop with the source selector. Verify both the wallet and `GET /v1/xruby/billing/wallet/sources` on the same HubRuby deployment.

The coordinated launch follows HubRuby's first approved team plan publication. Before publication, a personal interview uses the existing assigned minutes. Once published, personal interviews finish any assigned seconds, then draw on personal Rubies at the rate agreed at the start of the session. A zero Ruby balance never removes assigned minutes. A session in progress keeps its original source and rate through reconnects and pricing changes. Each service reports its own connection to HubRuby once per minute. Both checks must be fresh for the first Team offer and subsequent purchases. After five minutes without either service, new invoices pause until recovery. Deploy the matching HubRuby policy before connecting this service.

The desktop saves a verified source in **Credits → Default for interviews**. An active team member can spend the shared allowance. A sponsored candidate can see only their available interview allowance. The selected source is pinned when a host begins an interview. The gateway journals its team and actor with each hold and checks that the receipt matches before admitting the host. Reconnects and retries use the original source. A missing or exhausted team stops new holds. Personal Rubies and assigned minutes remain untouched. Only connected host time is charged. Meetings and guests have no separate interview charge.

Before rollback, stop new team selections and drain active interviews and outstanding settlement work. Keep a gateway capable of settling team reservations until the journal is clear. A legacy gateway cannot interpret saved team defaults.

## The uploads HMAC key

The API and the workers use Cloud Storage through its S3-compatible XML API (presigned uploads
included), signed with an HMAC key of the `copilot-stage0-uploads` service account, which may
only use the uploads bucket. The organization enforces
`iam.disableServiceAccountKeyCreation`, Google's default for new organizations, and that covers
HMAC keys of service accounts. `stage.py secrets generate --lift-key-policy` therefore grants the
signed-in Organization Administrator Org Policy Administrator, turns the constraint off for this
project only, creates the key straight into Secret Manager, deletes the project's override (so
the organization's enforcement applies again) and removes the grant. A key keeps working after
the policy is back; the constraint blocks only creating new ones.

To rotate it: `gcloud storage hmac list`, then `gcloud storage hmac update <access id>
--deactivate` and `gcloud storage hmac delete <access id>`, empty both `uploads-hmac-*`
secrets' versions (`gcloud secrets versions disable`), rerun the generate command and
`stage.py restart`.

## Rotating the database passwords

Not automated. Postgres keeps the superuser password it was initialized with, so: `stage.py
ssh`, `sudo docker exec -it copilot-postgres psql -U postgres -d copilot`, `alter role postgres
password '<new>'`; put the same value in `copilot-stage0-db-postgres` (`stage.py secrets set
db-postgres`); put new values in the `db-app-*` secrets the same way; then `stage.py deploy --tag
<current tag>`, whose migration step sets the app roles' passwords from the secrets and restarts
the services.

## Updating Container-Optimized OS

The boot image is ignored after creation, so the VM is never replaced by surprise. COS updates
itself in place from its channel (stable). To move to a new image deliberately:

```sh
terraform -chdir=infra/gcp/envs/stage0 apply -replace=module.host.google_compute_instance.vm
```

The data disk moves to the new VM; the app is down for about five minutes.

## Changing the machine type

`machine_type` in `envs/stage0/terraform.tfvars`, then apply: the VM stops, changes and starts
again (a few minutes). The VM bills only while it runs (below), so a bigger machine costs its
hourly price times the hours used.

## VM uptime

Stage 0 keeps the e2-medium running between sessions so the first project question can be
delivered without waiting for a VM boot. `idle_minutes = 0` in `envs/stage0/terraform.tfvars`
disables automatic idle shutdown. The scheduler and nightly backup still run. Budget for
continuous compute in addition to disk, networking and other services.

`copilot-idle.timer` invokes `copilotctl idle` every five minutes. The helper reads the live
`copilot-idle-minutes` instance metadata and returns immediately when it is zero. Changing
this value requires no reboot. The application deploy does not apply Terraform settings.

To restore the previous idle policy, set `idle_minutes` to 30 and apply the reviewed metadata
change. The helper then checks live gateway sessions, recent proxy requests and queued jobs
before backing up and stopping the VM. Project connector polls count as requests.

If the VM is stopped manually, the desktop wake function can still start it and report its
current address. Deploys also start a stopped VM with `stage.py deploy --start`.

## The KMS key ring after a teardown

Google never deletes key rings. After `terraform destroy` the ring `copilot-stage0` stays,
empty and free; a new apply in the same project fails on it until you either import it
(`terraform import google_kms_key_ring.copilot projects/career-pilot-512115/locations/us-central1/keyRings/copilot-stage0`)
or change `name`. Data encrypted under the destroyed key versions cannot be read again.
