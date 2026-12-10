"""Deployment safety without cloud access: real shell control flow with fake workloads."""

import base64
import importlib.util
import json
import os
import shlex
import shutil
import subprocess
import sys
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import asyncpg
import pytest

from copilot_core import migrate

ROOT = Path(__file__).resolve().parents[1]
HOST = ROOT / "infra/gcp/host/copilotctl.sh"
spec = importlib.util.spec_from_file_location("gcp_stage", ROOT / "infra/gcp/scripts/stage.py")
assert spec is not None
assert spec.loader is not None
stage = importlib.util.module_from_spec(spec)
spec.loader.exec_module(stage)


@pytest.mark.parametrize(
    ("receipts", "modern_image", "error"),
    [
        ("released", True, None),
        ("preview", True, None),
        ("review-preview", True, None),
        ("setup-preview-0072", True, None),
        ("corrupt", True, "Cannot safely renumber"),
        ("occupied", True, "Cannot safely renumber"),
        ("corrupt-review", True, "Cannot safely renumber"),
        ("occupied-review", True, "Cannot safely renumber"),
        ("unknown", True, "incompatible with applied migration"),
        ("changed", True, "incompatible with applied migration"),
        ("released", False, None),
        ("preview", False, "incompatible with applied migration"),
    ],
)
def test_candidate_preflight_checks_preview_and_release_receipts(
    monkeypatch, capsys, receipts, modern_image, error
):
    migrations = migrate.load_migrations(ROOT / "migrations")
    support = next(m for m in migrations if m.name == "0070_desktop_support_reports")
    documents = next(m for m in migrations if m.name == "0071_interview_document_replacements")
    returns = next(m for m in migrations if m.name == "0072_screen_returns")
    setup = next(m for m in migrations if m.name == "0076_application_session_setup")
    review = next(m for m in migrations if m.name == "0075_session_review_outputs")
    rows = [
        {"version": m.version, "name": m.name, "checksum": m.checksum}
        for m in (support, documents, returns)
    ]
    if receipts in {"preview", "corrupt", "occupied"}:
        rows[0].update(name="0070_application_session_setup", checksum=setup.checksum)
    if receipts in {"preview", "review-preview", "corrupt-review", "occupied-review"}:
        rows[1].update(name="0071_session_review_outputs", checksum=review.checksum)
    if receipts == "setup-preview-0072":
        rows[2].update(name="0072_application_session_setup", checksum=setup.checksum)
    if receipts in {"changed", "corrupt"}:
        rows[0]["checksum"] = "modified SQL"
    if receipts == "occupied":
        rows.append({"version": setup.version, "name": setup.name, "checksum": setup.checksum})
    if receipts == "corrupt-review":
        rows[1]["checksum"] = "modified SQL"
    if receipts == "occupied-review":
        rows.append({"version": review.version, "name": review.name, "checksum": review.checksum})
    if receipts == "unknown":
        rows.append({"version": "9999", "name": "9999_unknown", "checksum": "unknown"})

    conn = AsyncMock()
    conn.fetchval.return_value = True
    conn.fetch.return_value = rows
    monkeypatch.setattr(asyncpg, "connect", AsyncMock(return_value=conn))
    monkeypatch.setattr(migrate, "load_migrations", lambda _: migrations)
    if not modern_image:
        monkeypatch.delattr(migrate, "renumber_tracker_preview")
    monkeypatch.setenv("COPILOT_DATABASE_URL", "postgresql://localhost/copilot")
    monkeypatch.setattr(sys, "argv", ["-", "status", "copilot"])
    candidate = HOST.read_text().split("candidate_database() {", 1)[1]
    script = candidate.split("<<'PY'\n", 1)[1].split("\nPY\n", 1)[0]
    if error:
        with pytest.raises(SystemExit, match=error):
            exec(compile(script, str(HOST), "exec"), {})
    else:
        exec(compile(script, str(HOST), "exec"), {})
        assert int(capsys.readouterr().out) == len(migrations) - len(rows)
    conn.execute.assert_not_awaited()
    conn.executemany.assert_not_awaited()
    conn.close.assert_awaited_once()


