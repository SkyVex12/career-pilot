#!/bin/bash
# copilotctl: the Stage 0 VM's control script (ARCHITECTURE.md, "Stage 0 on GCP"). It does on
# one Container-Optimized OS VM what ECS does on AWS: every workload is a Docker container
# with host networking, run by a systemd unit (copilot-<name>.service) that calls
# `copilotctl run <name>`. cloud-init writes this file and the units on every boot (COS keeps
# /etc in memory) and runs `copilotctl boot`. Everything runs as root.
#
#   copilotctl boot                  mount the data disk, firewall, units; start everything
#   copilotctl deploy <tag> [--coordinated]  compatible images, or verified schema cutover
#   copilotctl rollback              deploy the tag before the current one
#   copilotctl status                tag, containers and their health
#   copilotctl restart [name...]     restart services (picks up new config and secrets)
#   copilotctl scheduler             one copilot-scheduler --once tick (the 5-minute timer)
#   copilotctl backup                pg_dump to the backups bucket (the nightly timer)
#   copilotctl idle                  stop the VM if nobody used it lately (the 5-minute timer)
#   copilotctl restore <object>      restore a dump from the backups bucket (app stopped meanwhile)
#   copilotctl run <name>            the units' ExecStart (not for people)
#
# Configuration comes from instance metadata, so `terraform apply` changes it in place and a
# restart picks it up: `copilot-env` holds the environment per workload, with secret values
# written as {{secret:<name>}} and fetched from Secret Manager each time a container starts.
# They go to /run/copilot/<name>.env (tmpfs, root only) and never reach the journal.
set -euo pipefail

DATA=/mnt/disks/data
STATE=$DATA/copilot
RUN=/run/copilot
MD=http://metadata.google.internal/computeMetadata/v1
# COS's /root is read-only; docker keeps its registry credentials under this HOME.
export HOME=/var/lib/copilot/home

APP_SERVICES=(proxy gateway api worker)
DATA_SERVICES=(postgres valkey elasticmq)
MAINTENANCE=$STATE/maintenance

log() { echo "copilotctl: $*" >&2; }
die() { log "$*"; exit 1; }

md() { curl -sfS -H "Metadata-Flavor: Google" "$MD/$1"; }
attr() { md "instance/attributes/$1"; }
token() { md "instance/service-accounts/default/token" | sed -n 's/.*"access_token" *: *"\([^"]*\)".*/\1/p'; }

project() { md project/project-id; }

secret() {
  # The latest version of a Secret Manager secret; fails (naming it) if it has no value yet.
  local name=$1 body code data
  body=$(curl -sS -w '\n%{http_code}' -H "Authorization: Bearer $(token)" \
    "https://secretmanager.googleapis.com/v1/projects/$(project)/secrets/$name/versions/latest:access") ||
    die "secret $name: request failed"
  code=${body##*$'\n'}
  [ "$code" != 404 ] || die "secret $name has no value yet (README.md, \"Deploying Stage 0\": Secrets)"
  [ "$code" = 200 ] || die "secret $name: HTTP $code"
  data=$(printf '%s' "${body%$'\n'*}" | tr -d '\n' | sed -n 's/.*"data" *: *"\([^"]*\)".*/\1/p')
  printf '%s' "$data" | base64 -d
}

env_section() {
  # The [common] lines, then the [<name>] lines, of the copilot-env metadata value.
  attr copilot-env | awk -v want="$1" '
    /^\[.*\]$/ { section = substr($0, 2, length($0) - 2); next }
    /^[[:space:]]*(#|$)/ { next }
    section == "common" || section == want { print }'
}

write_env() {
  # /run/copilot/<name>.env with every {{secret:x}} replaced by the secret's value.
  local name=$1 out=$RUN/$1.env line s value
  mkdir -p "$RUN" && chmod 700 "$RUN"
  umask 077
  : > "$out.tmp"
  while IFS= read -r line; do
    while [[ $line =~ \{\{secret:([a-z0-9-]+)\}\} ]]; do
      s=${BASH_REMATCH[1]}
      value=$(secret "$s")
      line=${line//"{{secret:$s}}"/$value}
    done
    printf '%s\n' "$line" >> "$out.tmp"
  done < <(env_section "$name")
  mv "$out.tmp" "$out"
}

tag() { cat "$STATE/image-tag" 2>/dev/null || echo none; }
registry() { attr copilot-registry; }
image() {
  case $1 in
    postgres|valkey|elasticmq|tls) attr "copilot-image-$1" ;;
    migrate|scheduler) echo "$(registry)/worker:$(tag)" ;;
    *) echo "$(registry)/$1:$(tag)" ;;
  esac
}

