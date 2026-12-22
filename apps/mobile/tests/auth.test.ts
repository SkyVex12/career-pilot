import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { parseAuthConfig, loadAuthConfig, passwordRecoveryUrl } from "../src/authConfig.ts";
import {
  CareerOsBrowser,
  type PendingCareerOs,
  completeCareerOs,
  CAREER_OS_REDIRECT,
} from "../src/careerOs.ts";
import type { Api } from "../src/api.ts";
const option = {
  authorize_url: "https://career.example/career-pilot/authorize",
  client_id: "career-pilot",
};
const crypto = {
  randomBytes: (n: number) => Uint8Array.from({ length: n }, (_, i) => i),
  sha256: async (s: string) => createHash("sha256").update(s).digest("hex"),
};
function client() {
  const calls: unknown[][] = [];
  return {
    calls,
    api: {
      request: async (...args: unknown[]) => {
        calls.push(args);
        return { status: "signed_in" };
      },
    } as unknown as Api,
  };
}
const server = "https://coruby.example";
function pendingStore() {
  let record: PendingCareerOs | null = null;
  return {
    read: async () => record,
    write: async (value: PendingCareerOs | null) => { record = value; },
  };
}
function callback(authorizeUrl: string) {
  const url = new URL(authorizeUrl);
  return `${url.searchParams.get("redirect_uri")}?code=one-time&state=${url.searchParams.get("state")}`;
}
test("password recovery uses XRuby's fixed browser page only for shared sign-in", () => {
  const stage = { provider: "google", account_authority: "hubruby", career_os: option };
  assert.equal(passwordRecoveryUrl(parseAuthConfig(stage)), "https://hub.xruby.tech/forgot-password");
  assert.equal(passwordRecoveryUrl(null), null);
  assert.equal(passwordRecoveryUrl(parseAuthConfig({ ...stage, career_os: null })), null);
  assert.equal(passwordRecoveryUrl(parseAuthConfig({ provider: "google" })), null);
  assert.equal(passwordRecoveryUrl(parseAuthConfig({
    provider: "google", email: { code_length: 6, code_ttl_s: 600, resend_after_s: 60 },
  })), null);
});

test("current stage configuration offers HubRuby and does not invent email availability", async () => {
  const config = parseAuthConfig({
    provider: "google",
    career_os: option,
    client_secret: "not-retained",
  });
  assert.equal(config.email, null);
  assert.equal(config.account_authority, null);
  const central = parseAuthConfig({ provider: "google", career_os: option, account_authority: "hubruby" });
  assert.equal(central.account_authority, "hubruby");
  assert.equal(central.career_os?.authorize_url, option.authorize_url);
  assert.throws(() => parseAuthConfig({ provider: "google", account_authority: "unknown" }));
  assert.deepEqual(config.career_os, option);
  assert.equal("client_secret" in config, false);
  assert.throws(() =>
    parseAuthConfig({
      provider: "google",
      career_os: { ...option, authorize_url: "http://career.example" },
    }),
  );
  const { api, calls } = client();
  await assert.rejects(() => loadAuthConfig(api));
  assert.deepEqual(calls[0], [
    "/auth/config",
    undefined,
    "GET",
    false,
    undefined,
  ]);
});
test("a native browser return uses the build's registered scheme and one-use PKCE proof", async () => {
  const session = new CareerOsBrowser(pendingStore(), crypto);
  const authorize = await session.start(server, option);
  const url = new URL(authorize);
  const expected = process.env.EXPO_PUBLIC_MOBILE_HTTP_TEST === "true"
    ? "careerpilot-httptest://auth/callback" : "careerpilot://auth/callback";
  assert.equal(url.searchParams.get("redirect_uri"), expected);
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  const proof = await session.claim(server, callback(authorize));
  assert.ok(proof);
  assert.equal(proof.code, "one-time");
  assert.equal(proof.redirect_uri, expected);
  assert.equal(createHash("sha256").update(proof.code_verifier).digest("base64url"), url.searchParams.get("code_challenge"));
  assert.equal(await session.claim(server, callback(authorize)), null);
});

test("restored app consumes a saved return once even if both native callbacks fire", async () => {
  const store = pendingStore();
  const beforeRestart = new CareerOsBrowser(store, crypto);
  const link = callback(await beforeRestart.start(server, option));
  const restored = new CareerOsBrowser(store, crypto);
  assert.equal(await restored.claim("https://another.example", link), null);
  const results = await Promise.all([restored.claim(server, link), restored.claim(server, link)]);
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(await store.read(), null);
});

test("unrelated, malformed and stale returns leave the current browser attempt usable", async () => {
  const session = new CareerOsBrowser(pendingStore(), crypto);
  const link = callback(await session.start(server, option));
  for (const other of [
    link.replace(CAREER_OS_REDIRECT, "http://127.0.0.1:53683/callback"),
    link.replace(CAREER_OS_REDIRECT, "other-app://auth/callback"),
    link.replace("://auth/", "://wrong/"),
    link.replace("://auth/", "://user@auth/"),
    link.replace("/callback?", "/other?"),
    link.replace("state=", "state=wrong"),
    link + "&state=extra", link + "&code=second", link + "&error=access_denied",
    link + "#fragment", link.replace("code=one-time", "code="),
  ]) assert.equal(await session.claim(server, other), null);
  assert.ok(await session.claim(server, link));
});

test("expiry, app cancellation and provider denial retire the stored proof", async () => {
  const store = pendingStore();
  let now = 0;
  const session = new CareerOsBrowser(store, crypto, () => now);
  const expired = callback(await session.start(server, option));
  now += 300_001;
  await assert.rejects(() => session.claim(server, expired), /expired/);
  assert.equal(await store.read(), null);
  const canceled = callback(await session.start(server, option));
  await session.cancel();
  assert.equal(await session.claim(server, canceled), null);
  const denied = callback(await session.start(server, option)).replace("code=one-time", "error=access_denied");
  await assert.rejects(() => session.claim(server, denied), /canceled/);
  assert.equal(await session.claim(server, denied), null);
});
test("existing account linking requires authenticated request proof", async () => {
  const { api, calls } = client();
  await completeCareerOs(api, "t".repeat(24), "existing", "account");
  assert.equal(calls[0][3], true);
  assert.deepEqual(calls[0][1], {
    ticket: "t".repeat(24),
    choice: "existing",
    account_id: "account",
  });
  await assert.rejects(() =>
    completeCareerOs(api, "t".repeat(24), "new", "account"),
  );
});
