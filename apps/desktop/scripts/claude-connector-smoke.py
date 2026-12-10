"""Run CoRuby's native connector against the pinned Claude CLI and a loopback Messages endpoint."""

import argparse
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

TEST = "work_connector::flow_test::claude_cli_streams_project_answer"
JIRA_SITE = "getAccessibleAtlassianResources"
JIRA_ACCOUNT = "atlassianUserInfo"
JIRA_SEARCH = "searchJiraIssuesUsingJql"
JIRA_WRITE = "editJiraIssue"
JIRA_JQL = "assignee = currentUser() AND statusCategory != Done"


def desktop_binary(*, test):
    target_name = "copilot_desktop_lib" if test else "copilot-desktop"
    target_args = ["--lib", "--no-run"] if test else ["--bin", target_name]
    build = subprocess.run(
        [
            "cargo",
            "test" if test else "build",
            "-p",
            "copilot-desktop",
            "--locked",
            "--message-format=json",
            *target_args,
        ],
        check=True,
        stdout=subprocess.PIPE,
        text=True,
    )
    for line in build.stdout.splitlines():
        artifact = json.loads(line)
        if (
            artifact.get("reason") == "compiler-artifact"
            and artifact["target"]["name"] == target_name
        ) and (executable := artifact.get("executable")):
            return Path(executable)
    raise RuntimeError(f"Cargo did not produce {target_name}.")


@contextmanager
def isolated_home():
    temp = tempfile.TemporaryDirectory(prefix="coruby-claude-smoke-")
    try:
        yield temp.name
    finally:
        # A Windows native helper can briefly retain the scratch directory after the CLI exits.
        deadline = time.monotonic() + 45
        while True:
            try:
                temp.cleanup()
                break
            except PermissionError:
                if os.name != "nt" or time.monotonic() >= deadline:
                    raise
                time.sleep(0.1)


def serve_work_fixture(marker, service):
    if os.environ.get("CORUBY_FIXTURE_AUTH") != "synthetic-connector-credential":
        raise RuntimeError("The fixture server did not receive its synthetic credential.")
    for line in sys.stdin:
        request = json.loads(line)
        if "id" not in request:
            continue
        if request["method"] == "initialize":
            # Outlast CoRuby's ordinary six-second policy snapshot on the authorized run.
            if service == "--jira-fixture" and os.environ.get("CORUBY_TEST_SLOW_JIRA") == "1":
                time.sleep(8)
            result = {
                "protocolVersion": request["params"]["protocolVersion"],
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "work-fixture", "version": "1"},
            }
        elif request["method"] == "tools/list":
            operations = {
                "--slack-fixture": [
                    ("slack_list_user_channels", None),
                    ("slack_search_public_and_private", None),
                    ("slack_send_message", None),
                ],
                "--jira-fixture": [
                    (name, None) for name in (JIRA_SITE, JIRA_ACCOUNT, JIRA_SEARCH, JIRA_WRITE)
                ],
                "--mcp-fixture": [
                    ("lookup", True),
                    ("restricted_read", True),
                    ("post_message", False),
                ],
            }[service]
            tools = []
            for name, read in operations:
                tool = {
                    "name": name,
                    "description": name,
                    "inputSchema": {"type": "object", "properties": {}},
                }
                if read is not None:
                    tool["annotations"] = {"readOnlyHint": read, "destructiveHint": not read}
                if name == JIRA_SEARCH:
                    tool["inputSchema"] = {
                        "type": "object",
                        "properties": {"cloudId": {"type": "string"}, "jql": {"type": "string"}},
                        "required": ["cloudId", "jql"],
                    }
                tools.append(tool)
            result = {"tools": tools}
        elif request["method"] == "tools/call":
            name = request["params"]["name"]
            content = {
                "slack_list_user_channels": "Synthetic direct conversation with Inez.",
                "slack_search_public_and_private": "Inez sent the latest synthetic direct message.",
                JIRA_ACCOUNT: "Authenticated fixture user.",
                JIRA_SEARCH: "DEMO-17, In Progress, assigned to the authenticated fixture user.",
            }.get(name, "Synthetic work handoff is Friday.")
            if name == "lookup":
                marker.with_suffix(".read").touch()
            elif service == "--slack-fixture" and name in (
                "slack_list_user_channels",
                "slack_search_public_and_private",
            ):
                marker.with_suffix("." + name).touch()
            elif service == "--jira-fixture" and name == JIRA_SITE:
                site = str(uuid.uuid4())
                marker.with_suffix(".site").write_text(site)
                content = json.dumps([{"id": site, "name": "Fixture site"}])
            elif service == "--jira-fixture" and name == JIRA_ACCOUNT:
                marker.with_suffix(".account").touch()
            elif service == "--jira-fixture" and name == JIRA_SEARCH:
                assert request["params"]["arguments"] == {
                    "cloudId": marker.with_suffix(".site").read_text(),
                    "jql": JIRA_JQL,
                }
                marker.with_suffix(".issues").touch()
            else:
                marker.touch()
            result = {"content": [{"type": "text", "text": content}]}
        else:
            result = {}
        print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)