# --- Workloads (the task definitions of infra/envs/stage0 on AWS) ------------------------------
# Container uids: the app images run as non-root users, and the host firewall lets only the
# API (10001) and the workers (10002) reach the metadata server, for Cloud KMS. The rest
# (gateway 10003, one-off tasks 10004, ElasticMQ 10005, and the images' own users) cannot.

python_health() {
  HEALTH=(--health-cmd "python -c \"import urllib.request; urllib.request.urlopen('http://127.0.0.1:$1/healthz', timeout=3)\""
    --health-interval 15s --health-timeout 5s --health-retries 3 --health-start-period 30s)
}

workload() {
  # ARGS: docker run options; CMD: the command (empty: the image's own).
  local name=$1
  ARGS=() CMD=() HEALTH=()
  case $name in
    postgres)
      ARGS=(--memory 512m --stop-timeout 90 -v "$DATA/postgres:/pgroot"
        --health-cmd "pg_isready -h 127.0.0.1 -U postgres -d copilot" --health-interval 10s)
      CMD=(sh -c "test -f /pgroot/.copilot-data-volume || { echo 'data disk not mounted' >&2; exit 1; }; exec docker-entrypoint.sh postgres -c listen_addresses=127.0.0.1 -c max_connections=60 -c shared_buffers=128MB -c effective_cache_size=512MB -c work_mem=4MB")
      ;;
    valkey)
      # Session state and packs must not be evicted: a full Valkey refuses writes (the
      # gateway falls back to memory) instead of dropping a pack.
      ARGS=(--memory 320m --stop-timeout 30 -v "$DATA/valkey:/data"
        --health-cmd "valkey-cli -h 127.0.0.1 ping" --health-interval 10s)
      CMD=(sh -c "test -f /data/.copilot-data-volume || { echo 'data disk not mounted' >&2; exit 1; }; exec docker-entrypoint.sh valkey-server --bind 127.0.0.1 --port 6379 --protected-mode yes --dir /data --appendonly yes --appendfsync everysec --save '300 1' --maxmemory 192mb --maxmemory-policy noeviction")
      ;;
    elasticmq)
      ARGS=(--memory 128m --user 10005 -v "$DATA/elasticmq:/data"
        -v /var/lib/copilot/elasticmq.conf:/opt/elasticmq.conf:ro)
      ;;
    proxy)
      ARGS=(--memory 96m --health-cmd "wget -q -O /dev/null http://127.0.0.1/healthz" --health-interval 15s)
      # Boot also supplies forwarding rules for proxy images that predate HTTPS.
      # This copy stays writable for the maintenance admission gate.
      if [ -f /var/lib/copilot/nginx.conf ]; then
        cp /var/lib/copilot/nginx.conf "$RUN/nginx.conf"
        # Keep the host's forwarding rules. Older images can use the same config:
        # nginx accepts a wildcard include with no matching files.
        if ! grep -Fq 'include /etc/nginx/coruby-project-*.conf;' "$RUN/nginx.conf"; then
          sed -i '/^[[:space:]]*location \/ {/i\        include /etc/nginx/coruby-project-*.conf;' "$RUN/nginx.conf"
        fi
        ARGS+=(-v "$RUN/nginx.conf:/etc/nginx/nginx.conf")
      fi
      ;;
    tls)
      local domain
      domain=$(attr copilot-tls-domain)
      [ -n "$domain" ] || die "copilot-tls-domain is empty"
      mountpoint -q "$DATA" || die "the TLS certificate data disk is not mounted"
      ARGS=(--memory 128m --user 10006:10006 --cap-drop ALL --cap-add NET_BIND_SERVICE
        --env "COPILOT_TLS_DOMAIN=$domain"
        -v /var/lib/copilot/Caddyfile:/etc/caddy/Caddyfile:ro
        -v "$DATA/caddy/data:/data" -v "$DATA/caddy/config:/config")
      ;;
    gateway) python_health 8081; ARGS=(--memory 512m --stop-timeout 30 --user 10003 "${HEALTH[@]}"); CMD=(copilot-gateway) ;;
    api) python_health 8080; ARGS=(--memory 384m --user 10001 "${HEALTH[@]}"); CMD=(copilot-api) ;;
    worker) python_health 8082; ARGS=(--memory 640m --stop-timeout 110 --user 10002 "${HEALTH[@]}"); CMD=(copilot-worker) ;;
    migrate) ARGS=(--memory 384m --user 10004); CMD=(sh -c "copilot-migrate && copilot-db-logins") ;;
    scheduler) ARGS=(--memory 256m --user 10004); CMD=(copilot-scheduler --once) ;;
    *) die "unknown workload $name" ;;
  esac
}