def metadata(script: bytes) -> str:
    return (
        "#cloud-config\nwrite_files:\n  - path: /var/lib/copilot/copilotctl.sh\n"
        '    permissions: "0700"\n    owner: root\n    encoding: b64\n'
        f"    content: {base64.b64encode(script).decode()}\n"
        "  - path: /unchanged\n    content: keep-me\n"
    )


@pytest.mark.parametrize("value", ["short", "valid-length-but-internal whitespace"])
def test_session_audit_secret_rejects_unusable_values(monkeypatch, value):
    put = Mock()
    monkeypatch.setattr(stage.getpass, "getpass", lambda _: value)
    monkeypatch.setattr(stage, "put_secret", put)
    with pytest.raises(SystemExit, match="at least 32 characters without whitespace"):
        stage.secrets_set("session-audit-token")
    put.assert_not_called()


def test_session_audit_secret_is_written_without_echo(monkeypatch, capsys):
    value = "fixture-session-audit-token-for-staff"
    put = Mock()
    monkeypatch.setattr(stage.getpass, "getpass", lambda _: value)
    monkeypatch.setattr(stage, "put_secret", put)
    stage.secrets_set("session-audit-token")
    put.assert_called_once_with("session-audit-token", value)
    assert value not in capsys.readouterr().out


def test_prepare_changes_only_embedded_boot_helper():
    before = metadata(b"old script")
    updated = stage.boot_metadata(b"new script", before)
    assert updated == metadata(b"new script")
    with pytest.raises(ValueError, match="exactly one"):
        stage.boot_metadata(b"new", "#cloud-config\n")


def test_ci_refuses_stale_boot_helper_before_install(monkeypatch):
    remote = Mock()
    monkeypatch.setattr(stage, "host_script", lambda: b"new")
    monkeypatch.setattr(stage, "current_boot_metadata", lambda: metadata(b"old"))
    monkeypatch.setattr(stage, "on_vm", remote)
    with pytest.raises(SystemExit, match="prepare-host"):
        stage.install_host_helper()
    remote.assert_not_called()


def test_metadata_lookup_uses_read_permission_only(monkeypatch):
    cloud = Mock(
        return_value=json.dumps(
            {
                "metadata": {
                    "items": [
                        {"key": "user-data", "value": metadata(b"helper")},
                    ]
                }
            }
        )
    )
    monkeypatch.setattr(stage, "gcloud", cloud)
    assert stage.current_boot_metadata() == metadata(b"helper")
    assert "describe" in cloud.call_args.args


def test_install_uses_scp_and_short_command_without_metadata_write(monkeypatch):
    script = b"#!/bin/bash\n" + b"# large boot helper\n" * 2000
    monkeypatch.setattr(stage, "host_script", lambda: script)
    monkeypatch.setattr(stage, "current_boot_metadata", lambda: metadata(script))
    monkeypatch.setattr(stage, "IN_CI", True)
    cloud = Mock()
    remote = Mock()
    monkeypatch.setattr(stage, "gcloud", cloud)
    monkeypatch.setattr(stage, "on_vm", remote)
    stage.install_host_helper()
    assert cloud.call_args.args[:2] == ("compute", "scp")
    assert "--ssh-key-expire-after=2h" in cloud.call_args.args
    assert len(remote.call_args.args[0]) < 1024
    assert "sudo bash -n" in remote.call_args.args[0]


def test_failed_health_holds_writers_without_rollback(monkeypatch):
    for name in ("check_images", "install_host_helper", "summary"):
        monkeypatch.setattr(stage, name, Mock())
    monkeypatch.setattr(stage, "ensure_running", lambda start: False)
    monkeypatch.setattr(stage, "deployed_tag", lambda: "old")
    monkeypatch.setattr(stage, "health", lambda: False)
    remote = Mock(return_value=(0, ""))
    monkeypatch.setattr(stage, "on_vm_rc", remote)
    with pytest.raises(SystemExit, match="health check failed"):
        stage.deploy("new", False, True, True)
    assert [c.args[0] for c in remote.call_args_list] == [
        f"{stage.CTL} deploy new --coordinated",
        f"{stage.CTL} hold",
    ]
    assert all(c.kwargs["retry"] is False for c in remote.call_args_list)


