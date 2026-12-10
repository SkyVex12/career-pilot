// The desktop UI in a browser, with native IPC supplied by fixtures in mock.ts.
// The dedicated support preview forwards submitted questions to a local CoRuby API.
// Use support=fixture for offline checks of that preview. Run from the repo root:
//
//   apps/desktop/node_modules/.bin/vite --config docs/design/harness/vite.config.mjs
//
// It lives under docs/ so CI treats it as documentation; it borrows the desktop app's
// node_modules (resolved from apps/desktop at run time).
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { liveSupportPreview } from "./supportPreview.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const root = fileURLToPath(new URL("../../../", import.meta.url));
const desktop = `${root}apps/desktop/`;
const fromDesktop = createRequire(`${desktop}package.json`);
const { default: react } = await import(pathToFileURL(fromDesktop.resolve("@vitejs/plugin-react")).href);

export default {
  root: here,
  plugins: [react(), liveSupportPreview()],
  resolve: {
    alias: ["@tauri-apps/api", "react-dom", "react", "livekit-client"].map((pkg) => ({
      find: new RegExp(`^${pkg}(?=/|$)`),
      replacement: `${desktop}node_modules/${pkg}`,
    })),
  },
  server: {
    port: 1430,
    strictPort: true,
    host: "127.0.0.1",
    fs: { allow: [root] },
  },
};
