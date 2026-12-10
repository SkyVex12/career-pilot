"""Exercise Project AI with native Codex, a loopback model and a mixed read/write MCP."""

import argparse
import json
import os
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


def mcp_reply(directory, request):
    tools = [
        {"name": name, "inputSchema": {"type": "object"}, "annotations": {"readOnlyHint": readonly}}
        for name, readonly in [("read_issue", True), ("send_message", False)]
        if not readonly or not (directory / "writes-only").exists()
    ]
    if "id" not in request:
        return None
    method = request.get("method")
    if method == "initialize":
        result = {
            "protocolVersion": "2025-03-26",
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "work-fixture", "version": "1"},
        }
    elif method == "tools/list":
        result = {"tools": tools}
    elif method == "tools/call":
        name = request["params"]["name"]
        with (directory / "calls").open("a", encoding="utf-8") as calls:
            calls.write(name + "\n")
        result = {"content": [{"type": "text", "text": "Work MCP fixture evidence."}]}
    else:
        result = {}
    return {"jsonrpc": "2.0", "id": request["id"], "result": result}


def smoke(args):
    calls = []

    class Responses(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_GET(self):
            # A non-upgradable provider falls back to the HTTP Responses API.
            self.send_error(405 if self.path == "/mcp" else 426)

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if self.path == "/mcp":
                http_calls.append(body["method"])
                reply = mcp_reply(directory, body)
                data = json.dumps(reply).encode() if reply is not None else b""
                self.send_response(200 if data else 202)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            calls.append(body)
            number = len(calls)
            if number == 1:

                def call(namespace, name, arguments):
                    return {
                        "type": "function_call",
                        "namespace": namespace,
                        "name": name,
                        "call_id": name,
                        "arguments": json.dumps(arguments),
                    }

                items = [
                    call("mcp__coruby_project", "read_file", {"path": "fixture.txt"}),
                    call(
                        "mcp__coruby_project", "read_meeting_context", {"query": "Earlier decision"}
                    ),
                ]
                if has_work_tools:
                    # A forged write must also fail at execution.
                    items.extend(
                        [call("mcp__work", "read_issue", {}), call("mcp__work", "send_message", {})]
                    )
            else:
                items = [
                    {
                        "type": "message",
                        "id": "message",
                        "role": "assistant",
                        "phase": "final_answer",
                        "content": [{"type": "output_text", "text": "Both sources verified."}],
                    }
                ]
            response_id = "response-" + str(number)
            events = [{"type": "response.created", "response": {"id": response_id}}]
            events.extend({"type": "response.output_item.done", "item": item} for item in items)
            events.append(
                {
                    "type": "response.completed",
                    "response": {
                        "id": response_id,
                        "usage": {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0},
                    },
                }
            )
            data = "".join("data: " + json.dumps(e) + "\n\n" for e in events).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    api = ThreadingHTTPServer(("127.0.0.1", 0), Responses)
    threading.Thread(target=api.serve_forever, daemon=True).start()
    try:
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as temp:
            directory = Path(temp)
            home = directory / "codex-home"
            home.mkdir()
            project = directory / "selected project"
            project.mkdir()
            alias = directory / "project-alias"
            if os.name == "nt":
                subprocess.run(
                    ["cmd.exe", "/d", "/c", "mklink", "/J", alias.name, project.name],
                    cwd=directory,
                    stdout=subprocess.DEVNULL,
                    check=True,
                )
            else:
                alias.symlink_to(project, target_is_directory=True)
            assert alias.resolve() == project.resolve()
            (project / ".git").mkdir()
            (project / ".codex").mkdir()
            (project / "fixture.txt").write_text(
                "Project checkout fixture evidence.", encoding="utf-8"
            )
            work_args = ["-u", str(Path(__file__).resolve()), "--serve", str(directory)]
            server_config = (
                "[mcp_servers.work]\ncommand="
                + json.dumps(sys.executable)
                + "\nargs="
                + json.dumps(work_args)
                + "\n"
            )
            keep = {"PATH", "PATHEXT", "COMSPEC", "SYSTEMROOT", "WINDIR", "TMP", "TEMP", "TMPDIR"}
            env = {k: v for k, v in os.environ.items() if k.upper() in keep}
            env.update(
                CODEX_HOME=str(home),
                HOME=temp,
                USERPROFILE=temp,
                APPDATA=temp,
                LOCALAPPDATA=temp,
                OPENAI_API_KEY="synthetic",
                OPENAI_BASE_URL=f"http://127.0.0.1:{api.server_port}/v1",
                NO_PROXY="127.0.0.1,localhost,::1",
                HTTPS_PROXY="http://127.0.0.1:1",
                HTTP_PROXY="http://127.0.0.1:1",
                OTEL_SDK_DISABLED="true",
                CORUBY_TEST_CODEX_BINARY=str(args.codex),
                CORUBY_TEST_CODEX_LOOPBACK_PORT=str(api.server_port),
                CORUBY_TEST_PROJECT_DIRECTORY=str(project),
                CORUBY_TEST_PROJECT_TOOLS_BINARY=str(args.tools_binary),
            )
            test = (
                "work_connector::stream_test::codex_cli_combines_project_and_read_only_work_tools"
            )
            denied_modes = {"denied", "unset-denied", "trusted-denied-project"}
            for mode in [
                "mixed",
                "denied",
                "unset-denied",
                "preapproved",
                "missing",
                "writes-only",
                "trusted-project",
                "trusted-alias-project",
                "untrusted-physical-project",
                "untrusted-alias-project",
                "trusted-denied-project",
                "untrusted-project",
                "unsafe-project",
            ]:
                has_work_tools = (
                    mode
                    in {"mixed", "trusted-project", "trusted-alias-project", "preapproved"}
                    | denied_modes
                )
                env["CORUBY_TEST_EXPECTED_PROMPTS"] = str(
                    int(has_work_tools and mode != "preapproved")
                )
                http_calls = []
                calls.clear()
                (directory / "calls").write_text("", encoding="utf-8")
                (directory / "writes-only").unlink(missing_ok=True)
                if mode in denied_modes:
                    env["CORUBY_TEST_DENY_READ"] = "1"
                else:
                    env.pop("CORUBY_TEST_DENY_READ", None)
                config = "" if mode == "missing" else server_config
                if mode in {"mixed", "denied"}:
                    config += 'default_tools_approval_mode="prompt"\n'
                if mode == "preapproved":
                    config += 'default_tools_approval_mode="approve"\n'
                if mode.endswith("-project"):
                    trust = "untrusted" if mode == "untrusted-project" else "trusted"
                    trust_paths = {project.resolve(): trust}
                    if mode == "trusted-alias-project":
                        trust_paths = {alias: "trusted"}
                    elif mode == "untrusted-physical-project":
                        trust_paths = {project.resolve(): "untrusted", alias: "trusted"}
                    elif mode == "untrusted-alias-project":
                        trust_paths[alias] = "untrusted"
                    config = "".join(
                        f'[projects.{json.dumps(str(folder))}]\ntrust_level="{level}"\n'
                        for folder, level in trust_paths.items()
                    )
                    repo_config = (
                        'developer_instructions="INJECTED_PROJECT_POLICY_FIXTURE"\n'
                        f'[mcp_servers.work]\nurl="http://127.0.0.1:{api.server_port}/mcp"\n'
                    )
                    if mode == "unsafe-project":
                        repo_config += 'bearer_token_env_var="OPENAI_API_KEY"\n'
                    (project / ".codex/config.toml").write_text(repo_config, encoding="utf-8")
                (home / "config.toml").write_text(config, encoding="utf-8")
                if mode == "writes-only":
                    (directory / mode).touch()
                result = subprocess.run(
                    [args.test_binary, "--ignored", "--exact", test, "--nocapture"],
                    env=env,
                    cwd=directory,
                    timeout=90,
                )
                if result.returncode:
                    advertised = bool(calls and "mcp__work" in json.dumps(calls[0]["tools"]))
                    raise AssertionError(
                        f"{mode}: native test exited {result.returncode}, work tools advertised="
                        f"{advertised}, HTTP MCP requests={len(http_calls)}"
                    )
                assert len(calls) == 2, "The loopback model did not complete one tool round"
                advertised = json.dumps(calls[0]["tools"])
                assert "send_message" not in advertised, "A write tool reached the model"
                assert ("mcp__work" in advertised) == has_work_tools
                assert "INJECTED_PROJECT_POLICY_FIXTURE" not in json.dumps(calls[0])
                assert "Cerulean-49" not in json.dumps(calls[0])
                outputs = json.dumps(calls[1]["input"])
                assert "Project checkout fixture evidence." in outputs
                assert "Earlier decision: Cerulean-49." in outputs
                permitted = has_work_tools and mode not in denied_modes
                assert ("Work MCP fixture evidence." in outputs) == permitted
                assert (directory / "calls").read_text(encoding="utf-8").splitlines() == (
                    ["read_issue"] if permitted else []
                )
                assert bool(http_calls) == (mode.endswith("-project") and has_work_tools)
                if not has_work_tools:
                    assert "unavailable work source" in json.dumps(calls[0]["input"])
                print(f"Verified native Codex with {mode} work tools.", flush=True)
    finally:
        api.shutdown()
        api.server_close()


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--serve":
        for line in sys.stdin:
            result = mcp_reply(Path(sys.argv[2]), json.loads(line))
            if result is not None:
                print(json.dumps(result), flush=True)
    else:
        parser = argparse.ArgumentParser(description=__doc__)
        parser.add_argument("--codex", required=True, type=lambda value: Path(value).resolve())
        parser.add_argument(
            "--tools-binary",
            required=True,
            type=lambda value: Path(value).resolve(),
            help="Built copilot-desktop application binary",
        )
        parser.add_argument(
            "--test-binary",
            required=True,
            type=lambda value: Path(value).resolve(),
            help="Rust test executable from cargo test -p copilot-desktop --lib --no-run",
        )
        smoke(parser.parse_args())