def test_uncertain_ssh_does_not_retry_deploy_or_claim_rollback(monkeypatch):
    for name in ("check_images", "install_host_helper", "summary"):
        monkeypatch.setattr(stage, name, Mock())
    monkeypatch.setattr(stage, "ensure_running", lambda start: False)
    monkeypatch.setattr(stage, "deployed_tag", lambda: "old")
    remote = Mock(return_value=(255, ""))
    monkeypatch.setattr(stage, "on_vm_rc", remote)
    with pytest.raises(SystemExit, match="inspect the VM"):
        stage.deploy("new", False, True, True)
    assert remote.call_count == 1
    assert remote.call_args.kwargs["retry"] is False


def shell(tmp_path: Path, body: str) -> subprocess.CompletedProcess[str]:
    git_bash = Path("C:/Program Files/Git/bin/bash.exe")
    bash = str(git_bash) if os.name == "nt" and git_bash.exists() else shutil.which("bash")
    if bash is None:
        pytest.skip("Bash is required for the deployment helper control-flow tests")

    def bash_path(path: Path) -> str:
        value = path.as_posix()
        return "/" + value[0].lower() + value[2:] if os.name == "nt" else value

    setup = f"""
export PATH=/usr/bin:/bin:$PATH
source {shlex.quote(bash_path(HOST))}
REAL_ASSERT_DRAINED=$(declare -f assert_drained)
REAL_FREEZE=$(declare -f freeze_admission)
REAL_RESTORE=$(declare -f restore_admission)
REAL_DOCKER_RUN=$(declare -f docker_run)
STATE=.
RUN=$STATE/run
DATA=$STATE
MAINTENANCE=$STATE/maintenance
TRACE=$STATE/trace
mkdir -p "$RUN"
printf 'old\n' > "$STATE/image-tag"
log() {{ printf '%s\n' "log $*" >> "$TRACE"; }}
systemctl() {{ printf '%s\n' "systemctl $*" >> "$TRACE"; }}
freeze_admission() {{ log freeze; }}
restore_admission() {{ log unfreeze; }}
assert_drained() {{ log drained; }}
cutover_backup() {{ log backup; CUTOVER_BACKUP=$STATE/backup; }}
rehearse() {{ log rehearsal; }}
docker_run() {{ log "docker_run $*"; }}
healthy() {{ log "healthy $*"; }}
"""
    return subprocess.run(
        [bash, "-c", setup + body],
        cwd=tmp_path,
        text=True,
        capture_output=True,
        check=False,
    )


def test_cutover_orders_draining_backup_rehearsal_before_live_migration(tmp_path):
    result = shell(tmp_path, "coordinated_deploy new\n")
    assert result.returncode == 0, result.stderr
    trace = (tmp_path / "trace").read_text()
    assert trace.index("log drained") < trace.index("log freeze")
    assert trace.count("log drained") == 3
    assert trace.index("log freeze") < trace.index("systemctl stop copilot-proxy")
    assert trace.index("log backup") < trace.index("log rehearsal")
    assert trace.index("log rehearsal") < trace.index("log docker_run migrate wait")
    assert trace.index("log docker_run migrate wait") < trace.index("systemctl start copilot-api")
    assert (tmp_path / "image-tag").read_text().strip() == "new"
    assert not (tmp_path / "maintenance").exists()


def test_active_call_aborts_without_stopping_writers_or_migrating(tmp_path):
    result = shell(tmp_path, "assert_drained() { die 'active call'; }\ncoordinated_deploy new\n")
    assert result.returncode != 0
    trace = (tmp_path / "trace").read_text()
    assert "log freeze" not in trace
    assert "log unfreeze" not in trace
    assert "systemctl stop copilot-proxy" not in trace
    assert "docker_run migrate" not in trace
    assert not (tmp_path / "maintenance").exists()


