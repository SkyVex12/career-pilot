import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { liveSupportPreview } from "./supportPreview.mjs";

async function listen(t, handler) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return "http://127.0.0.1:" + server.address().port;
}

test("only the local support operation uses the server credential and preserves its conversation", async t => {
  const dir = await mkdtemp(join(tmpdir(), "coruby-support-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "token");
  await writeFile(file, "preview-test-identity", { mode: 0o600 });
  const requests = [];
  const api = await listen(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString("utf8");
    requests.push({ url: req.url, method: req.method, token: req.headers.authorization, body: text ? JSON.parse(text) : undefined });
    if (req.url === "/v1/support/messages") {
      assert.equal(req.headers.accept, "application/x-ndjson");
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.end('{"type":"status","text":"Sending"}\n{"type":"done","messages":[],"conversationId":"example"}\n');
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ answer: "A sourced test reply.", sources: ["Session history"], internal: "server only" }));
  });
  const port = process.env.XRUBY_SUPPORT_PREVIEW_PORT;
  const token = process.env.XRUBY_SUPPORT_PREVIEW_TOKEN_FILE;
  t.after(() => {
    if (port == null) delete process.env.XRUBY_SUPPORT_PREVIEW_PORT; else process.env.XRUBY_SUPPORT_PREVIEW_PORT = port;
    if (token == null) delete process.env.XRUBY_SUPPORT_PREVIEW_TOKEN_FILE; else process.env.XRUBY_SUPPORT_PREVIEW_TOKEN_FILE = token;
  });
  process.env.XRUBY_SUPPORT_PREVIEW_PORT = new URL(api).port;
  process.env.XRUBY_SUPPORT_PREVIEW_TOKEN_FILE = file;
  let middleware;
  liveSupportPreview().configureServer({ middlewares: { use(handler) { middleware = handler; } } });
  const preview = await listen(t, (req, res) => middleware(req, res, () => { res.writeHead(404); res.end(); }));
  const path = "/__preview/support/ask";
  const body = { question: "Where are those notes?", history: [{ role: "user", content: "Tell me about session history." }] };
  const ask = (origin, suffix = path) => fetch(preview + suffix, {
    method: "POST", headers: { Origin: origin, Authorization: "Bearer client-supplied", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal((await ask("http://another-site.invalid")).status, 403);
  assert.equal((await fetch(preview + path, { headers: { Origin: preview } })).status, 405);
  assert.equal((await ask(preview, "/__preview/support/other")).status, 404);
  assert.equal(requests.length, 0);
  const answer = await ask(preview);
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get("cache-control"), "no-store");
  assert.deepEqual(await answer.json(), { answer: "A sourced test reply.", sources: ["Session history"] });
  assert.deepEqual(requests, [{ url: "/v1/support/ask", method: "POST", token: "Bearer preview-test-identity", body }]);
  const chat = (envelope, origin = preview) => fetch(preview + "/__preview/support/chat", {
    method: "POST", headers: { "Content-Type": "application/json", Origin: origin, Accept: "application/x-ndjson" },
    body: JSON.stringify(envelope),
  });
  for (const path of ["/support/../me", "/support/%2f../me", "https://remote.example/support/messages", "/v1/admin/support"]) {
    assert.equal((await chat({ method: "GET", path })).status, 400);
  }
  assert.equal((await chat({ method: "DELETE", path: "/support/messages" })).status, 400);
  assert.equal((await chat({ method: "GET", path: "/support/session" }, "https://outside.example")).status, 403);
  const turn = { requestId: "same-id-for-retry", text: "Hello" };
  const stream = await chat({ method: "POST", path: "/support/messages", body: turn });
  assert.equal(stream.headers.get("content-type"), "application/x-ndjson");
  assert.deepEqual((await stream.text()).trim().split("\n").map(line => JSON.parse(line).type), ["status", "done"]);
  assert.deepEqual(requests[1], { url: "/v1/support/messages", method: "POST", token: "Bearer preview-test-identity", body: turn });
  assert.equal((await chat({ method: "GET", path: "/support/session?conversationId=example" })).status, 200);
  assert.deepEqual(requests[2], { url: "/v1/support/session?conversationId=example", method: "GET", token: "Bearer preview-test-identity", body: undefined });
  process.env.XRUBY_SUPPORT_PREVIEW_TOKEN_FILE = join(dir, "absent");
  assert.equal((await ask(preview)).status, 503);
  assert.equal(requests.length, 3);
});
