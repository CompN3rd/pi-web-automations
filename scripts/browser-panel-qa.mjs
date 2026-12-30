import assert from "node:assert/strict";
import { validateAutomationTrigger } from "../dist/server/automation-schedule.js";

// Runs in the intercepted fixture, with no executable, network or host calls.
function installFixture() {
  window.panelReviewFixture = (definitions, runs) => {
    const pr = definitions.find(d => d.id === "pr");
    const checkedAt = "2026-03-14T09:30:00Z";
    const trigger = { type: "watch", intervalMs: 90000, source: { url: "https://example.invalid/" + "x".repeat(350), path: ["result", "ready"] }, match: "equals", equals: "a  b" };
    const done = { ...pr, id: "done", name: "Queued once", enabled: false, trigger, watchState: { checkedAt, failures: 0, triggeredAt: checkedAt } };
    delete done.nextRunAt;
    const expired = { ...done, id: "expired", name: "Expired watch", trigger: { ...trigger, expiresAt: checkedAt }, watchState: { checkedAt, failures: 0, error: "Expired" } };
    window.expiredTrigger = expired.trigger;
    const long = { ...done, id: "long", name: "w".repeat(120), description: "d".repeat(500), prompt: "p".repeat(500),
      trigger: { ...pr.trigger, match: "becomes", equals: true, source: { command: "/" + "x".repeat(300), args: ["", "a  b", "<b>literal</b>", "x".repeat(300)] } } };
    delete long.watchState;
    definitions.push(done, expired, long, { ...long, id: "past", name: "Old watch", archivedAt: checkedAt });
    const run = { ...runs[0], id: "dispatch", automationId: done.id, automationRevision: 1, automationName: done.name, trigger, prompt: done.prompt,
      status: "failed", error: "Synthetic delivery failed", scheduledFor: checkedAt, startedAt: checkedAt, queuedAt: checkedAt, completedAt: "2026-03-14T09:31:00Z" };
    delete run.sessionId;
    delete run.usage;
    runs.unshift(run);
    window.requests = [];
    return input => {
      window.requests.push(input);
      const def = definitions.find(d => d.id === input.automationId);
      if (!def || input.expectedRevision !== def.revision || !["archive", "restore"].includes(input.action) || input.archiveSessions) throw Error("Unexpected management request");
      if (input.action === "archive") def.archivedAt = checkedAt;
      else delete def.archivedAt;
      def.revision++;
      def.enabled = false;
      delete def.nextRunAt;
      if (def.watchState) delete def.watchState.triggeredAt;
      return { machine: {}, project: {}, workspace: {}, message: "Fixture mutation", definition: def };
    };
  };
}