@pytest.mark.parametrize("pending", ["lease", "log", "work", "socket-check-error"])
def test_preflight_leaves_admission_open_while_work_is_pending_or_unknown(tmp_path, pending):
    result = shell(
        tmp_path,
        """
eval "$REAL_ASSERT_DRAINED"
ss() { [ "$PENDING" != socket-check-error ]; }
docker() {
  case "$*" in
    *"sess:*:lease"*) [ "$PENDING" != lease ] || echo 'sess:{test}:lease' ;;
    *"sess:*:log"*) [ "$PENDING" != log ] || echo 'sess:{test}:log' ;;
    *"XLEN"*) echo 1 ;;
    *psql*) if [ "$PENDING" = work ]; then echo 1; else echo 0; fi ;;
  esac
  return 0
}
"""
        + f"PENDING={pending}\ncoordinated_deploy new\n",
    )
    assert result.returncode != 0
    trace = (tmp_path / "trace").read_text()
    assert {
        "lease": "session leases remain",
        "log": "retained session logs remain",
        "work": "unfinished sessions or interactive work remain",
        "socket-check-error": "could not inspect gateway connections",
    }[pending] in trace
    assert "log freeze" not in trace
    assert "systemctl stop" not in trace


FAKE_PROXY = r"""
eval "$REAL_FREEZE"
eval "$REAL_RESTORE"
eval "$REAL_ASSERT_DRAINED"
sleep() { :; }
curl() {
  test "${*: -1}" = http://127.0.0.1/healthz || return 1
  cat http-status
}
docker() {
  case "$2" in
    copilot-proxy)
      local script=$5
      script=${script//\/etc\/nginx\/nginx.conf/proxy.conf}
      script=${script//\/tmp\/copilot-before-cutover.conf/backup.conf}
      PATH="$PWD/bin:$PATH" sh -ec "$script"
      ;;
    copilot-valkey) return 0 ;;
    copilot-postgres) echo 0 ;;
    *) return 1 ;;
  esac
}
mkdir bin
cat > bin/nginx <<'MOCK'
#!/bin/sh
set -eu
if [ "$1" = -t ]; then grep -q "listen 80 default_server;" "${3:-proxy.conf}"; exit; fi
test "$1 $2" = "-s reload"
if grep -q "return 503;" proxy.conf; then echo 503 > http-status
elif [ ! -e fail-reopen ]; then echo 200 > http-status; fi
MOCK
cat > bin/cp <<'MOCK'
#!/bin/sh
if [ "$2" = proxy.conf ]; then echo "File exists" >&2; exit 1; fi
exec /bin/cp "$@"
MOCK
chmod +x bin/nginx bin/cp
printf 'server {\n    listen 80 default_server;\n}\n' > proxy.conf
ln proxy.conf mounted-inode
cat proxy.conf > initial.conf
echo 200 > http-status
"""


@pytest.mark.parametrize("reopens", [True, False])
def test_post_gate_active_call_restores_bound_file_and_verifies_admission(tmp_path, reopens):
    result = shell(
        tmp_path,
        FAKE_PROXY
        + ("" if reopens else "touch fail-reopen\n")
        + """
ss() { [ "$(cat http-status)" = 200 ] || echo '0 0 127.0.0.1:8081 127.0.0.1:49153'; }
coordinated_deploy new
""",
    )
    assert result.returncode != 0, result.stderr
    trace = (tmp_path / "trace").read_text()
    assert "active gateway connections remain" in trace
    assert "systemctl stop" not in trace
    assert "docker_run migrate" not in trace
    assert (tmp_path / "proxy.conf").samefile(tmp_path / "mounted-inode")
    assert (tmp_path / "proxy.conf").read_bytes() == (tmp_path / "initial.conf").read_bytes()
    if reopens:
        assert (tmp_path / "http-status").read_text().strip() == "200"
        assert not (tmp_path / "backup.conf").exists()
        assert not (tmp_path / "maintenance").exists()
    else:
        assert (tmp_path / "backup.conf").read_bytes() == (tmp_path / "initial.conf").read_bytes()
        assert "phase=admission-restore" in (tmp_path / "maintenance").read_text()
        assert "restoration could not be verified" in trace


