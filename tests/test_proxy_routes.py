"""The public display socket must reach the gateway, not the REST fallback."""

import re
from pathlib import Path


def test_live_websocket_routes_preserve_upgrade_and_gateway():
    text = (Path(__file__).resolve().parents[1] / "docker/proxy/nginx.conf").read_text()
    for path in ("/v1/session", "/v1/seat", "/v1/companion"):
        match = re.search(r"location\s+=\s+" + re.escape(path) + r"\s*\{([^}]+)\}", text)
        assert match, f"{path} would fall through to the REST API"
        block = match[1]
        for required in (
            "proxy_pass http://gateway;",
            "proxy_http_version 1.1;",
            "proxy_set_header Upgrade $http_upgrade;",
            "proxy_set_header Connection $connection_upgrade;",
            "proxy_buffering off;",
        ):
            assert required in block, (path, required)


def test_companion_rest_paths_remain_on_api():
    text = (Path(__file__).resolve().parents[1] / "docker/proxy/nginx.conf").read_text()
    assert "location = /v1/companion {" in text
    fallback = re.search(r"location /\s*\{([^}]+)\}", text)
    assert fallback
    assert "proxy_pass http://api;" in fallback[1]
    assert not re.search(r"location\s+(?:\^~\s+)?/v1/companion\s*\{", text)


def test_mcp_upload_streams_to_the_api_which_owns_the_file_size_limit():
    text = (Path(__file__).resolve().parents[1] / "docker/proxy/nginx.conf").read_text()
    match = re.search(r"location = /v1/personal-ai/mcp\s*\{([^}]+)\}", text)
    assert match
    assert "proxy_pass http://api;" in match[1]
    assert "proxy_request_buffering off;" in match[1]
    assert "proxy_http_version 1.1;" in match[1]
    assert "client_max_body_size 0;" in match[1]
    assert "client_max_body_size 1m;" in text


def test_work_connector_collection_and_descendants_keep_unbuffered_forwarding():
    proxy = Path(__file__).resolve().parents[1] / "docker/proxy"
    config = (proxy / "nginx.conf").read_text()
    assert "include /etc/nginx/coruby-project-*.conf;" in config
    snippet = (proxy / "coruby-project-delivery.conf").read_text()
    location = re.search(r"location\s+~\s+(\S+)\s*\{([^}]+)\}", snippet)
    assert location, "Use a boundary regex so nginx does not redirect the collection to a slash"
    for route in ("/v1/work-connectors", "/v1/work-connectors/device/poll"):
        assert re.match(location[1], route)
    assert not re.match(location[1], "/v1/work-connectors-other")
    for directive in (
        "proxy_request_buffering off;",
        "proxy_buffering off;",
        "proxy_http_version 1.1;",
        "proxy_pass http://api;",
    ):
        assert directive in location[2]


def test_only_project_question_submission_accepts_a_full_meeting_discussion():
    proxy = Path(__file__).resolve().parents[1] / "docker/proxy"
    assert "client_max_body_size 1m;" in (proxy / "nginx.conf").read_text()
    snippet = (proxy / "coruby-project-delivery.conf").read_text()
    routes = re.findall(r"location\s+~\s+(\S+)\s*\{([^{}]+)\}", snippet)
    larger = [path for path, block in routes if "client_max_body_size 8m;" in block]
    assert len(larger) == 1
    path = "/v1/work-connectors/eb61ac49-8cf8-4c47-9c4a-cfeebe761234/questions"
    assert re.fullmatch(larger[0], path)
    for other in (path + "/poll", "/v1/work-connectors/device/poll", "/v1/work-connectors"):
        assert not re.fullmatch(larger[0], other)
