import * as SecureStore from "expo-secure-store";
import { digestStringAsync, CryptoDigestAlgorithm } from "expo-crypto";
import type { SecretStore, Tokens } from "./api";
import { CareerOsBrowser, type PendingCareerOs } from "./careerOs";

const options = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};
export async function secretsFor(server: string): Promise<SecretStore> {
  const prefix = `careerpilot.${(await digestStringAsync(CryptoDigestAlgorithm.SHA256, server)).slice(0, 32)}`;
  return {
    async read() {
      const [access, refresh, meta] = await Promise.all(
        ["access", "refresh", "meta"].map((k) =>
          SecureStore.getItemAsync(`${prefix}.${k}`, options),
        ),
      );
      return access && refresh && meta
        ? ({
            ...JSON.parse(meta),
            access_token: access,
            refresh_token: refresh,
          } as Tokens)
        : null;
    },
    async write(tokens) {
      if (!tokens) {
        await Promise.all(
          ["access", "refresh", "meta"].map((k) =>
            SecureStore.deleteItemAsync(`${prefix}.${k}`, options),
          ),
        );
        return;
      }
      await SecureStore.setItemAsync(
        `${prefix}.access`,
        tokens.access_token,
        options,
      );
      await SecureStore.setItemAsync(
        `${prefix}.refresh`,
        tokens.refresh_token,
        options,
      );
      await SecureStore.setItemAsync(
        `${prefix}.meta`,
        JSON.stringify({
          email: tokens.email,
          expires_in: tokens.expires_in,
          expires_at: tokens.expires_at,
        }),
        options,
      );
    },
  };
}

const browserKey = "careerpilot.hubruby.browser.v1";
export const careerOsBrowser = new CareerOsBrowser({
  async read() {
    const raw = await SecureStore.getItemAsync(browserKey, options);
    if (!raw) return null;
    try {
      const value: PendingCareerOs = JSON.parse(raw);
      if (typeof value?.server === "string" && typeof value.state === "string" &&
          typeof value.verifier === "string" && Number.isFinite(value.expiresAt)) return value;
    } catch {
      // Interrupted or outdated data cannot complete a browser sign-in.
    }
    await SecureStore.deleteItemAsync(browserKey, options);
    return null;
  },
  async write(value) {
    if (value) await SecureStore.setItemAsync(browserKey, JSON.stringify(value), options);
    else await SecureStore.deleteItemAsync(browserKey, options);
  },
});