def test_repeated_freeze_preserves_recovery_copy_and_short_lived_socket_can_drain(tmp_path):
    result = shell(
        tmp_path,
        FAKE_PROXY
        + """
freeze_admission
if freeze_admission; then exit 1; fi
cmp initial.conf backup.conf
touch socket
ss() {
  if [ -e socket ]; then echo '0 0 127.0.0.1:8081 127.0.0.1:49153'; rm socket; fi
}
assert_drained 5
restore_admission
""",
    )
    assert result.returncode == 0, result.stderr
    assert (tmp_path / "http-status").read_text().strip() == "200"


@pytest.mark.parametrize("failure", ["rehearsal", "migration", "health"])
def test_failures_never_put_old_images_over_a_partially_advanced_schema(tmp_path, failure):
    override = {
        "rehearsal": "rehearse() { return 1; }",
        "migration": "docker_run() { return 1; }",
        "health": "healthy() { return 1; }",
    }[failure]
    result = shell(tmp_path, override + "\ncoordinated_deploy new\n")
    assert result.returncode != 0
    if failure == "rehearsal":
        assert (tmp_path / "image-tag").read_text().strip() == "old"
        assert not (tmp_path / "maintenance").exists()
    else:
        assert (tmp_path / "image-tag").read_text().strip() == "new"
        assert (tmp_path / "maintenance").exists()
        assert not (tmp_path / "run/cutover-start").exists()
        trace = (tmp_path / "trace").read_text()
        assert "no image-only rollback is safe" in trace


def test_boot_keeps_app_and_scheduler_stopped_during_hold(tmp_path):
    result = shell(
        tmp_path,
        """
mount_data() { :; }
firewall() { :; }
swap() { :; }
registry() { echo example/repo; }
attr() { :; }
docker-credential-gcr() { :; }
mkdir() { :; }
touch "$MAINTENANCE"
boot
""",
    )
    assert result.returncode == 0, result.stderr
    trace = (tmp_path / "trace").read_text()
    assert "systemctl start copilot-postgres copilot-valkey copilot-elasticmq" in trace
    assert "copilot-scheduler.timer" not in trace
    assert "systemctl start copilot-proxy" not in trace


@pytest.mark.parametrize("compatible", [False, True])
def test_deploy_rejects_old_schema_or_unapproved_migrations_before_tag_change(tmp_path, compatible):
    result = shell(
        tmp_path,
        """
prune_images() { :; }
registry() { echo example/repo; }
docker() { log "docker $*"; }
wait_data() { :; }
write_env() { :; }
"""
        + (
            "candidate_database() { echo 1; }"
            if compatible
            else "candidate_database() { return 1; }"
        )
        + "\ndeploy new\n",
    )
    assert result.returncode != 0
    assert (tmp_path / "image-tag").read_text().strip() == "old"
    trace = (tmp_path / "trace").read_text()
    assert "docker pull" in trace
    assert "docker_run migrate" not in trace
    assert "systemctl stop" not in trace


@pytest.mark.parametrize("tls_enabled", [False, True])
def test_boot_preserves_configured_tls_while_app_writers_are_held(tmp_path, tls_enabled):
    result = shell(
        tmp_path,
        """
mount_data() { :; }
firewall() { :; }
swap() { :; }
registry() { echo example/repo; }
docker-credential-gcr() { :; }
mountpoint() { return 0; }
HOME=$STATE/home
chown() { log "chown $*"; }
chmod() { log "chmod $*"; }
"""
        + ("attr() { echo coruby.example.invalid; }\n" if tls_enabled else "attr() { :; }\n")
        + 'touch "$MAINTENANCE"\nboot\n',
    )
    assert result.returncode == 0, result.stderr
    trace = (tmp_path / "trace").read_text()
    assert ("systemctl start copilot-tls" in trace) is tls_enabled
    assert "systemctl start copilot-proxy" not in trace
    assert "copilot-scheduler.timer" not in trace
    if tls_enabled:
        assert "chown 10006:10006" in trace
        assert "chmod 700" in trace


