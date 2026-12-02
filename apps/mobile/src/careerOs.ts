import type { Api, Tokens } from "./api";
import type { CareerOsOption } from "./authConfig";
import { HTTP_TEST_BUILD } from "./transport.ts";

export const CAREER_OS_REDIRECT = HTTP_TEST_BUILD
  ? "careerpilot-httptest://auth/callback"
  : "careerpilot://auth/callback";
export type CareerOsAccount = {
  id?: string;
  email?: string;
  methods: string[];
  created_at: string;
};
export type CareerOsOutcome =
  | ({
      status: "signed_in";
      account: "existing" | "new";
      name?: string;
    } & Tokens)
  | { status: "added" }
  | {
      status: "choose_account";
      ticket: string;
      expires_in_s: number;
      accounts: CareerOsAccount[];
    }
  | {
      status: "existing_or_new";
      ticket: string;
      expires_in_s: number;
      verified: boolean;
      account: CareerOsAccount | null;
    };
export type PkceCrypto = {
  randomBytes(n: number): Uint8Array;
  sha256(text: string): Promise<string>;
};
const alphabet =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
function base64url(bytes: Uint8Array): string {
  let out = "",
    buffer = 0,
    bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 6) {
      bits -= 6;
      out += alphabet[(buffer >>> bits) & 63];
    }
  }
  if (bits) out += alphabet[(buffer << (6 - bits)) & 63];
  return out;
}
export type PendingCareerOs = {
  server: string;
  state: string;
  verifier: string;
  expiresAt: number;
};
export interface CareerOsStore {
  read(): Promise<PendingCareerOs | null>;
  write(value: PendingCareerOs | null): Promise<void>;
}

export function isCareerOsCallback(url: string) {
  return url.length <= 4096 && url.startsWith(CAREER_OS_REDIRECT + "?") && !url.includes("#");
}

async function authorizeRequest(
  server: string,
  option: CareerOsOption,
  now: () => number,
  crypto?: PkceCrypto,
) {
  if (!crypto) {
    const native = await import("expo-crypto");
    crypto = {
      randomBytes: (n) => native.getRandomBytes(n),
      sha256: (text) =>
        native.digestStringAsync(native.CryptoDigestAlgorithm.SHA256, text),
    };
  }
  const endpoint = new URL(option.authorize_url);
  if (
    endpoint.protocol !== "https:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    !option.client_id
  )
    throw new Error("Invalid secure HubRuby authorization endpoint.");
  if (!endpoint.pathname.replace(/\/$/, "").endsWith("/career-pilot/authorize"))
    endpoint.pathname =
      endpoint.pathname.replace(/\/$/, "") + "/career-pilot/authorize";
  const verifier = base64url(crypto.randomBytes(32));
  const state = base64url(crypto.randomBytes(24));
  const digest = await crypto.sha256(verifier);
  if (!/^[a-fA-F0-9]{64}$/.test(digest))
    throw new Error("Could not prepare secure sign-in.");
  const challenge = base64url(
    Uint8Array.from(digest.match(/../g)!, (x) => parseInt(x, 16)),
  );
  endpoint.search = new URLSearchParams({
    client_id: option.client_id,
    redirect_uri: CAREER_OS_REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
  }).toString();
  return {
    authorizeUrl: endpoint.toString(),
    pending: { server, state, verifier, expiresAt: now() + 5 * 60_000 },
  };
}

/** The OS may restart CoRuby while the browser is open. Serialize access to the
 * one pending proof so repeated deliveries cannot redeem the same code twice. */
export class CareerOsBrowser {
  private queued: Promise<void> = Promise.resolve();
  private store: CareerOsStore;
  private crypto?: PkceCrypto;
  private now: () => number;

  constructor(store: CareerOsStore, crypto?: PkceCrypto, now = () => Date.now()) {
    this.store = store;
    this.crypto = crypto;
    this.now = now;
  }

  private inOrder<T>(work: () => Promise<T>) {
    const result = this.queued.then(work);
    this.queued = result.then(() => {}, () => {});
    return result;
  }

  start(server: string, option: CareerOsOption) {
    return this.inOrder(async () => {
      const { authorizeUrl, pending } = await authorizeRequest(server, option, this.now, this.crypto);
      await this.store.write(pending);
      return authorizeUrl;
    });
  }

  cancel() {
    return this.inOrder(() => this.store.write(null));
  }

  claim(server: string, callback: string) {
    return this.inOrder(async () => {
      if (!isCareerOsCallback(callback)) return null;
      const params = new URLSearchParams(callback.slice(CAREER_OS_REDIRECT.length + 1));
      const pending = await this.store.read();
      if (!pending || pending.server !== server) return null;
      if (this.now() >= pending.expiresAt) {
        await this.store.write(null);
        throw new Error("Your HubRuby sign-in expired. Start sign-in again.");
      }
      if (params.getAll("state").length !== 1 || params.get("state") !== pending.state) return null;
      const codes = params.getAll("code");
      const errors = params.getAll("error");
      if (errors.length === 1 && !codes.length) {
        await this.store.write(null);
        throw new Error("HubRuby sign-in was canceled. You can try again.");
      }
      if (errors.length || codes.length !== 1 || !codes[0] || codes[0].length > 200) return null;
      await this.store.write(null);
      return { code: codes[0], code_verifier: pending.verifier, redirect_uri: CAREER_OS_REDIRECT };
    });
  }
}
/** Existing-account completion deliberately requires an already authenticated Api as proof. */
export async function completeCareerOs(
  api: Api,
  ticket: string,
  choice: "existing" | "new",
  accountId?: string,
  signal?: AbortSignal,
): Promise<CareerOsOutcome> {
  if (!ticket || ticket.length < 20 || ticket.length > 200)
    throw new Error("Invalid or expired account-choice ticket.");
  if (choice === "new" && accountId)
    throw new Error("New account choice cannot select an existing account.");
  return api.request<CareerOsOutcome>(
    "/auth/career-os/complete",
    { ticket, choice, ...(accountId ? { account_id: accountId } : {}) },
    "POST",
    choice === "existing",
    signal,
  );
}