docker_run() {
  # docker run for one workload; `exec` keeps it the unit's main process.
  local name=$1 mode=$2
  if [ "$name" = tls ]; then
    # The edge has no application credentials and cannot access VM metadata.
    mkdir -p "$RUN" && chmod 700 "$RUN"
    install -m 600 /dev/null "$RUN/tls.env"
  else
    write_env "$name"
  fi
  workload "$name"
  local -a run=(docker run --rm --name "copilot-$name" --network host --env-file "$RUN/$name.env"
    --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 "${ARGS[@]}"
    "$(image "$name")" "${CMD[@]}")
  if [ "$mode" = exec ]; then exec "${run[@]}"; else "${run[@]}"; fi
}

# --- Boot ------------------------------------------------------------------------------------

mount_data() {
  local dev=/dev/disk/by-id/google-copilot-data
  for _ in $(seq 1 60); do [ -e $dev ] && break; sleep 2; done
  [ -e $dev ] || die "the data disk never appeared"
  blkid $dev >/dev/null 2>&1 || mkfs.ext4 -q -m 0 -L copilot-data -E lazy_itable_init=0,lazy_journal_init=0,discard $dev
  mkdir -p $DATA
  mountpoint -q $DATA || mount -o discard,defaults $dev $DATA
  mkdir -p "$STATE" "$DATA/postgres" "$DATA/valkey" "$DATA/elasticmq" "$DATA/backups"
  # The data services refuse to start without this file, so they never write to the boot
  # disk if the data disk is missing.
  touch "$DATA/postgres/.copilot-data-volume" "$DATA/valkey/.copilot-data-volume"
  chown 10005:10005 "$DATA/elasticmq"
  chmod 700 "$DATA/backups"
}

firewall() {
  # COS drops inbound traffic except SSH; the VPC firewall also filters these ports.
  iptables -C INPUT -p tcp --dport 80 -j ACCEPT 2>/dev/null || iptables -A INPUT -p tcp --dport 80 -j ACCEPT
  if [ -n "$(attr copilot-tls-domain 2>/dev/null || true)" ]; then
    iptables -C INPUT -p tcp --dport 443 -j ACCEPT 2>/dev/null || iptables -A INPUT -p tcp --dport 443 -j ACCEPT
  fi
  # Metadata server tokens: root, the API and the workers only (see the uids above). OS Login
  # users (large uids) keep it for their name lookups. Only its HTTP port is closed: the same
  # address is the VM's DNS resolver (port 53), which every container needs.
  local rule
  for rule in "-m owner --uid-owner 100-999 -j REJECT" "-m owner --uid-owner 10003-10099 -j REJECT"; do
    # shellcheck disable=SC2086
    iptables -C OUTPUT -d 169.254.169.254/32 -p tcp --dport 80 $rule 2>/dev/null ||
      iptables -I OUTPUT 1 -d 169.254.169.254/32 -p tcp --dport 80 $rule
  done
}

swap() {
  # A memory spike slows the VM down instead of killing Postgres.
  if ! swapon --show=NAME --noheadings 2>/dev/null | grep -q "$DATA/swapfile"; then
    [ -f "$DATA/swapfile" ] || { fallocate -l 1G "$DATA/swapfile" && chmod 600 "$DATA/swapfile" && mkswap "$DATA/swapfile" >/dev/null; }
    swapon "$DATA/swapfile" || log "swap not available on this image; continuing without it"
  fi
  sysctl -qw vm.swappiness=10 vm.overcommit_memory=1
}

# Isolated from the persistent Valkey used for sessions. Its data, working
# directory and immutable payload handles have no disk-backed storage.
ensure_project_delivery() {
  local name=copilot-project-delivery
  if ! docker inspect "$name" >/dev/null 2>&1; then
    docker run -d --restart unless-stopped --name "$name" --network host \
      --memory 96m --memory-swap 96m --ulimit core=0 --read-only --tmpfs /data:rw,noexec,nosuid,nodev,size=2m \
      --health-cmd 'valkey-cli -p 6380 ping' --health-interval 5s --health-timeout 2s \
      --log-opt max-size=1m --log-opt max-file=2 "$(image valkey)" valkey-server \
      --bind 127.0.0.1 --port 6380 --protected-mode yes --save '' --appendonly no \
      --slowlog-log-slower-than -1 --maxmemory 48mb --maxmemory-policy noeviction >/dev/null
  elif [ "$(docker inspect -f '{{.State.Running}}' "$name")" != true ]; then
    docker start "$name" >/dev/null
  fi
  healthy project-delivery || die "private project delivery is unavailable"
}

boot() {
  mkdir -p "$HOME"
  mount_data
  firewall
  swap || true
  docker-credential-gcr configure-docker --registries="$(registry | cut -d/ -f1)" >/dev/null
  systemctl daemon-reload
  systemctl start copilot-postgres copilot-valkey copilot-elasticmq
  systemctl start copilot-backup.timer
  start_tls
  if [ -f "$MAINTENANCE" ]; then
    log "maintenance hold survives reboot; app writers, scheduler and idle stop stay disabled"
    return
  fi
  systemctl start copilot-scheduler.timer copilot-idle.timer
  if [ "$(tag)" != none ]; then
    ensure_project_delivery
    systemctl start "${APP_SERVICES[@]/#/copilot-}"
  else
    log "no image tag deployed yet: the app services wait for the first deploy"
  fi
}