export async function reviewPanel({ page, origin, shot, label, output }) {
  const findings = [];
  function check(condition, name, actual) {
    if (condition) return;
    findings.push(name);
    console.log("FAIL", label, name, JSON.stringify(actual));
  }
  await page.addInitScript(installFixture);
  const button = name => page.getByRole("button", { name, exact: true });
  const view = name => page.getByRole("button", { name: new RegExp(`^${name} ·`) });
  const filter = page.getByRole("group", { name: "Filter by trigger" });
  const active = () => filter.locator('[aria-pressed=true]').innerText();
  const current = page.locator('.automation-list-item[aria-current=true]');
  const heading = name => page.getByRole("heading", { name, exact: true }).waitFor();
  const card = page.locator(".definition-card");
  const status = () => card.locator(".status").innerText();
  const visit = async query => { await page.goto(`${origin}/?${query}`); await filter.waitFor(); };
  const requests = () => page.evaluate(() => window.requests);
  const overflow = () => page.locator(".automation-workbench, .automation-list, .automation-detail, .definition-card, .watch-settings, .watch-summary, .lifecycle-confirmation").evaluateAll(nodes => nodes.filter(n => n.scrollWidth > n.clientWidth + 1).map(n => [n.className, n.clientWidth, n.scrollWidth]));

  await visit("filter=watch&automation=done");
  await heading("Queued once");
  assert.equal(await status(), "Triggered");
  assert.match(await card.innerText(), /Action queued/);
  assert.match(await card.innerText(), /failed/);
  assert.equal(await current.count(), 1);
  assert.equal(await current.getByText("Watch", { exact: true }).count(), 1);
  assert.equal(await current.locator('svg[aria-hidden=true]').count(), 1);
  assert.equal(await filter.getByRole("button", { pressed: true, name: "Watches" }).count(), 1);
  assert.equal(await button("Edit").isDisabled(), true);
  assert.equal(await button("Run action now (bypass watch)").isEnabled(), true);
  await shot("triggered");
  const condition = await page.locator(".watch-summary > p").innerText();
  await button("Configuration").click();
  await heading("Execution settings");
  const config = await page.locator(".watch-settings dd").first().innerText();
  check([condition, config].every(s => s.includes('"a  b"')), "exact scalar whitespace", { saved: "a  b", condition, config });
  assert.deepEqual(await overflow(), []);
  await button("Runs").click();
  assert.equal(await page.locator("tbody tr").count(), 1);
  assert.match(await page.locator("tbody").innerText(), /Synthetic delivery failed/);
  await button("Workspace activity").click();
  assert.equal(await current.count(), 0);
  assert.equal(await page.locator("tbody tr").count(), 4);
  await page.goBack();
  await heading("Queued once");
  assert.equal(await button("Runs").getAttribute("aria-pressed"), "true");
  await page.goForward();
  await page.locator('.activity-link[aria-pressed="true"]').waitFor();
  await page.reload();
  await filter.waitFor();
  assert.equal(await active(), "Watches");
  await view("Archived").click();
  await heading("Old watch");
  assert.equal(await active(), "Watches");
  assert.equal(await button("Enable").count(), 0);
  await button("Scheduled").press("Space");
  await page.getByText(/No matching automations/).waitFor();
  assert.equal(await card.count(), 0);
  assert.equal(await button("Scheduled").evaluate(el => el.matches(":focus-visible")), true);
  await button("All").press("Enter");
  await heading("Old watch");
  assert.equal(await active(), "All");
  assert.equal(await page.locator(".automation-list-item").count(), 2);
  await page.locator(".automation-list-item").filter({ hasText: "Release notes" }).click();
  await heading("Release notes");
  assert.deepEqual(await requests(), []);
  console.log(label, "PASS: watch status, semantics, run scoping, history, archived filter, empty recovery, keyboard focus");

  await visit("filter=watch&automation=missing");
  await page.getByText(/Linked automation unavailable/).waitFor();
  assert.equal(await card.count(), 0);
  await page.getByRole("button", { name: /Watch Watching PR #42/ }).click();
  await heading("PR #42 · Await review");
  await button("Archive").press("Enter");
  const checkbox = page.getByRole("checkbox", { name: /Also archive/ });
  assert.equal(await checkbox.isChecked(), false);
  await checkbox.check();
  await button("Cancel").press("Enter");
  assert.equal(await button("Archive").evaluate(el => el === document.activeElement), true);
  await button("Archive").press("Enter");
  assert.equal(await checkbox.isChecked(), false);
  await button("Confirm archive").press("Enter");
  await button("Restore paused").waitFor();
  assert.equal(await view("Archived").getAttribute("aria-pressed"), "true");
  assert.equal(await active(), "Watches");
  assert.equal(await status(), "Archived");
  assert.equal(await button("Run action now (bypass watch)").count(), 0);
  await button("Archive sessions / retry").click();
  assert.equal(await checkbox.isChecked(), false);
  await button("Cancel").click();
  await button("Restore paused").click();
  await button("Enable").waitFor();
  assert.equal(await status(), "Paused");
  assert.equal(await view("Current").getAttribute("aria-pressed"), "true");
  await page.goBack();
  await page.getByText(/Linked automation unavailable/).waitFor();
  await page.goForward();
  await heading("PR #42 · Await review");
  assert.deepEqual(await requests(), [{ action: "archive", automationId: "pr", expectedRevision: 1 }, { action: "restore", automationId: "pr", expectedRevision: 2 }]);
  console.log(label, "PASS: missing link, unchecked archive, cancel focus, linked restore paused, no history replay");

  await visit("filter=watch&automation=digest");
  await heading("Morning digest");
  assert.equal(await active(), "All");
  await view("Archived").click();
  check(await active() === "All", "effective filter after stale link and list change", { before: "All", after: await active(), url: page.url() });
  await visit("automation=expired&filter=watch");
  assert.equal(await status(), "Expired");
  const expiredTrigger = await page.evaluate(() => window.expiredTrigger);
  assert.throws(() => validateAutomationTrigger(expiredTrigger, new Date("2026-03-14T10:00:00Z")), /Watch expiry must be in the future/);
  await shot("expired");
  check(!await button("Enable").isEnabled(), "expired watch offers invalid Enable action", { enabled: await button("Enable").isEnabled(), validation: "Watch expiry must be in the future" });

  if (label === "narrow") await page.setViewportSize({ width: 320, height: 700 });
  await visit("automation=long&filter=watch&tab=configuration");
  await heading("Execution settings");
  assert.deepEqual(await page.locator(".watch-arg").allInnerTexts(), ["(empty)", "a  b", "<b>literal</b>", "x".repeat(300)]);
  assert.equal(await page.locator(".watch-arg b").count(), 0);
  assert.deepEqual(await overflow(), []);
  await button("Overview").click();
  await page.getByText("Not checked yet").waitFor();
  assert.deepEqual(await overflow(), []);
  await button("Archive").click();
  const clipping = await overflow();
  const checkboxCenter = () => checkbox.evaluate(el => {
    const box = el.getBoundingClientRect();
    const workbench = el.closest(".automation-workbench").getBoundingClientRect();
    return { centerX: box.x + box.width / 2, clipRight: workbench.right };
  });
  const before = await checkboxCenter();
  await page.screenshot({ path: `${output}/${label}-long-archive.png`, fullPage: true });
  // Click the visible words, not the potentially clipped native checkbox.
  const textStart = await page.locator(".lifecycle-confirmation label").evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el.lastChild);
    const { x, y, height } = range.getBoundingClientRect();
    return [x + 10, y + height / 2];
  });
  await page.mouse.click(...textStart);
  const checked = await checkbox.isChecked();
  const after = await checkboxCenter();
  check(!clipping.length, "archive confirmation horizontal clipping for 120-character watch name", { clipping, before, checked, after, viewport: page.viewportSize() });
  assert.deepEqual(await requests(), []);
  return findings;
}
