import { html, render, svg } from "lit";
import plugin from "../dist/browser/pi-web-plugin.js";

const scope = { projectId: "atlas", workspaceId: "main", workspacePath: "/demo/atlas" };
const base = {
  ...scope, enabled: false, revision: 3, testedRevision: 3, model: { mode: "default" }, thinking: { mode: "default" },
  trigger: { type: "manual" }, timeoutMs: 1800000, abortGraceMs: 5000,
  createdAt: "2026-03-01T10:00:00Z", updatedAt: "2026-03-10T10:00:00Z",
};
const digest = {
  ...base, id: "digest", name: "Morning digest", enabled: true,
  description: "Summarize yesterday’s changes and flag anything that needs a decision.",
  prompt: "Review the last day of project activity. Group changes by area and finish with open questions for the team.",
  trigger: { type: "cron", expression: "0 0 9 * * *", timeZone: "UTC" }, nextRunAt: "2026-03-15T09:00:00Z",
};
const watch = {
  ...scope, enabled: true, revision: 1, model: base.model, thinking: base.thinking,
  timeoutMs: base.timeoutMs, abortGraceMs: base.abortGraceMs, createdAt: base.createdAt, updatedAt: base.updatedAt,
};
const definitions = [
  { ...base, id: "docs", name: "Documentation review", prompt: "Find outdated setup instructions." },
  digest,
  { ...watch, id: "pr", name: "PR #42 · Await review",
    description: "Notify the implementation session when the requested reviewer submits a review.",
    prompt: "Check the feedback on PR #42 and summarize the requested changes.",
    trigger: { type: "watch", intervalMs: 60000, match: "event", source: { command: "/usr/local/bin/check-review", args: ["atlas/api", "42"] }, originSessionId: "demo-implementation-42" },
    watchState: { checkedAt: "2026-03-14T09:59:40Z", failures: 0 }, nextRunAt: "2026-03-14T10:00:40Z" },
  { ...watch, id: "feed", name: "Stable release tracker", description: "Start a new session whenever the published version changes.",
    prompt: "Review the new release notes for changes that affect this project.",
    trigger: { type: "watch", intervalMs: 300000, match: "changes", recurring: true, source: { url: "https://api.github.com/repos/nodejs/node/releases/latest", path: ["tag_name"] } },
    watchState: { checkedAt: "2026-03-14T09:58:00Z", failures: 1, error: "Watch check timed out" }, nextRunAt: "2026-03-14T10:08:00Z" },
  { ...base, id: "ci", name: "Build summary", enabled: true, trigger: { type: "interval", intervalMs: 7200000 }, prompt: "Summarize recent build results.", nextRunAt: "2026-03-14T12:00:00Z" },
  { ...base, id: "archive", name: "Release notes", prompt: "Draft release notes from the changelog.", archivedAt: "2026-03-11T11:00:00Z" },
];
const runs = [14, 13, 12].map((day) => {
  const queuedAt = `2026-03-${day}T09:00:00Z`;
  const completedAt = `2026-03-${day}T09:02:30Z`;
  return {
    ...scope, id: `run-${day}`, automationId: digest.id, automationRevision: digest.revision, automationName: digest.name,
    source: "scheduled", scheduledFor: queuedAt, queuedAt, startedAt: queuedAt, completedAt, status: "completed",
    prompt: digest.prompt, trigger: digest.trigger, configuredModel: digest.model, configuredThinking: digest.thinking,
    timeoutMs: digest.timeoutMs, sessionId: `demo-${day}`,
    usage: { scope: "root_session", quality: "estimated", estimatedCostMicros: day * 10000, capturedAt: completedAt,
      tokens: { input: 8000, output: 1000, total: 9000, cacheRead: 0, cacheWrite: 0 } },
  };
});
const manage = globalThis.panelReviewFixture?.(definitions, runs);
const peer = { async request(operation, input) {
  if (operation === "manage" && manage) return manage(input);
  if (operation !== "snapshot") throw new Error(`Unexpected operation: ${operation}`);
  return { contractVersion: 1, ok: true, value: { definitions, runs, models: [], thinkingLevels: [],
    defaultTimeoutMs: 600000, minTimeoutMs: 60000, maxTimeoutMs: 86400000, generatedAt: "2026-03-14T10:00:00Z" } };
} };
const panel = plugin.activate({ html, svg }).contributions.workspacePanels[0];
function draw() {
  const navigation = {
    version: 1, contributionId: panel.id, query: Object.fromEntries(new URLSearchParams(location.search)),
    patch(values) {
      const url = new URL(location.href);
      for (const [key, value] of Object.entries(values)) {
        if (value == null) url.searchParams.delete(key);
        else url.searchParams.set(key, value);
      }
      if (url.href !== location.href) history.pushState(null, "", url);
      queueMicrotask(draw);
    },
  };
  render(panel.render({
    machine: { id: "local", name: "Local", kind: "local" }, workspace: { id: scope.workspaceId, projectId: scope.projectId, label: "Atlas", path: scope.workspacePath },
    peer, backend: { forScope: () => peer }, navigation, host: { requestRender: () => queueMicrotask(draw) },
  }), document.querySelector("main"));
}
window.addEventListener("popstate", draw);
draw();