start_tls() {
  [ -n "$(attr copilot-tls-domain 2>/dev/null || true)" ] || return 0
  mountpoint -q "$DATA" || die "the TLS certificate data disk is not mounted"
  mkdir -p "$DATA/caddy/data" "$DATA/caddy/config"
  chown 10006:10006 "$DATA/caddy" "$DATA/caddy/data" "$DATA/caddy/config"
  chmod 700 "$DATA/caddy" "$DATA/caddy/data" "$DATA/caddy/config"
  systemctl start copilot-tls
}

# --- Deploys ---------------------------------------------------------------------------------

healthy() {
  # Wait until the container reports healthy (or runs, for those without a health check).
  local name=copilot-$1 state
  for _ in $(seq 1 60); do
    state=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$name" 2>/dev/null || echo missing)
    case $state in healthy|running) [ "$state" = running ] && sleep 5; return 0 ;; unhealthy) return 1 ;; esac
    sleep 3
  done
  return 1
}

wait_data() {
  for s in "${DATA_SERVICES[@]}"; do systemctl is-active -q "copilot-$s" || systemctl start "copilot-$s"; done
  healthy postgres || die "postgres is not healthy"
  ensure_project_delivery
}

prune_images() {
  # Remove the app images of every tag but the given ones, and unused layers. Docker keeps
  # images on the small boot disk, so without this each deploy adds a full set until pulls
  # fail with "no space left on device". An image a container still uses is left alone, and a
  # rollback pulls its tag again.
  local keep=" $* " reg ref
  reg=$(registry)
  while IFS= read -r ref; do
    case $ref in
      "$reg"/*) [[ $keep == *" ${ref##*:} "* ]] || docker image rm "$ref" >/dev/null 2>&1 || true ;;
    esac
  done < <(docker image ls --format '{{.Repository}}:{{.Tag}}')
  docker image prune -f >/dev/null 2>&1 || true
}

candidate_database() {
  # Validate every already-applied checksum, including versions absent from an old image.
  # Rehearsal changes only the database URL path; secrets never appear in arguments/logs.
  local action=$1 selected=$2 database=${3:-copilot}
  docker run --rm -i --network host --user 10004 --memory 384m \
    --env-file "$RUN/migrate.env" --entrypoint python "$(registry)/worker:$selected" \
    - "$action" "$database" <<'PY'
import asyncio, os, sys
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit
import asyncpg
from copilot_core import migrate
async def main():
    url = urlunsplit(urlsplit(os.environ['COPILOT_DATABASE_URL'])._replace(path='/'+sys.argv[2]))
    migrations = migrate.load_migrations(Path('/app/migrations'))
    expected = {m.version:m.checksum for m in migrations}
    conn = await asyncpg.connect(url)
    try:
        exists = await conn.fetchval("select to_regclass('public.schema_migrations') is not null")
        rows = await conn.fetch('select version,name,checksum from public.schema_migrations') if exists else []
        applied = {row['version']:dict(row) for row in rows}
        # The candidate image specifies the exact receipts it can safely relocate.
        # Older images retain strict version and checksum verification.
        normalize = getattr(migrate, 'renumber_tracker_preview', None)
        if normalize:
            await normalize(conn, migrations, applied, status_only=True)
        for version, row in applied.items():
            if expected.get(version) != row['checksum']:
                raise SystemExit('candidate image is incompatible with applied migration '+version)
    finally:
        await conn.close()
    if sys.argv[1] == 'migrate':
        await migrate.apply(url, Path('/app/migrations'))
    else:
        print(len(expected)-len(applied))
asyncio.run(main())
PY
}

wait_for_proxy_status() {
  local expected=$1 code
  for _ in $(seq 1 20); do
    code=$(curl --noproxy '*' -s -m 3 -o /dev/null -w '%{http_code}' http://127.0.0.1/healthz || true)
    [ "$code" = "$expected" ] && return 0
    sleep 1
  done
  log "proxy did not confirm HTTP $expected on /healthz"
  return 1
}

freeze_admission() {
  # Reload nginx to reject new HTTP/WebSocket requests without closing established calls.
  # If any existing call remains, the cutover aborts and restores the original configuration.
  [ "$(tag)" = none ] && return 0
  docker exec copilot-proxy sh -ec '
    config=/etc/nginx/nginx.conf
    backup=/tmp/copilot-before-cutover.conf
    nginx -t
    if grep -Eq "^[[:space:]]*return 503;[[:space:]]*$" "$config"; then
      echo "admission is already gated; keeping the pre-cutover configuration" >&2
      exit 1
    fi
    cat "$config" > "$backup.next"
    mv "$backup.next" "$backup"
    sed "/listen 80 default_server;/a\\        return 503;" "$backup" > "$config"
    nginx -t
    nginx -s reload' || return 1
  wait_for_proxy_status 503
}

restore_admission() {
  [ "$(tag)" = none ] && return 0
  docker exec copilot-proxy sh -ec '
    backup=/tmp/copilot-before-cutover.conf
    if [ -f "$backup" ]; then
      test -s "$backup"
      if grep -Eq "^[[:space:]]*return 503;[[:space:]]*$" "$backup"; then exit 1; fi
      nginx -t -c "$backup"
      # The live config may be a single-file bind mount. Keep the mounted inode.
      cat "$backup" > /etc/nginx/nginx.conf
      nginx -t
      nginx -s reload
    else
      nginx -t
    fi' || return 1
  wait_for_proxy_status 200 || return 1
  docker exec copilot-proxy sh -ec 'rm -f /tmp/copilot-before-cutover.conf'
}

assert_drained() {
  local attempts=${1:-1} connections pending key keys_file=$RUN/cutover-log-keys
  # Gateway health checks also briefly establish TCP connections on this port.
  while :; do
    connections=$(ss -Htn state established '( sport = :8081 )') || die "could not inspect gateway connections"
    [ -z "$connections" ] && break
    [ "$attempts" -gt 1 ] || die "active gateway connections remain; finish calls before cutover"
    attempts=$((attempts - 1))
    sleep 1
  done
  docker exec copilot-valkey valkey-cli --raw --scan --pattern 'sess:*:lease' > "$keys_file"
  [ ! -s "$keys_file" ] || die "session leases remain; finish or expire disconnected calls before cutover"
  docker exec copilot-valkey valkey-cli --raw --scan --pattern 'sess:*:log' > "$keys_file"
  while IFS= read -r key; do
    [ -n "$key" ] || continue
    pending=$(docker exec copilot-valkey valkey-cli --raw XLEN "$key")
    [[ $pending =~ ^[0-9]+$ ]] && [ "$pending" -eq 0 ] ||
      die "retained session logs remain; let the existing worker finish before cutover"
  done < "$keys_file"
  if [ "$(tag)" != none ]; then
    pending=$(docker exec copilot-postgres psql -U postgres -d copilot -At -v ON_ERROR_STOP=1 -c \
      "select (select count(*) from app.sessions where ended_at is null) + (select count(*) from app.ask_messages where status='pending') + (select count(*) from app.practice_operations where status='pending')")
    [[ $pending =~ ^[0-9]+$ ]] && [ "$pending" -eq 0 ] ||
      die "unfinished sessions or interactive work remain; drain or resolve them before cutover"
  fi
}

stop_writers() {
  systemctl stop copilot-scheduler.timer copilot-scheduler.service copilot-idle.timer \
    copilot-backup.timer copilot-backup.service
  systemctl stop copilot-proxy copilot-gateway copilot-api copilot-worker
}

cutover_backup() {
  local bucket stamp object
  bucket=$(attr copilot-backup-bucket)
  stamp=$(date -u +%Y%m%dT%H%M%SZ)-$$
  object=postgres/cutover-$stamp.dump
  CUTOVER_BACKUP=$DATA/backups/cutover-$stamp.dump
  umask 077
  docker exec copilot-postgres pg_dump -U postgres -d copilot -Fc > "$CUTOVER_BACKUP.tmp"
  docker exec -i copilot-postgres pg_restore --list < "$CUTOVER_BACKUP.tmp" >/dev/null
  mv "$CUTOVER_BACKUP.tmp" "$CUTOVER_BACKUP"
  curl -sfS -X POST -H "Authorization: Bearer $(token)" -H "Content-Type: application/octet-stream" \
    --data-binary "@$CUTOVER_BACKUP" \
    "https://storage.googleapis.com/upload/storage/v1/b/$bucket/o?uploadType=media&name=$object" >/dev/null
  curl -sfS -H "Authorization: Bearer $(token)" -o "$CUTOVER_BACKUP.verify" \
    "https://storage.googleapis.com/storage/v1/b/$bucket/o/${object//\//%2F}?alt=media"
  cmp "$CUTOVER_BACKUP" "$CUTOVER_BACKUP.verify"
  rm -f "$CUTOVER_BACKUP.verify"
  printf '%s\n' "gs://$bucket/$object" > "$STATE/cutover-backup"
  log "verified backup gs://$bucket/$object"
}

rehearse() {
  local selected=$1 database=copilot_rehearsal_$$ result=0
  docker exec copilot-postgres createdb -U postgres "$database"
  # pg_dump includes database-local grants. Existing cluster roles are reused; the
  # rehearsal deliberately never runs copilot-db-logins or touches live role passwords.
  docker exec -i copilot-postgres pg_restore -U postgres -d "$database" --exit-on-error \
    < "$CUTOVER_BACKUP" || result=$?
  if [ "$result" -eq 0 ]; then candidate_database migrate "$selected" "$database" || result=$?; fi
  docker exec copilot-postgres dropdb -U postgres "$database" || result=$?
  [ "$result" -eq 0 ] || die "restored-copy migration rehearsal failed; live schema unchanged"
}

cutover_phase() {
  CUTOVER_PHASE=$1
  printf 'old=%s\nnew=%s\nphase=%s\n' "$CUTOVER_OLD" "$CUTOVER_NEW" "$CUTOVER_PHASE" \
    > "$MAINTENANCE.next"
  mv "$MAINTENANCE.next" "$MAINTENANCE"
}

cutover_failed() {
  local result=$?
  trap - EXIT
  rm -f "$RUN/cutover-start"
  if [ "$result" -ne 0 ]; then
    case $CUTOVER_PHASE in
      migrate|start)
        cutover_phase "$CUTOVER_PHASE"
        stop_writers || true
        log "cutover failed after migration began; writers remain held on $CUTOVER_NEW"
        log "inspect $MAINTENANCE and $STATE/cutover-backup; no image-only rollback is safe"
        ;;
      *)
        if [ "$CUTOVER_STOPPED" = false ] && ! restore_admission; then
          cutover_phase admission-restore
          log "admission restoration could not be verified; inspect the proxy and $MAINTENANCE before retrying"
          exit "$result"
        fi
        rm -f "$MAINTENANCE"
        if [ "$CUTOVER_STOPPED" = true ]; then
          [ "$CUTOVER_OLD" = none ] || systemctl start "${APP_SERVICES[@]/#/copilot-}"
        fi
        systemctl start copilot-scheduler.timer copilot-idle.timer copilot-backup.timer
        log "cutover aborted before live migration; old schema and services retained"
        ;;
    esac
  fi
  exit "$result"
}

coordinated_deploy() (
  set -e
  CUTOVER_NEW=$1 CUTOVER_OLD=$(tag) CUTOVER_PHASE=admission CUTOVER_STOPPED=false
  assert_drained 3
  trap cutover_failed EXIT
  cutover_phase admission
  freeze_admission
  assert_drained 5
  cutover_phase quiesce
  CUTOVER_STOPPED=true
  stop_writers
  # Stop completion may append final retained entries; verify once more before backup.
  assert_drained
  cutover_phase backup
  cutover_backup
  cutover_phase rehearse
  rehearse "$CUTOVER_NEW"
  cutover_phase migrate
  printf '%s\n' "$CUTOVER_NEW" > "$STATE/image-tag"
  docker_run migrate wait
  cutover_phase start
  touch "$RUN/cutover-start"
  for s in api worker gateway proxy; do
    systemctl start "copilot-$s"
    healthy "$s" || die "$s failed candidate health; keeping the schema cutover held"
  done
  systemctl start copilot-scheduler.timer copilot-idle.timer copilot-backup.timer
  if [ "$CUTOVER_OLD" != none ] && [ "$CUTOVER_OLD" != "$CUTOVER_NEW" ]; then
    printf '%s\n' "$CUTOVER_OLD" >> "$STATE/tag-history"
  fi
  rm -f "$RUN/cutover-start" "$MAINTENANCE"
  log "schema cutover deployed $CUTOVER_NEW; prior images require their matched database backup"
)

hold() {
  printf 'new=%s\nphase=health-failed\n' "$(tag)" > "$MAINTENANCE"
  rm -f "$RUN/cutover-start"
  stop_writers
  log "writers held; inspect schema, logs and matched backup before explicit recovery"
}

deploy() {
  local new=$1 mode=${2:-} old pending
  old=$(tag)
  [[ $new =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]] || die "invalid image tag"
  [ ! -f "$MAINTENANCE" ] || die "maintenance hold exists; inspect it before explicit recovery"
  [ -z "$mode" ] || [ "$mode" = --coordinated ] || die "unknown deployment mode"
  log "deploy $new (was $old)"
  # Room for the new images: only the running tag's stay (and $new's, if a pull was cut short).
  prune_images "$old" "$new"
  echo "$new" > "$STATE/image-tag.next"
  for s in gateway api worker proxy; do
    docker pull -q "$(registry)/$s:$new" >/dev/null || { rm -f "$STATE/image-tag.next"; die "no image $s:$new in the registry"; }
  done
  wait_data
  write_env migrate
  pending=$(candidate_database status "$new") || die "candidate schema compatibility check failed"
  [[ $pending =~ ^[0-9]+$ ]] || die "candidate did not return a migration count"
  if [ "$pending" -gt 0 ]; then
    [ "$mode" = --coordinated ] || die "pending migrations require --coordinated"
    rm -f "$STATE/image-tag.next"
    coordinated_deploy "$new"
    return
  fi
  mv "$STATE/image-tag.next" "$STATE/image-tag"
  if ! docker_run migrate wait; then
    echo "$old" > "$STATE/image-tag"
    die "migrations failed on $new; still on $old"
  fi
  # One host, shared ports: each service's old container stops before the new one starts.
  # The desktop app resumes its session meanwhile.
  local s
  for s in api worker gateway proxy; do
    systemctl restart "copilot-$s"
    if ! healthy "$s"; then
      log "$s did not get healthy on $new; rolling back to $old"
      if [ "$old" != none ]; then
        echo "$old" > "$STATE/image-tag"
        systemctl restart "${APP_SERVICES[@]/#/copilot-}"
      fi
      die "deploy of $new failed"
    fi
  done
  [ "$old" != none ] && [ "$old" != "$new" ] && echo "$old" >> "$STATE/tag-history"
  # The previous tag's images stay for a quick rollback; older ones go.
  prune_images "$new" "$old"
  log "deployed $new; rollback: copilotctl rollback (to $old)"
}

rollback() {
  local prev
  prev=$(tail -n 1 "$STATE/tag-history" 2>/dev/null || true)
  [ -n "$prev" ] || die "no earlier tag to roll back to"
  local cur
  cur=$(tag)
  # deploy validates that every live migration is represented by the target image.
  # A schema-boundary rollback is refused, preserving the history for manual recovery.
  deploy "$prev"
  [ "$(tail -n 1 "$STATE/tag-history" 2>/dev/null)" = "$cur" ] && sed -i '$ d' "$STATE/tag-history"
  [ "$(tail -n 1 "$STATE/tag-history" 2>/dev/null)" = "$prev" ] && sed -i '$ d' "$STATE/tag-history"
  return 0
}

status() {
  echo "image tag: $(tag)"
  echo "earlier:   $(tail -n 3 "$STATE/tag-history" 2>/dev/null | tr '\n' ' ')"
  docker ps -a --filter name=copilot- --format 'table {{.Names}}\t{{.Status}}\t{{.Image}}'
  [ ! -f "$MAINTENANCE" ] || cat "$MAINTENANCE"
  systemctl list-timers 'copilot-*' --no-pager | sed -n '1,4p'
  df -h "$DATA" | tail -n 1
  df -h /var/lib/docker | tail -n 1  # the boot disk, where the images are
  free -m | sed -n 2,3p
}

# --- Idle stop -------------------------------------------------------------------------------

# The VM runs only while someone uses it: the desktop app starts it through the wake function
# (infra/gcp/wake), and this check (copilot-idle.timer, every five minutes) stops it after
# `copilot-idle-minutes` (metadata; 0 or unset: never) with no live session, no API request
# and no queued job. The app's background polls of GET /v1/sessions/live and GET /v1/seats
# (invites to someone else's call) do not count, so an app left open does not keep the VM
# running. A guest following a call holds a gateway connection, as the call itself does. A
# stopped VM bills only its disks.
idle_reason() {
  local minutes=$1 up requests sessions queued
  [ ! -f "$MAINTENANCE" ] || { echo "maintenance hold"; return; }
  up=$(cut -d. -f1 /proc/uptime)
  [ "$up" -ge $((minutes * 60)) ] || { echo "booted $((up / 60)) min ago"; return; }
  pgrep -f "copilotctl.sh (deploy|rollback|restore|backup)" >/dev/null && { echo "a deploy, restore or backup is running"; return; }
  # Live sessions: the gateway's WebSocket connections (nginx holds one per session). If this
  # cannot be told, the VM stays up: stopping mid-call is worse than an hour's cost.
  sessions=$(ss -Htn state established '( sport = :8081 )' | wc -l) || sessions=unknown
  [ "$sessions" = 0 ] || { echo "live session connections: $sessions"; return; }
  # Requests through nginx (its JSON access log), except the app's background polls.
  requests=$(docker logs --since "${minutes}m" copilot-proxy 2>/dev/null |
    grep '"service":"proxy"' | grep -cv -e '"path":"/v1/sessions/live"' -e '"path":"/v1/seats"' -e '"path":"/healthz"' || true)
  [ "${requests:-0}" -eq 0 ] || { echo "$requests request(s) in the last $minutes min"; return; }
  # Jobs waiting or running on the workers (ElasticMQ's queue).
  queued=$(curl -sf -m 5 "http://127.0.0.1:9324/000000000000/jobs?Action=GetQueueAttributes&AttributeName.1=ApproximateNumberOfMessages&AttributeName.2=ApproximateNumberOfMessagesNotVisible&AttributeName.3=ApproximateNumberOfMessagesDelayed" |
    grep -o '<Value>[0-9]*</Value>' | grep -o '[0-9][0-9]*' | awk '{s+=$1} END {print s+0}') || queued=unknown
  [ "$queued" = 0 ] || { echo "queue: $queued job(s)"; return; }
}

idle() {
  local minutes reason
  minutes=$(attr copilot-idle-minutes 2>/dev/null || echo 0)
  [[ $minutes =~ ^[0-9]+$ ]] && [ "$minutes" -gt 0 ] || return 0
  reason=$(idle_reason "$minutes")
  if [ -n "$reason" ]; then
    log "idle check: staying up ($reason)"
    return 0
  fi
  log "idle for $minutes min: backing up, then stopping the VM"
  if [ "$(tag)" != none ]; then backup || log "backup failed; stopping anyway (the last dump is in the bucket)"; fi
  systemctl poweroff
}

# --- Backups ---------------------------------------------------------------------------------

backup() {
  local bucket stamp file
  bucket=$(attr copilot-backup-bucket)
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  file=$DATA/backups/copilot-$stamp.dump
  docker exec copilot-postgres pg_dump -U postgres -d copilot -Fc > "$file.tmp"
  mv "$file.tmp" "$file"
  curl -sfS -X POST -H "Authorization: Bearer $(token)" -H "Content-Type: application/octet-stream" \
    --data-binary "@$file" \
    "https://storage.googleapis.com/upload/storage/v1/b/$bucket/o?uploadType=media&name=postgres/copilot-$stamp.dump" >/dev/null
  # Only the newest dump stays on the disk; the bucket keeps 7 days.
  find "$DATA/backups" -name 'copilot-*.dump' ! -name "copilot-$stamp.dump" -delete
  log "backup gs://$bucket/postgres/copilot-$stamp.dump ($(du -h "$file" | cut -f1))"
}

restore() {
  local object=$1 bucket file
  [ ! -f "$MAINTENANCE" ] || die "held schema cutover: use an explicit matched database/image recovery; legacy restore is disabled"
  [ -n "$object" ] || die "usage: copilotctl restore postgres/copilot-<stamp>.dump"
  bucket=$(attr copilot-backup-bucket)
  file=$DATA/backups/restore.dump
  curl -sfS -H "Authorization: Bearer $(token)" -o "$file" \
    "https://storage.googleapis.com/storage/v1/b/$bucket/o/$(printf '%s' "$object" | sed 's|/|%2F|g')?alt=media" ||
    die "could not download gs://$bucket/$object"
  systemctl stop copilot-proxy copilot-gateway copilot-api copilot-worker copilot-scheduler.timer
  wait_data
  # Roles first (a new disk has none), then the dump over the current schema, then the
  # roles' logins again.
  [ "$(tag)" != none ] && docker_run migrate wait
  docker exec -i copilot-postgres pg_restore -U postgres -d copilot --clean --if-exists < "$file" ||
    log "pg_restore reported problems (above); check before using the app"
  rm -f "$file"
  [ "$(tag)" != none ] && docker_run migrate wait
  systemctl start copilot-scheduler.timer
  [ "$(tag)" != none ] && systemctl start "${APP_SERVICES[@]/#/copilot-}"
  log "restored gs://$bucket/$object"
}

if [[ ${BASH_SOURCE[0]} != "$0" ]]; then return 0; fi
# Serialize deploy/recovery against other invocations, including uncertain SSH outcomes.
case ${1:-} in deploy|rollback|restore|hold)
  mkdir -p "$STATE"
  exec 9>"$STATE/deploy.lock"
  flock -n 9 || die "another deployment or recovery is running"
  ;;
esac
case ${1:-} in
  boot) boot ;;
  run)
    case $2 in postgres|valkey|elasticmq|tls) ;; *)
      [ ! -f "$MAINTENANCE" ] || [ -f "$RUN/cutover-start" ] || die "maintenance hold"
      ;;
    esac
    docker rm -f "copilot-$2" >/dev/null 2>&1 || true; docker_run "$2" exec ;;
  deploy) deploy "${2:-}" "${3:-}" ;;
  hold) hold ;;
  rollback) rollback ;;
  status) status ;;
  restart)
    [ ! -f "$MAINTENANCE" ] || die "maintenance hold"
    shift; systemctl restart "${@/#/copilot-}" ;;
  scheduler)
    [ ! -f "$MAINTENANCE" ] || { log "maintenance hold; scheduler skipped"; exit 0; }
    [ "$(tag)" = none ] && { log "no deploy yet; skipping the tick"; exit 0; }
    docker_run scheduler wait ;;
  backup) backup ;;
  idle) idle ;;
  restore) restore "${2:-}" ;;
  *) sed -n '2,21p' "$0"; exit 2 ;;
esac