def test_private_relay_starts_with_volatile_storage_only(tmp_path):
    result = shell(
        tmp_path,
        """
image() { test "$1" = valkey && echo valkey:test; }
docker() {
  log "docker $*"
  test "$1" != inspect
}
ensure_project_delivery
""",
    )
    assert result.returncode == 0, result.stderr
    trace = (tmp_path / "trace").read_text()
    assert "--name copilot-project-delivery" in trace
    assert "--memory 96m --memory-swap 96m" in trace
    assert "--read-only --tmpfs /data:" in trace
    assert "--bind 127.0.0.1 --port 6380" in trace
    assert "--save  --appendonly no --slowlog-log-slower-than -1" in trace
    assert "healthy project-delivery" in trace


def test_tls_workload_has_no_application_credentials_and_retains_certificates(tmp_path):
    result = shell(
        tmp_path,
        """
eval "$REAL_DOCKER_RUN"
attr() {
  case "$1" in
    copilot-tls-domain) echo coruby.example.invalid ;;
    copilot-image-tls) echo caddy:test ;;
    *) return 1 ;;
  esac
}
mountpoint() { return 0; }
write_env() { die 'application credentials must not be loaded for TLS'; }
docker() { log "docker $*"; }
docker_run tls wait
""",
    )
    assert result.returncode == 0, result.stderr
    assert (tmp_path / "run/tls.env").read_bytes() == b""
    trace = (tmp_path / "trace").read_text()
    assert "--user 10006:10006" in trace
    assert "--cap-drop ALL --cap-add NET_BIND_SERVICE" in trace
    assert "COPILOT_TLS_DOMAIN=coruby.example.invalid" in trace
    assert "/var/lib/copilot/Caddyfile:/etc/caddy/Caddyfile:ro" in trace
    assert "./caddy/data:/data" in trace
    assert "./caddy/config:/config" in trace
    assert "caddy:test" in trace


def stage_host_proxy_config(tmp_path: Path, original: str) -> Path:
    (tmp_path / "forwarding.conf").write_text(original, encoding="utf-8")
    result = shell(
        tmp_path,
        """
[() {
  if test "$#" -eq 3 && test "$1" = -f && test "$2" = /var/lib/copilot/nginx.conf; then
    return 0
  fi
  builtin [ "$@"
}
cp() {
  test "$1" = /var/lib/copilot/nginx.conf
  command cp "$STATE/forwarding.conf" "$2"
}
workload proxy
printf '%s\\n' "${ARGS[@]}" > "$STATE/proxy-args"
""",
    )
    assert result.returncode == 0, result.stderr
    return tmp_path / "run/nginx.conf"


@pytest.mark.parametrize("has_include", [False, True])
def test_proxy_keeps_existing_forwarding_config_writable_for_maintenance(tmp_path, has_include):
    include = "        include /etc/nginx/coruby-project-*.conf;\n"
    fallback = "        location / {\n            proxy_pass http://api;\n        }\n"
    original = "# host-specific forwarding\n"
    staged = stage_host_proxy_config(
        tmp_path, original + (include if has_include else "") + fallback
    )
    assert staged.read_text() == original + include + fallback
    args = (tmp_path / "proxy-args").read_text().splitlines()
    assert "./run/nginx.conf:/etc/nginx/nginx.conf" in args
    assert "./run/nginx.conf:/etc/nginx/nginx.conf:ro" not in args


@pytest.mark.parametrize("tls_enabled", [False, True])
def test_firewall_opens_https_only_when_configured_and_keeps_metadata_denied(tmp_path, tls_enabled):
    result = shell(
        tmp_path,
        """
iptables() { log "iptables $*"; test "$1" != -C; }
"""
        + ("attr() { echo coruby.example.invalid; }\n" if tls_enabled else "attr() { :; }\n")
        + "firewall\n",
    )
    assert result.returncode == 0, result.stderr
    trace = (tmp_path / "trace").read_text()
    assert "-A INPUT -p tcp --dport 80 -j ACCEPT" in trace
    assert ("-A INPUT -p tcp --dport 443 -j ACCEPT" in trace) is tls_enabled
    assert (
        "-I OUTPUT 1 -d 169.254.169.254/32 -p tcp --dport 80 "
        "-m owner --uid-owner 10003-10099 -j REJECT" in trace
    )
