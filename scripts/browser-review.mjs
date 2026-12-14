import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { build } from "esbuild";

// Optional development tool. NODE_PATH also allows a preinstalled Playwright.
const { chromium } = createRequire(import.meta.url)("playwright");
const output = resolve(process.argv[2] ?? "node_modules/.browser-review");
await mkdir(output, { recursive: true });
const bundle = await build({ entryPoints: ["scripts/browser-fixture.js"], bundle: true, write: false });
const origin = "https://automations.invalid";
const document = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>
:root { color-scheme:dark; --pi-bg:#10151d; --pi-surface:#18212d; --pi-border:#344253; --pi-muted:#a3b2c5; --pi-text:#f0f4fa; --pi-accent:#88c9ff; --pi-success:#74dfb4; --pi-danger:#ffa39b }
* { box-sizing:border-box } body { margin:0; background:var(--pi-bg); color:var(--pi-text); font:14px/1.45 Arial,sans-serif }
main { max-width:1200px; margin:auto; padding:clamp(12px,3vw,36px) } button { font:inherit } a { color:var(--pi-accent) }
</style><main></main><script src="/bundle.js"></script>`;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  for (const [label, width, height] of [["desktop", 1280, 850], ["narrow", 390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height }, timezoneId: "UTC", locale: "en-US" });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      return url.pathname === "/bundle.js" ? route.fulfill({ contentType: "application/javascript", body: bundle.outputFiles[0].text })
        : route.fulfill({ contentType: "text/html", body: document });
    });
    const shot = async view => {
      await page.mouse.move(0, 0);
      await page.evaluate(() => window.scrollTo(0, 0));
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, `${view} overflow`);
      await page.screenshot({ path: resolve(output, `${label}-${view}.png`), fullPage: true, animations: "disabled" });
    };
    const heading = name => page.getByRole("heading", { name, exact: true }).waitFor();
    const button = name => page.getByRole("button", { name, exact: true }).click();
    const configuration = async () => {
      await heading("Morning digest");
      await heading("Execution settings");
      assert.equal(new URL(page.url()).searchParams.get("automation"), "digest");
    };
    await page.goto(`${origin}/?automation=digest&tab=configuration`);
    await configuration();
    await shot("configuration");
    await button("Runs");
    await heading("Recent runs");
    await page.reload();
    await heading("Recent runs");
    await heading("Morning digest");
    await button("Workspace activity");
    await page.locator('.activity-link[aria-pressed="true"]').waitFor();
    assert.equal(new URL(page.url()).search, "?tab=activity");
    await page.goBack();
    await heading("Morning digest");
    await heading("Recent runs");
    await page.goBack();
    await configuration();
    await page.goForward();
    await heading("Recent runs");
    await button("Overview");
    await heading("Latest run");
    await shot("overview");
    await page.getByRole("button", { name: /^Archived/ }).click();
    await heading("Release notes");
    await page.locator(".automation-list-item").click();
    await page.reload();
    await heading("Release notes");
    assert.equal(new URL(page.url()).searchParams.get("automation"), "archive");
    await page.goto(`${origin}/?automation=missing&tab=configuration`);
    await page.getByText(/Linked automation unavailable/).waitFor();
    assert.equal(await page.locator(".definition-card").count(), 0);
    await page.locator(".automation-list-item").filter({ hasText: "Morning digest" }).click();
    await configuration();
    assert.deepEqual(errors, []);
    await page.close();
    console.log(`${label}: passed; screenshots in ${output}`);
  }
} finally { await browser.close(); }