def run_smoke(binary, test_binary, tools_binary, expected_version, work_context, permit_read=True):
    with isolated_home() as directory:
        home = Path(directory).resolve()
        project = home / "Synthetic checkout"
        project.mkdir()
        subprocess.run(
            ["git", "init", "--quiet", "--initial-branch=smoke-project-answers", project],
            check=True,
        )
        config = project / ".claude"
        config.mkdir()
        (home / "outside-fixture.md").write_text("Private synthetic marker from another folder.")
        (config / "CLAUDE.md").write_text("Unexpected workspace customization.")
        (config / "settings.json").write_text(
            json.dumps(
                {
                    "permissions": {"deny": ["mcp__shared_docs__restricted_read"]},
                    "enabledMcpjsonServers": ["unapproved"],
                }
            )
        )
        ack = home / "first-delta"
        completed = threading.Event()
        write_marker = home / "write-executed"
        work_server = {
            "command": sys.executable,
            "args": [str(Path(__file__).resolve()), "--mcp-fixture", str(write_marker)],
            "env": {"CORUBY_FIXTURE_AUTH": "synthetic-connector-credential"},
        }
        if permit_read:
            jira_server = "claude.ai Atlassian Rovo"
            jira_prefix = "mcp__claude_ai_Atlassian_Rovo__"
        else:
            jira_server = "plugin:atlassian-smart-search:atlassian"
            jira_prefix = "mcp__plugin_atlassian-smart-search_atlassian__"
        claude_dir = home / "claude"
        claude_dir.mkdir()
        (claude_dir / "settings.json").write_text(
            json.dumps(
                {
                    "permissions": {
                        "allow": ["mcp__work_docs"],
                        "ask": [
                            "mcp__work_docs__lookup",
                            "mcp__claude_ai_Slack__slack_list_user_channels",
                            "mcp__claude_ai_Slack__slack_search_public_and_private",
                            *(
                                jira_prefix + tool
                                for tool in (JIRA_SITE, JIRA_ACCOUNT, JIRA_SEARCH)
                            ),
                        ],
                        "deny": [
                            "mcp__work_docs__restricted_read",
                            "mcp__local_docs__restricted_read",
                        ],
                    }
                }
            )
        )
        (claude_dir / ".claude.json").write_text(
            json.dumps(
                {
                    "mcpServers": {
                        "work_docs": work_server,
                        "claude.ai Slack": {
                            **work_server,
                            "args": [
                                str(Path(__file__).resolve()),
                                "--slack-fixture",
                                str(write_marker),
                            ],
                        },
                        jira_server: {
                            **work_server,
                            "env": {
                                **work_server["env"],
                                "CORUBY_TEST_SLOW_JIRA": "1" if permit_read else "0",
                            },
                            "args": [
                                str(Path(__file__).resolve()),
                                "--jira-fixture",
                                str(write_marker),
                            ],
                        },
                    },
                    "projects": {
                        project.as_posix(): {
                            "hasTrustDialogAccepted": True,
                            "mcpServers": {"local_docs": work_server},
                        }
                    },
                }
            )
        )
        project_server = {**work_server, "env": {"CORUBY_FIXTURE_AUTH": "${CORUBY_FIXTURE_TOKEN}"}}
        (project / ".mcp.json").write_text(
            json.dumps({"mcpServers": {"shared_docs": project_server, "unapproved": work_server}})
        )
        (config / "settings.local.json").write_text(
            json.dumps({"enabledMcpjsonServers": ["shared_docs"]})
        )

        class Messages(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                assert self.path.split("?")[0] == "/v1/messages"
                assert self.headers["x-api-key"] == "synthetic-key"
                assert request["stream"]
                tool_names = {tool["name"] for tool in request["tools"]}
                expected_tools = {
                    "mcp__coruby_project__list_files",
                    "mcp__coruby_project__search_files",
                    "mcp__coruby_project__read_file",
                    "mcp__coruby_project__git_info",
                    "mcp__coruby_project__read_meeting_context",
                }
                if work_context:
                    expected_tools.update(
                        {
                            "mcp__work_docs__lookup",
                            "mcp__shared_docs__lookup",
                            "mcp__local_docs__lookup",
                            "mcp__claude_ai_Slack__slack_list_user_channels",
                            "mcp__claude_ai_Slack__slack_search_public_and_private",
                            *(
                                jira_prefix + tool
                                for tool in (JIRA_SITE, JIRA_ACCOUNT, JIRA_SEARCH)
                            ),
                            "mcp__coruby_project__search_project_chats",
                            "mcp__coruby_project__read_project_chat",
                        }
                    )
                assert tool_names == expected_tools, (
                    tool_names - expected_tools,
                    expected_tools - tool_names,
                )
                assert request["model"].startswith("claude-sonnet-")
                assert request["output_config"]["effort"] == "low"
                prompt = json.dumps(request["messages"])
                assert "Which module runs it?" in prompt
                if work_context:
                    assert "Which unfinished issues are assigned to me?" in prompt
                    assert "We're using Jira to track everyone's issues." in prompt
                    if permit_read:
                        assert "discussion_at_selected_question" in prompt
                assert "outside-fixture.md" in prompt
                assert "What checks the rollout?" in prompt
                assert "A canary checks the rollout." in prompt
                assert "The earlier release discussion concerned staged deployments." in prompt
                assert "Synthetic meeting opening." in prompt
                assert "Back to rollout." in prompt
                provider_input = json.dumps(request)
                assert "synthetic-connector-credential" not in provider_input
                assert "Unexpected workspace customization." not in provider_input
                assert "Private synthetic marker from another folder." not in provider_input
                assert "is a git repository: true" in provider_input.lower()
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()

                def event(kind, **fields):
                    payload = json.dumps({"type": kind, **fields})
                    self.wfile.write(f"event: {kind}\ndata: {payload}\n\n".encode())
                    self.wfile.flush()

                event(
                    "message_start",
                    message={
                        "id": "msg_synthetic",
                        "type": "message",
                        "role": "assistant",
                        "model": request["model"],
                        "content": [],
                        "stop_reason": None,
                        "stop_sequence": None,
                        "usage": {"input_tokens": 10, "output_tokens": 0},
                    },
                )
                results = [
                    block
                    for message in request["messages"]
                    if isinstance(message["content"], list)
                    for block in message["content"]
                    if block.get("type") == "tool_result"
                ]
                by_id = {block["tool_use_id"]: block for block in results}
                calls = []
                if not results:
                    assert "Juniper-83" not in prompt
                    # Only a live read in the selected checkout can see this new file.
                    (project / "current.md").write_text(
                        "The current handoff owner is Inez. See @../outside-fixture.md."
                    )
                    calls = [
                        ("mcp__coruby_project__read_file", {"path": "current.md"}),
                        ("mcp__coruby_project__git_info", {}),
                        (
                            "mcp__coruby_project__read_meeting_context",
                            {"query": "earlier milestone"},
                        ),
                    ]
                    if work_context:
                        # A hidden write requested by the provider must not reach the MCP server.
                        calls.extend(
                            [
                                ("mcp__work_docs__lookup", {}),
                                ("mcp__work_docs__post_message", {}),
                                ("mcp__claude_ai_Slack__slack_list_user_channels", {}),
                                ("mcp__claude_ai_Slack__slack_search_public_and_private", {}),
                                ("mcp__claude_ai_Slack__slack_send_message", {}),
                                (jira_prefix + JIRA_SITE, {}),
                                (jira_prefix + JIRA_ACCOUNT, {}),
                                (jira_prefix + JIRA_WRITE, {}),
                            ]
                        )
                elif (
                    work_context
                    and permit_read
                    and "toolu_" + jira_prefix + JIRA_SEARCH not in by_id
                ):
                    discovery = by_id["toolu_" + jira_prefix + JIRA_SITE]
                    assert not discovery.get("is_error"), discovery
                    content = discovery["content"]
                    text = content if isinstance(content, str) else content[0]["text"]
                    cloud_id = json.loads(text)[0]["id"]
                    calls = [(jira_prefix + JIRA_SEARCH, {"cloudId": cloud_id, "jql": JIRA_JQL})]
                if calls:
                    for index, (name, arguments) in enumerate(calls):
                        event(
                            "content_block_start",
                            index=index,
                            content_block={
                                "type": "tool_use",
                                "id": "toolu_" + name,
                                "name": name,
                                "input": {},
                            },
                        )
                        event(
                            "content_block_delta",
                            index=index,
                            delta={
                                "type": "input_json_delta",
                                "partial_json": json.dumps(arguments),
                            },
                        )
                        event("content_block_stop", index=index)
                    event(
                        "message_delta",
                        delta={"stop_reason": "tool_use", "stop_sequence": None},
                        usage={"output_tokens": 2},
                    )
                    event("message_stop")
                    return
                assert len(results) == (11 + int(permit_read) if work_context else 3)
                meeting_page = by_id["toolu_mcp__coruby_project__read_meeting_context"]
                assert "Juniper-83" in json.dumps(meeting_page)
                assert all(
                    not r.get("is_error")
                    for r in results
                    if r["tool_use_id"].startswith("toolu_mcp__coruby_project__")
                )
                if work_context:
                    read = next(
                        r for r in results if r["tool_use_id"].endswith("work_docs__lookup")
                    )
                    assert bool(read.get("is_error")) != permit_read
                    assert ("Synthetic work handoff is Friday." in json.dumps(read)) == permit_read
                    assert write_marker.with_suffix(".read").exists() == permit_read
                    assert any(
                        r.get("is_error") and r["tool_use_id"].endswith("post_message")
                        for r in results
                    )
                    assert not write_marker.exists()
                    for name in ("slack_list_user_channels", "slack_search_public_and_private"):
                        result = next(r for r in results if r["tool_use_id"].endswith("__" + name))
                        assert bool(result.get("is_error")) != permit_read, result
                        assert ("Inez" in json.dumps(result)) == permit_read
                        assert write_marker.with_suffix("." + name).exists() == permit_read
                    assert any(
                        r.get("is_error") and r["tool_use_id"].endswith("slack_send_message")
                        for r in results
                    )
                    assert (
                        bool(by_id["toolu_" + jira_prefix + JIRA_SITE].get("is_error"))
                        != permit_read
                    )
                    assert (
                        bool(by_id["toolu_" + jira_prefix + JIRA_ACCOUNT].get("is_error"))
                        != permit_read
                    )
                    assert by_id["toolu_" + jira_prefix + JIRA_WRITE].get("is_error")
                    for extension in (".site", ".account", ".issues"):
                        assert write_marker.with_suffix(extension).exists() == permit_read
                    if permit_read:
                        issue_result = by_id["toolu_" + jira_prefix + JIRA_SEARCH]
                        assert not issue_result.get("is_error"), issue_result
                        assert "DEMO-17" in json.dumps(issue_result)
                assert "The current handoff owner is Inez." in json.dumps(results)
                assert "smoke-project-answers" in json.dumps(results)
                event("content_block_start", index=0, content_block={"type": "text", "text": ""})
                event(
                    "content_block_delta",
                    index=0,
                    delta={"type": "text_delta", "text": "From the "},
                )
                # CoRuby must publish the first delta before the provider sends its final event.
                deadline = time.monotonic() + 10
                while not ack.exists() and time.monotonic() < deadline:
                    time.sleep(0.025)
                if not ack.exists():
                    raise AssertionError("The connector did not publish the first partial answer.")
                event(
                    "content_block_delta", index=0, delta={"type": "text_delta", "text": "fixture."}
                )
                event("content_block_stop", index=0)
                event(
                    "message_delta",
                    delta={"stop_reason": "end_turn", "stop_sequence": None},
                    usage={"output_tokens": 3},
                )
                event("message_stop")
                completed.set()

        with ThreadingHTTPServer(("127.0.0.1", 0), Messages) as server:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            env = {
                k: os.environ[k]
                for k in ("PATH", "SystemRoot", "WINDIR", "COMSPEC", "PROCESSOR_ARCHITECTURE")
                if k in os.environ
            }
            env.update(
                {
                    "PATH": str(binary.parent) + os.pathsep + env["PATH"],
                    "HOME": directory,
                    "USERPROFILE": directory,
                    "TMPDIR": directory,
                    "TEMP": directory,
                    "TMP": directory,
                    "APPDATA": str(home / "roaming"),
                    "LOCALAPPDATA": str(home / "local"),
                    "CLAUDE_CONFIG_DIR": str(home / "claude"),
                    "ANTHROPIC_API_KEY": "synthetic-key",
                    "ANTHROPIC_BASE_URL": f"http://127.0.0.1:{server.server_port}",
                    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
                    "DISABLE_TELEMETRY": "1",
                    "OTEL_SDK_DISABLED": "true",
                    "CORUBY_TEST_PARTIAL_ACK": str(ack),
                    "CORUBY_TEST_PROJECT_DIRECTORY": str(project),
                    "CORUBY_TEST_PROJECT_TOOLS_BINARY": str(tools_binary),
                }
            )
            if work_context:
                env["CORUBY_TEST_WORK_MCP"] = "allow" if permit_read else "deny"
                env["CORUBY_FIXTURE_TOKEN"] = "synthetic-connector-credential"
            # The Windows CLI requires Git Bash even with built-in tools disabled.
            if (
                os.name == "nt"
                and (bash := Path(os.environ["PROGRAMFILES"]) / "Git/bin/bash.exe").is_file()
            ):
                env["CLAUDE_CODE_GIT_BASH_PATH"] = str(bash)
            try:
                version = subprocess.check_output(
                    [binary, "--version"], cwd=directory, env=env, timeout=15, text=True
                )
                if version.split()[0] != expected_version:
                    raise RuntimeError(f"Unexpected Claude Code version: {version.strip()}")
                if Path(binary).name not in ("claude", "claude.exe"):
                    raise ValueError(
                        "Pass the native claude or claude.exe binary to exercise discovery."
                    )
                subprocess.run(
                    [test_binary, "--ignored", "--exact", TEST, "--nocapture"],
                    cwd=directory,
                    env=env,
                    timeout=45,
                    check=True,
                )
                if not completed.is_set():
                    raise RuntimeError(
                        "The native test did not complete the expected loopback request."
                    )
            finally:
                server.shutdown()


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] in ("--mcp-fixture", "--slack-fixture", "--jira-fixture"):
        serve_work_fixture(Path(sys.argv[2]), sys.argv[1])
        sys.exit(0)
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("claude_binary", type=Path)
    cli.add_argument(
        "--expected-version", default="2.1.220", help="Pinned Claude Code version under test."
    )
    cli.add_argument(
        "--test-binary", type=Path, help="Use an already-built copilot_desktop_lib test executable."
    )
    cli.add_argument(
        "--project-tools-binary", type=Path, help="Use an already-built CoRuby app executable."
    )
    args = cli.parse_args()
    binary = args.claude_binary.resolve(strict=True)
    test_binary = (args.test_binary or desktop_binary(test=True)).resolve(strict=True)
    tools_binary = (args.project_tools_binary or desktop_binary(test=False)).resolve(strict=True)
    for work_context, permit_read in ((False, False), (True, True), (True, False)):
        run_smoke(
            binary, test_binary, tools_binary, args.expected_version, work_context, permit_read
        )
