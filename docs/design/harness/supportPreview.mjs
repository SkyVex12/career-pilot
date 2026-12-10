import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const path = "/__preview/support/ask";
const chatPath = "/__preview/support/chat";
const maxBodyBytes = 128 * 1024;
const maxChatBytes = 4 * Math.ceil(2 * 1024 * 1024 / 3) + 32768;
const chatRoutes = {
  "/support/session": ["GET"],
  "/support/conversations": ["GET", "POST"],
  "/support/messages": ["POST"],
  "/support/typing": ["GET", "POST"],
  "/support/image": ["GET"],
  "/support/greeting": ["GET"],
};

function chatOperation(bytes) {
  const { method, path, body } = JSON.parse(bytes.toString("utf8"));
  if (typeof path !== "string" || path.length > 512 || !/^\/support\/[a-z]+(?:\?[\w%=&.-]*)?$/.test(path)) return null;
  const base = path.split("?")[0];
  if (!chatRoutes[base]?.includes(method)) return null;
  if (method === "GET" ? body != null : !body || Array.isArray(body) || typeof body !== "object") return null;
  return { method, path, body: method === "POST" ? JSON.stringify(body) : undefined };
}

function reply(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function localOrigin(req) {
  const { localPort, remoteAddress } = req.socket;
  return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remoteAddress)
    && ["127.0.0.1", "localhost", "[::1]"].some(host => req.headers.host === host + ":" + localPort)
    && req.headers.origin === "http://" + req.headers.host;
}

function tokenFile() {
  const state = process.env.LOCALAPPDATA || process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return process.env.XRUBY_SUPPORT_PREVIEW_TOKEN_FILE || join(state, "CoRuby", "preview-support", "dev-token");
}

// The loopback preview's token can only access visitor support routes.
export function liveSupportPreview() {
  return {
    name: "coruby-local-support",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const chat = req.url === chatPath;
        if (!chat && req.url !== path) return next();
        if (!localOrigin(req)) return reply(res, 403, { detail: "Open Ask XRuby from this local preview." });
        if (req.method !== "POST") return reply(res, 405, { detail: "Send a support question with POST." });
        if (req.headers["content-type"]?.split(";")[0] !== "application/json") {
          return reply(res, 415, { detail: "Send a JSON support question." });
        }

        const chunks = [];
        let size = 0;
        try {
          for await (const chunk of req) {
            size += chunk.length;
            if (size > (chat ? maxChatBytes : maxBodyBytes)) return reply(res, 413, { detail: "The support message is too large." });
            chunks.push(chunk);
          }
        } catch {
          if (!res.destroyed) reply(res, 400, { detail: "The support question could not be read." });
          return;
        }

        const raw = Buffer.concat(chunks);
        let operation;
        try {
          operation = chat ? chatOperation(raw) : { method: "POST", path: "/support/ask", body: raw };
        } catch { /* invalid envelope */ }
        if (!operation) return reply(res, 400, { detail: "Invalid support request." });
        const port = Number(process.env.XRUBY_SUPPORT_PREVIEW_PORT || 8085);
        let token;
        try {
          token = (await readFile(tokenFile(), "utf8")).trim();
        } catch {
          // The runtime creates the token before it starts listening.
        }
        if (!token || !Number.isInteger(port) || port < 1 || port > 65535) {
          return reply(res, 503, { detail: "Start the local CoRuby support API with its preview credentials." });
        }
        const cancelled = new AbortController();
        const cancel = () => cancelled.abort();
        res.once("close", cancel);
        try {
          const stream = operation.path === "/support/messages" && req.headers.accept === "application/x-ndjson";
          const upstream = await fetch("http://127.0.0.1:" + port + "/v1" + operation.path, {
            method: operation.method,
            headers: { "Content-Type": "application/json", Authorization: "Bearer " + token, Accept: stream ? "application/x-ndjson" : "application/json" },
            body: operation.body, redirect: "error",
            signal: AbortSignal.any([cancelled.signal, AbortSignal.timeout(55_000)]),
          });
          if (!upstream.ok) {
            await upstream.body?.cancel();
            const detail = upstream.status === 401 || upstream.status === 403
              ? "The local CoRuby API rejected the preview credentials."
              : "The CoRuby support API could not answer. Check its connection to XRuby and retry.";
            return reply(res, upstream.status, { detail });
          }
          if (chat) {
            if (stream && upstream.body && upstream.headers.get("content-type")?.startsWith("application/x-ndjson")) {
              res.writeHead(200, { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" });
              await pipeline(Readable.fromWeb(upstream.body), res);
            } else {
              reply(res, 200, await upstream.json());
            }
            return;
          }
          const { answer, sources } = await upstream.json();
          if (typeof answer !== "string" || !Array.isArray(sources) || !sources.every(s => typeof s === "string")) {
            return reply(res, 502, { detail: "The local CoRuby API returned an invalid support answer." });
          }
          reply(res, 200, { answer, sources });
        } catch {
          if (!res.destroyed && !res.headersSent) reply(res, 503, { detail: "The local CoRuby support API is unavailable. Start it and retry." });
        } finally {
          res.removeListener("close", cancel);
        }
      });
    },
  };
}
