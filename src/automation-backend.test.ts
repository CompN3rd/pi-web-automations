import { describe, expect, it, vi } from "vitest";
import type { ServerPluginPeerRequestContext } from "@jmfederico/pi-web/server-plugin-api";
import { AutomationBackend, parseDraft, parsePatch } from "./server/automation-backend.js";
import { parseAutomationEnvelope, parseAutomationHistory, parseAutomationSnapshot } from "./browser/contracts.js";
import { diagnosticSummary } from "./browser/diagnostics.js";
import { AutomationService } from "./server/automation-service.js";
import { AutomationStore } from "./server/automation-store.js";

function context(operation: string, input: ServerPluginPeerRequestContext["input"]): ServerPluginPeerRequestContext {
  return {
    project: { id: "project-1", name: "Project", path: "/registered" },
    workspace: { id: "workspace-1", projectId: "project-1", path: "/authoritative", label: "main", isMain: true },
    operation, input, signal: new AbortController().signal,
  };
}
const draft = { name: "Review", prompt: "Review", trigger: { type: "manual" }, model: { mode: "default" }, thinking: { mode: "default" } };

describe("AutomationBackend read-only snapshot", () => {
  function fixture() {
    const store = new AutomationStore(":memory:");
    const unused = () => Promise.reject(new Error("unused"));
    const service = new AutomationService(store, { models: () => [], create: unused, run: unused, snapshot: unused, abort: unused, release: unused });
    return { store, service, backend: new AutomationBackend(() => service) };
  }
  it("reads the host-scoped snapshot and rejects caller scope, version mismatches and invalid limits", async () => {
    const { store, service, backend } = fixture();
    try {
      service.create({ projectId: "project-1", workspaceId: "workspace-1", workspacePath: "/authoritative" }, parseDraft(draft));
      await expect(backend.request(context("snapshot", { contractVersion: 1 }))).resolves.toMatchObject({ ok: true, value: { definitions: [{ workspacePath: "/authoritative" }], runs: [] } });
      await expect(backend.request({ ...context("snapshot", { contractVersion: 1 }), workspace: { ...context("snapshot", {}).workspace, id: "other" } })).resolves.toMatchObject({ value: { definitions: [] } });
      for (const input of [{ contractVersion: 1, projectId: "other" }, { contractVersion: 1, limit: 201 }, { contractVersion: 2 }]) {
        await expect(backend.request(context("snapshot", input))).resolves.toMatchObject({ ok: false });
      }
    } finally { store.close(); }
  });
  it("keeps long prompts off the wire, identifies hidden blockers and pages equal timestamps without loss", async () => {
    const { store, service, backend } = fixture();
    try {
      const scope = { projectId: "project-1", workspaceId: "workspace-1", workspacePath: "/authoritative" };
      const busy = service.create(scope, parseDraft({ ...draft, prompt: "p".repeat(45_000) }));
      const quiet = service.create(scope, parseDraft({ ...draft, name: "Quiet" }));
      const at = "2026-03-12T00:00:00.000Z";
      store.createManualRun(quiet, "hidden", at);
      store.markRunStarting("hidden", "attempt", at);
      store.finishRun("hidden", { status: "unknown", completedAt: at, reason: "daemon_restart" });
      for (let i = 0; i < 201; i++) {
        const id = `r-${String(i).padStart(3, "0")}`;
        store.createManualRun(busy, id, at);
        store.markRunStarting(id, `attempt-${id}`, at);
        store.finishRun(id, { status: "failed", completedAt: at, error: "e".repeat(10_000) });
      }
      const legacy = await backend.request(context("snapshot", { contractVersion: 1, limit: 1 }));
      expect(legacy).toMatchObject({ ok: true, value: { runs: [{ prompt: busy.prompt, trigger: busy.trigger }] } });
      const snapshot = parseAutomationEnvelope(await backend.request(context("snapshot", { contractVersion: 1, compact: true })));
      if (!snapshot.ok) throw new Error(snapshot.error.message);
      expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThan(1_000_000);
      const parsed = parseAutomationSnapshot(snapshot.value);
      expect(parsed.historyTruncated).toBe(true);
      expect(parsed.runs).toHaveLength(200);
      expect(parsed.runs.every((run) => run.automationId === busy.id)).toBe(true);
      const blocked = parsed.definitions.find((item) => item.id === quiet.id);
      if (!blocked) throw new Error("Missing definition");
      expect(blocked.diagnostics?.blocker?.runId).toBe("hidden");
      expect(diagnosticSummary(blocked)).toContain("restarted");
      expect(diagnosticSummary({ ...quiet, diagnostics: { history: [] } })).toContain("No scheduling change recorded");
      const history = { contractVersion: 1, automationId: busy.id };
      const ids: string[] = [];
      let beforeRunId: string | undefined;
      do {
        const response = parseAutomationEnvelope(await backend.request(context("history", { ...history, ...(beforeRunId !== undefined ? { beforeRunId } : {}) })));
        if (!response.ok) throw new Error(response.error.message);
        expect(JSON.stringify(response.value)).not.toContain('"prompt"');
        const page = parseAutomationHistory(response.value);
        expect(page.runs.length).toBeLessThanOrEqual(50);
        ids.push(...page.runs.map((run) => run.id));
        beforeRunId = page.nextBeforeRunId;
      } while (beforeRunId !== undefined && ids.length < 210);
      expect(ids).toEqual(Array.from({ length: 201 }, (_, index) => `r-${String(200 - index).padStart(3, "0")}`));
      for (const cursor of ["hidden", "missing", " ", 1]) {
        await expect(backend.request(context("history", { ...history, beforeRunId: cursor }))).resolves.toMatchObject({ ok: false });
      }
      await expect(backend.request({ ...context("history", history), workspace: { ...context("history", {}).workspace, id: "other" } })).resolves.toMatchObject({ ok: false });
      await expect(backend.request(context("history", { ...history, workspaceId: "other" }))).resolves.toMatchObject({ ok: false });
      expect(() => parseAutomationHistory({ runs: [], nextBeforeRunId: "wrong" })).toThrow();
    } finally { store.close(); }
  });
  it("pages large definition inventories by bytes, rejects stale or cross-workspace cursors", async () => {
    const { store, service, backend } = fixture();
    try {
      const scope = { projectId: "project-1", workspaceId: "workspace-1", workspacePath: "/authoritative" };
      const input = { contractVersion: 1, compact: true };
      const expected = Array.from({ length: 85 }, (_, i) => service.create(scope, parseDraft({ ...draft, name: `Task ${String(i)}`, prompt: "p".repeat(100_000) })).id).sort();
      const other = service.create({ ...scope, workspaceId: "other" }, parseDraft(draft));
      const seen: string[] = [];
      let afterId: string | undefined;
      do {
        const result = await backend.request(context("snapshot", { ...input, ...(afterId !== undefined ? { afterId } : {}) }));
        expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(8_388_608);
        const envelope = parseAutomationEnvelope(result);
        if (!envelope.ok) throw new Error(envelope.error.message);
        const page = parseAutomationSnapshot(envelope.value);
        seen.push(...page.definitions.map((def) => def.id));
        afterId = page.nextAfterId;
        if (afterId !== undefined) expect(afterId).toBe(seen.at(-1));
      } while (afterId !== undefined && seen.length < 100);
      expect(seen).toEqual(expected);
      for (const cursor of [other.id, "missing", ""]) await expect(backend.request(context("snapshot", { ...input, afterId: cursor }))).resolves.toMatchObject({ ok: false });
    } finally { store.close(); }
  });
  it("has no separate mutation implementation; all callers must use shared management", async () => {
    const { store, backend } = fixture();
    try {
      for (const operation of ["create", "update", "delete", "run-now", "cancel-run"]) {
        await expect(backend.request(context(operation, { contractVersion: 1 }))).resolves.toMatchObject({ ok: false, error: { code: "unknown-operation" } });
      }
    } finally { store.close(); }
  });
  it("does not disguise unexpected storage failures as domain errors", () => {
    const { store, service, backend } = fixture();
    try {
      vi.spyOn(service, "list").mockImplementation(() => { throw new Error("disk I/O failed"); });
      expect(() => backend.request(context("snapshot", { contractVersion: 1 }))).toThrow("disk I/O failed");
    } finally { store.close(); }
  });
  it("strictly parses shared draft and patch requirements", () => {
    expect(parseDraft(draft)).toEqual(draft);
    expect(parsePatch({ prompt: "changed", description: "" })).toEqual({ prompt: "changed", description: "" });
    expect(() => parseDraft({ ...draft, cwd: "/evil" })).toThrow("Unexpected input field: cwd");
    expect(() => parsePatch({ expectedRevision: 1 })).toThrow("Unexpected input field");
  });
});
