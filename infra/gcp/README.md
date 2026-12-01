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

Use the coordinated image deployment above to install migration 0042 and the corresponding API and worker code. The migration queues committed account, sign-in, and integration changes. A one-time baseline on the HubRuby side supplies the pre-existing roster. Normal operation then delivers changed accounts from the CoRuby worker.

1. Configure `hubruby_account_registry_url` with the trusted HubRuby API HTTPS origin in the Stage 0 operator tfvars. Set `hubruby_account_registry_paused = true` for initial provisioning. Review the Terraform plan against the deployed revision and apply the intended changes. This creates `<name>-hubruby-account-registry-token` and grants the VM service account access.
2. Put the same dedicated, randomly generated service credential in both projects' secret managers. Use at least 32 printable ASCII characters without spaces. On CoRuby, run `uv run infra/gcp/scripts/stage.py secrets set hubruby-account-registry-token` and enter the value at the hidden prompt. Deploy the HubRuby API with its matching secret version and the private registry schema.
3. Set `hubruby_account_registry_paused = false`, apply the reviewed Terraform change, then run `uv run infra/gcp/scripts/stage.py restart worker`. The worker receives `HUBRUBY_ACCOUNT_REGISTRY_URL` and `HUBRUBY_ACCOUNT_REGISTRY_TOKEN`. The VM reads the latest Secret Manager version into its root-only worker environment file at startup. Only the worker environment includes this token. The API and worker share the VM service account as described above.
4. Complete the one-time HubRuby migration with the typed CoRuby reporting view and the change triggers installed. Verify the migration receipt and inspect pending and blocked delivery counts in the HubRuby migration runbook.

For rotation, keep the origin configured, pause delivery, apply, and restart only the worker. Add a matching new secret version on both sides, deploy the HubRuby API with the new version, then unpause, apply and restart the worker. Pending changes remain in PostgreSQL while paused. Leave the origin configured for a temporary pause. Clearing the origin on the next apply schedules removal of the CoRuby secret and its access grant.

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

## Running on demand

The VM runs only while someone uses it, which keeps Stage 0 at a few dollars a month:

- **It stops itself.** `copilotctl idle` (the `copilot-idle.timer`, every five minutes) stops the
  VM after `idle_minutes` (terraform.tfvars; 0 turns it off) with no live session (a WebSocket
  on the gateway), no request through nginx and no job on the queue. The Session screen's
  poll of `GET /v1/sessions/live` does not count, so an app left open does not keep it up. It
  takes a backup first. `stage.py logs` shows each check's verdict (`idle check: staying up`).
- **The desktop app starts it.** Opening the app, or any action that needs the server, calls the
  wake function (`terraform output wake_url`; `infra/gcp/wake/main.py`): GET gives the VM's
  state and address, POST starts it first. The app shows "Starting the server" and waits until
  the API answers (one to two minutes). Background polls never start it.
- **The address changes at every start.** The VM has an ephemeral IP, free while it is stopped
  (a reserved one is billed double then). Release builds carry `http://{host}/v1` and
  `ws://{host}/v1/session` (`terraform output desktop`, written to apps/desktop/release.json by
  `stage.py desktop-config`), and fill in the address the wake function gives. Apps built
  before this need an update; they update themselves from the releases bucket.
- Deploys start a stopped VM (`stage.py deploy --start`), and the idle check then stops it
  again. Scheduled jobs (the scheduler timer, the nightly backup) run only while the VM is up;
  the backup timer is `Persistent`, so a missed one runs at the next start.

The wake function needs no credentials (the app has none before the VM is up). It can only
read and start this one VM, which stops again after `idle_minutes`; the budget alert catches
anyone keeping it awake.

## The KMS key ring after a teardown

Google never deletes key rings. After `terraform destroy` the ring `copilot-stage0` stays,
empty and free; a new apply in the same project fails on it until you either import it
(`terraform import google_kms_key_ring.copilot projects/career-pilot-512115/locations/us-central1/keyRings/copilot-stage0`)
or change `name`. Data encrypted under the destroyed key versions cannot be read again.
