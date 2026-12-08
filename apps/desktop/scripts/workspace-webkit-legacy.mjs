// The Windows WebKit 16.4 port reproduces the workspace geometry of older system WebKit.
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { preview } from "vite";

const require = createRequire(import.meta.url);
const { webkit } = require(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const fixture = fileURLToPath(new URL("./workspace-webkit-fixture.js", import.meta.url));
const cases = [
  { width: 780, height: 690, account: "signed-out", stages: ["onboarding"] },
  { width: 1250, height: 690, account: "signed-in", stages: ["tour", "session"] },
];
const server = await preview({
  root: fileURLToPath(new URL("../", import.meta.url)),
  build: { outDir: resolve(process.argv[2] || "dist") },
  preview: { host: "127.0.0.1", port: 0, open: false },
  logLevel: "error",
});
try {
  const browser = await webkit.launch();
  try {
    console.log("WebKit", browser.version());
    for (const { width, height, account, stages } of cases) {
      const page = await browser.newPage({ viewport: { width, height } });
      try {
        await page.addInitScript({ path: fixture });
        const origin = new URL(server.resolvedUrls.local[0]);
        origin.searchParams.set("account", account);
        await page.goto(origin.href);
        for (const stage of stages) {
          const report = await page.evaluate(stage => window.inspectWorkspace(stage), stage);
          console.log(JSON.stringify(report));
          if (report.problems.length) process.exitCode = 1;
        }
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
} finally {
  await server.close();
}
