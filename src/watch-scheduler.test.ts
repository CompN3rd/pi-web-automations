import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WatchTrigger } from "./browser/watch.js";
import type { AutomationDraft, AutomationTrigger, AutomationUsageSnapshot } from "./server/contracts.js";
import { AutomationService } from "./server/automation-service.js";
import { AutomationStore } from "./server/automation-store.js";
import * as probes from "./server/watch.js";

const scope = { projectId: "qa", workspaceId: "synthetic", workspacePath: process.cwd() };
const epoch = Date.parse("2030-01-01T00:00:05Z");
const iso = (ms: number) => new Date(epoch + ms).toISOString();
const minute = 60_000;
const usage: AutomationUsageSnapshot = {
  scope: "assistant_messages", quality: "partial", capturedAt: iso(0),
  tokens: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 },
};
function draft(trigger: AutomationTrigger, name = "QA"): AutomationDraft {
  return { name, trigger, model: { mode: "default" }, thinking: { mode: "default" }, prompt: "synthetic action" };
}
function watch(patch: Partial<WatchTrigger> = {}): WatchTrigger {
  return { type: "watch", source: { command: "/bin/echo", args: ['{"value":true}'] }, intervalMs: minute, match: "event", recurring: true, ...patch };
}
function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
let elapsed = 0;
let root: string;
const instances: AutomationService[] = [];
function fixture(path = ":memory:") {
  const store = new AutomationStore(path);
  const runner = {
    models: () => [], authorizeWatch: vi.fn(() => Promise.resolve()),
    create: vi.fn(() => Promise.resolve({ sessionId: "qa-session", requestId: "qa-request" })),
    run: vi.fn(() => Promise.resolve(usage)), snapshot: () => Promise.resolve(usage),
    abort: () => Promise.resolve(), release: () => Promise.resolve(),
  };
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const service = new AutomationService(store, runner, log, () => new Date(epoch + elapsed));
  instances.push(service);
  return { service, store, runner, log };
}
async function tick(at: number) {
  elapsed = at;
  await vi.advanceTimersByTimeAsync(1000);
}
beforeEach(() => {
  elapsed = 0;
  root = mkdtempSync(join(tmpdir(), "pi-web-scheduler-qa-"));
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});
afterEach(async () => {
  for (const service of instances.splice(0)) {
    await service.stop();
    service.dispose();
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(root, { force: true, recursive: true });
});

describe("release QA: scheduler and durable observations", () => {
  it("upgrades a synthetic v2 archive and history to v4 exactly once and refuses v5", () => {
    const path = join(root, "v2.db");
    copyFileSync("src/fixtures/legacy-0.1.2.sqlite", path);
    const seed = new DatabaseSync(path);
    try {
      seed.exec(`ALTER TABLE automations ADD COLUMN archived_at TEXT;
        INSERT INTO automation_schema VALUES (2, datetime('now'));
        UPDATE automations SET archived_at = '${iso(0)}' WHERE id = 'legacy-completed'`);
    } finally { seed.close(); }
    for (let i = 0; i < 2; i++) {
      const store = new AutomationStore(path);
      try {
        expect(store.getDefinition("legacy-completed")).toMatchObject({ archivedAt: iso(0), enabled: false, testedRevision: 1 });
        expect(store.getDefinition("legacy-completed")?.watchState).toBeUndefined();
        expect(store.diagnostics("legacy-completed")).toEqual({ history: [] });
        expect(store.getRun("legacy-run")).toMatchObject({ status: "completed", usage: { estimatedCostMicros: 123 }, attempt: { id: "legacy-attempt" } });
      } finally { store.close(); }
    }
    const db = new DatabaseSync(path);
    try {
      expect(db.prepare("SELECT version FROM automation_schema ORDER BY version").all()).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }]);
      expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      db.exec("INSERT INTO automation_schema VALUES (5, datetime('now'))");
    } finally { db.close(); }
    expect(() => new AutomationStore(path)).toThrow("Unsupported automations database schema: 5");
  });

  it("passes a persisted watermark through real probe stdin across pause, archive, restore, reopen and prompt edit", async () => {
    const path = join(root, "events.db");
    const trigger = watch({ source: { command: process.execPath, args: ["-e", `
      const { cursor } = JSON.parse(require('node:fs').readFileSync(0,'utf8'));
      console.log(JSON.stringify(cursor === null ? {value:false,cursor:'baseline'} : {value:true,cursor:'event-1'}));`] } });
    const first = fixture(path);
    const { id } = first.service.create(scope, draft(trigger), true);
    first.service.start();
    await vi.waitFor(() => { expect(first.service.inspect(id, scope).watchState?.cursor).toBe("baseline"); });
    expect(first.runner.create).not.toHaveBeenCalled();
    first.service.update(id, { ...scope, enabled: false, expectedRevision: 1 });
    first.service.setArchived(id, scope, 2, true);
    await first.service.stop();
    first.service.dispose();
    const second = fixture(path);
    second.service.start();
    expect(second.service.setArchived(id, scope, 3, false)).toMatchObject({ enabled: false, watchState: { cursor: "baseline" } });
    await tick(2 * minute);
    expect(second.runner.authorizeWatch).not.toHaveBeenCalled();
    const saved = second.service.update(id, { ...scope, expectedRevision: 4, enabled: true, prompt: "revised action" });
    expect(saved.testedRevision).toBeUndefined();
    await tick(2 * minute);
    await vi.waitFor(() => { expect(second.service.listRuns(scope)).toMatchObject([{ prompt: "revised action", status: "completed", automationRevision: 5 }]); });
    expect(second.service.inspect(id, scope).watchState?.cursor).toBe("event-1");
    await tick(3 * minute);
    await vi.waitFor(() => { expect(second.service.inspect(id, scope).watchState?.checkedAt).toBe(iso(3 * minute)); });
    expect(second.runner.create).toHaveBeenCalledTimes(1);
    expect(second.service.inspect(id, scope).diagnostics?.history.map((event) => event.reason)).toEqual([
      "edited_enabled", "restored", "archived", "paused", "activated",
    ]);
    const replaced = second.service.update(id, { ...scope, expectedRevision: 5, trigger: watch({ intervalMs: 120000 }) });
    expect(replaced.watchState).toBeUndefined();
    expect(replaced.enabled).toBe(false);
    expect(replaced.nextRunAt).toBeUndefined();
    expect(second.log.error).not.toHaveBeenCalled();
  });

  it.each(["equals", "becomes", "changes"] as const)("re-arms %s after a nonmatch, but not a failed check or steady value", async (match) => {
    const observe = vi.spyOn(probes, "observeWatch").mockResolvedValueOnce({ value: true }).mockRejectedValueOnce(new Error("temporary"))
      .mockResolvedValueOnce({ value: true }).mockResolvedValueOnce({ value: false }).mockResolvedValue({ value: true });
    const { service, runner } = fixture();
    const { id } = service.create(scope, draft(watch({ match, ...(match === "changes" ? {} : { equals: true }) })), true);
    service.start();
    await tick(0);
    const initial = service.inspect(id, scope).watchState;
    expect(initial?.fingerprint).toBeDefined();
    await tick(minute);
    expect(service.inspect(id, scope)).toMatchObject({ watchState: { failures: 1, fingerprint: initial?.fingerprint }, nextRunAt: iso(3 * minute) });
    await tick(2 * minute);
    expect(observe).toHaveBeenCalledTimes(2);
    await tick(3 * minute);
    expect(runner.create).toHaveBeenCalledTimes(match === "equals" ? 1 : 0);
    await tick(4 * minute);
    await tick(5 * minute);
    await tick(6 * minute);
    expect(runner.create).toHaveBeenCalledTimes(match === "becomes" ? 1 : 2);
    expect(service.inspect(id, scope).watchState?.error).toBeUndefined();
  });

  it("backs off to 32 intervals, then recovers without replaying the cursor", async () => {
    const observe = vi.spyOn(probes, "observeWatch").mockResolvedValueOnce({ value: false, cursor: "seen" }).mockRejectedValue(new Error("synthetic"));
    const { service } = fixture();
    const { id } = service.create(scope, draft(watch()), true);
    service.start();
    await tick(0);
    let next = minute;
    for (const multiplier of [2, 4, 8, 16, 32, 32]) {
      await tick(next);
      next += multiplier * minute;
      expect(service.inspect(id, scope)).toMatchObject({ nextRunAt: iso(next), watchState: { cursor: "seen" } });
    }
    observe.mockResolvedValue({ value: true, cursor: "seen" });
    await tick(next);
    expect(service.inspect(id, scope)).toMatchObject({ nextRunAt: iso(next + minute), watchState: { failures: 0 } });
    expect(service.listRuns(scope)).toEqual([]);
  });

  it.each(["pause", "archive", "edit", "stop"])("discards an in-flight match on %s", async (action) => {
    const pending = gate<unknown>();
    const observe = vi.spyOn(probes, "observeWatch").mockReturnValue(pending.promise);
    const { service, log, runner } = fixture();
    const { id } = service.create(scope, draft(watch()), true);
    service.start();
    await tick(0);
    expect(observe).toHaveBeenCalledTimes(1);
    if (action === "stop") await service.stop();
    else if (action === "archive") service.setArchived(id, scope, 1, true);
    else if (action === "edit") service.update(id, { ...scope, expectedRevision: 1, prompt: "updated" });
    else service.update(id, { ...scope, expectedRevision: 1, enabled: false });
    pending.resolve({ value: true, cursor: "late" });
    await tick(minute);
    expect(service.inspect(id, scope).watchState).toBeUndefined();
    expect(service.listRuns(scope)).toEqual([]);
    expect(runner.create).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  it("rejects reconciliation while a probe is still pending after a manual safety pause", async () => {
    const pending = gate<unknown>();
    vi.spyOn(probes, "observeWatch").mockReturnValueOnce(pending.promise);
    const { service, runner } = fixture();
    runner.run.mockRejectedValueOnce(new Error("disconnected"));
    const { id } = service.create(scope, draft(watch()), true);
    service.start();
    await tick(0);
    const { id: runId } = service.runNow(id, scope, 1);
    await tick(1_000);
    const paused = service.inspect(id, scope);
    expect(paused.diagnostics?.blocker?.runId).toBe(runId);
    expect(paused.diagnostics?.activeRunId).toBeUndefined();
    expect(() => service.reconcile(id, scope, 1, runId)).toThrow("probe");
    pending.resolve({ value: true, cursor: "late" });
    await tick(2_000);
    expect(service.inspect(id, scope)).toEqual(paused);
    expect(service.reconcile(id, scope, 1, runId, paused.diagnostics?.blocker?.sessionId)).toMatchObject({ enabled: false, revision: 2 });
    expect(service.listRuns(scope)).toHaveLength(1);
  });

  it("prevents a racing check from consuming a manual action's scheduled match", async () => {
    const check = gate<unknown>();
    const manual = gate<AutomationUsageSnapshot>();
    const match = { value: true, cursor: "one" };
    vi.spyOn(probes, "observeWatch").mockReturnValueOnce(check.promise).mockResolvedValue(match);
    const { service, runner } = fixture();
    runner.run.mockReturnValueOnce(manual.promise);
    const { id } = service.create(scope, draft(watch({ recurring: false })), true);
    service.start();
    await tick(0);
    service.runNow(id, scope, 1);
    check.resolve(match);
    await tick(1000);
    expect(service.inspect(id, scope).watchState).toBeUndefined();
    expect(service.listRuns(scope)).toMatchObject([{ source: "manual", status: "running" }]);
    manual.resolve(usage);
    await tick(2000);
    expect(service.listRuns(scope)).toMatchObject([{ source: "scheduled", status: "completed" }, { source: "manual", status: "completed" }]);
    expect(service.inspect(id, scope)).toMatchObject({ enabled: false, watchState: { cursor: "one", triggeredAt: iso(2000) } });
    expect(service.inspect(id, scope).diagnostics?.history[0]).toEqual({
      at: iso(2000), source: "scheduler", reason: "watch_triggered", revision: 1, runId: service.listRuns(scope)[0]?.id,
    });
  });

  it("caps concurrent checks at four, does not re-enter in-flight checks and drains remaining definitions", async () => {
    const pending = gate<unknown>();
    const observe = vi.spyOn(probes, "observeWatch").mockReturnValue(pending.promise);
    const { service } = fixture();
    for (let i = 0; i < 7; i++) service.create(scope, draft(watch(), `QA${String(i)}`), true);
    service.start();
    await tick(1000);
    await tick(2000);
    expect(observe).toHaveBeenCalledTimes(4);
    pending.resolve({ value: false, cursor: "idle" });
    await tick(3000);
    await tick(4000);
    expect(observe).toHaveBeenCalledTimes(7);
    expect(service.list(scope).every((item) => item.watchState?.cursor === "idle")).toBe(true);
  });

  it("expires both a late match and a due sleeping watch without launching another probe", async () => {
    const pending = gate<unknown>();
    const observe = vi.spyOn(probes, "observeWatch").mockReturnValueOnce(pending.promise).mockResolvedValue({ value: false, cursor: "idle" });
    const { service } = fixture();
    const expiring = watch({ expiresAt: iso(5000) });
    const { id } = service.create(scope, draft(expiring), true);
    service.create(scope, draft(expiring, "sleeping"), true);
    service.start();
    await tick(0);
    expect(service.list(scope).some((item) => item.nextRunAt === iso(5000))).toBe(true);
    elapsed = 5000;
    pending.resolve({ value: true, cursor: "late" });
    await tick(5000);
    for (const item of service.list(scope)) {
      expect(item).toMatchObject({ enabled: false, updatedAt: iso(5000), watchState: { error: "Expired" } });
      expect(item.diagnostics?.history[0]).toEqual({ at: iso(5000), source: "scheduler", reason: "watch_expired", revision: 1 });
      expect(item.nextRunAt).toBeUndefined();
    }
    expect(service.listRuns(scope)).toHaveLength(0);
    expect(observe).toHaveBeenCalledTimes(2);
    expect(() => service.update(id, { ...scope, expectedRevision: 1, enabled: true })).toThrow("future");
  });

  it.each(["before", "after"])("does not submit a prompt if recovery reconciles %s the running transition", async (when) => {
    const path = join(root, "lost-attempt.db");
    const first = fixture(path);
    const second = fixture(path);
    const { id } = first.service.create(scope, draft({ type: "manual" }));
    const markRunning = first.store.markRunRunning.bind(first.store);
    const release = vi.spyOn(first.runner, "release");
    vi.spyOn(first.store, "markRunRunning").mockImplementationOnce((runId, input) => {
      const transitioned = when === "after" ? markRunning(runId, input) : undefined;
      second.store.recoverInterruptedRuns(iso(1));
      second.service.reconcile(id, scope, 1, runId, second.store.diagnostics(id).blocker?.sessionId);
      return when === "before" ? markRunning(runId, input) : transitioned;
    });
    const original = first.service.runNow(id, scope, 1);
    await tick(1_000);
    expect(second.store.getRun(original.id)).toMatchObject({ status: "unknown", reason: "daemon_restart" });
    const ready = second.service.inspect(id, scope);
    expect(ready).toMatchObject({ enabled: false, revision: 2 });
    expect(ready.diagnostics?.blocker).toBeUndefined();
    expect(first.runner.run).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
    expect(second.store.createManualRun(ready, "replacement", iso(1_000)).status).toBe("queued");
  });

  it("rechecks the origin attempt immediately before delivery and never archives the verification target", async () => {
    const path = join(root, "lost-notice.db");
    const first = fixture(path);
    const second = fixture(path);
    const ready = gate<undefined>();
    const submit = vi.fn();
    const notifyOrigin = vi.fn(async (_scope: unknown, _id: string, _prompt: string, canSend: () => boolean) => {
      await ready.promise;
      if (canSend()) submit();
    });
    Object.assign(first.runner, { notifyOrigin });
    const { id } = first.service.create(scope, draft(watch({ originSessionId: "saved-origin" })));
    const run = first.service.runNow(id, scope, 1);
    expect(notifyOrigin).toHaveBeenCalledOnce();
    second.store.recoverInterruptedRuns(iso(1));
    expect(second.service.inspect(id, scope).diagnostics?.blocker).toMatchObject({ runId: run.id, sessionId: "saved-origin" });
    expect(second.store.getRun(run.id)?.sessionId).toBeUndefined();
    expect(second.store.sessionArchivePage(id, scope.projectId, scope.workspaceId)).toEqual([]);
    second.service.reconcile(id, scope, 1, run.id, "saved-origin");
    ready.resolve(undefined);
    await tick(1_000);
    expect(submit).not.toHaveBeenCalled();
    expect(second.store.getRun(run.id)?.status).toBe("unknown");
  });

  it("uses the frozen origin, not the current trigger, and refuses conflicting session evidence", () => {
    const { service, store } = fixture();
    const saved = service.create(scope, draft(watch({ originSessionId: "saved-origin" })));
    store.createManualRun(saved, "notice", iso(0));
    store.markRunStarting("notice", "attempt", iso(0));
    store.recordSession("notice", "other-session");
    store.recoverInterruptedRuns(iso(1));
    store.replaceDefinition({ ...saved, revision: 2, trigger: { type: "manual" } }, 1);
    const before = service.inspect(saved.id, scope);
    expect(before.diagnostics?.blocker).toEqual({ runId: "notice", reason: "daemon_restart", ambiguousSession: true, at: iso(1) });
    expect(() => service.reconcile(saved.id, scope, 2, "notice")).toThrow("ambiguous session");
    expect(service.inspect(saved.id, scope)).toEqual(before);
  });

  it("drains a durably queued paused watch once after reopen and fences interrupted work", async () => {
    const path = join(root, "restart.db");
    const first = fixture(path);
    for (const name of ["queued", "interrupted"]) {
      const saved = first.service.create(scope, draft(watch(), name), true);
      first.store.settleWatch(saved, { checkedAt: iso(0), cursor: name, failures: 0 }, true, iso(minute), name);
      if (name === "interrupted") first.store.markRunStarting(name, "attempt", iso(0));
      else first.service.update(saved.id, { ...scope, enabled: false, expectedRevision: 1 });
    }
    first.service.dispose();
    elapsed = 2 * minute;
    const second = fixture(path);
    second.service.start();
    await tick(elapsed);
    expect(second.runner.authorizeWatch).not.toHaveBeenCalled();
    expect(second.runner.create).toHaveBeenCalledTimes(1);
    expect(second.store.getRun("queued")).toMatchObject({ status: "completed" });
    expect(second.store.getRun("interrupted")).toMatchObject({ status: "unknown", reason: "daemon_restart" });
    for (const item of second.service.list(scope)) {
      expect(item).toMatchObject({ enabled: false, watchState: { cursor: item.name } });
      if (item.name === "interrupted") expect(() => second.service.update(item.id, { ...scope, expectedRevision: 1, enabled: true })).toThrow("unconfirmed");
    }
  });

  it("records a consumed one-shot once with its queued run", async () => {
    const { service } = fixture();
    const { id } = service.create(scope, draft({ type: "once", at: iso(5000) }), true);
    service.start();
    await tick(5000);
    await tick(minute);
    expect(service.inspect(id, scope).diagnostics?.history).toEqual([
      { at: iso(5000), source: "scheduler", reason: "once_consumed", revision: 1, runId: service.listRuns(scope)[0]?.id },
      { at: iso(0), source: "operator", reason: "activated", revision: 1 },
    ]);
  });

  it("coalesces an untested active interval after downtime without waking a disabled schedule", async () => {
    const { service, runner } = fixture();
    const trigger = { type: "interval", intervalMs: minute } as const;
    service.create(scope, draft(trigger, "paused"));
    const { id } = service.create(scope, draft(trigger), true);
    elapsed = 10 * minute + 100;
    service.start();
    await tick(elapsed);
    expect(service.inspect(id, scope).nextRunAt).toBe(iso(11 * minute));
    expect(service.inspect(id, scope).diagnostics?.history.map((event) => event.reason)).toEqual(["activated"]);
    expect(service.inspect(id, scope).testedRevision).toBeUndefined();
    expect(service.listRuns(scope)).toMatchObject([{ automationId: id, status: "completed", scheduledFor: iso(minute) }]);
    expect(runner.create).toHaveBeenCalledTimes(1);
  });

  it("does not consume an event when authorization times out or accept a late authorization", async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    const pending = gate<undefined>();
    const observe = vi.spyOn(probes, "observeWatch").mockResolvedValue({ value: true, cursor: "late" });
    const { service, runner } = fixture();
    runner.authorizeWatch.mockReturnValueOnce(pending.promise);
    const { id } = service.create(scope, draft(watch()), true);
    service.start();
    expect(timeout).toHaveBeenCalledWith(15000);
    elapsed = 15000;
    deadline.abort();
    await tick(elapsed);
    pending.resolve(undefined);
    await tick(16000);
    expect(observe).not.toHaveBeenCalled();
    expect(service.inspect(id, scope)).toMatchObject({ nextRunAt: iso(135000), watchState: { failures: 1, error: "Watch check timed out" } });
    expect(service.listRuns(scope)).toEqual([]);
  });

  it("keeps an already-enabled watch's retry deadline on a duplicate enable", async () => {
    const observe = vi.spyOn(probes, "observeWatch").mockRejectedValue(new Error("temporary"));
    const { service } = fixture();
    const { id } = service.create(scope, draft(watch()), true);
    service.start();
    await tick(0);
    expect(service.inspect(id, scope).nextRunAt).toBe(iso(2 * minute));
    elapsed = 1000;
    service.update(id, { ...scope, expectedRevision: 1, enabled: true });
    await tick(elapsed);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(service.inspect(id, scope).nextRunAt).toBe(iso(2 * minute));
  });

  it("retains the actual last probe time when waking only to expire a watch", async () => {
    const observe = vi.spyOn(probes, "observeWatch").mockResolvedValue({ value: false, cursor: "idle" });
    const { service } = fixture();
    const { id } = service.create(scope, draft(watch({ expiresAt: iso(5000) })), true);
    service.start();
    await tick(0);
    expect(service.inspect(id, scope).watchState?.checkedAt).toBe(iso(0));
    await tick(5000);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(service.inspect(id, scope).watchState).toMatchObject({ error: "Expired", checkedAt: iso(0) });
  });

  it("enforces the once-per-minute floor throughout a cron schedule, not just its first gap", async () => {
    const { service } = fixture();
    const trigger = { type: "cron", timeZone: "UTC", expression: "0,10 0 * * * *" } as const;
    try { service.create(scope, draft(trigger), true); }
    catch (error) { expect(String(error)).toContain("once per minute"); return; }
    service.start();
    for (const time of [5000, 3_595_000, 3_605_000]) await tick(time);
    const runs = service.listRuns(scope).filter((run) => run.status === "completed");
    const occurrences = runs.filter((run) => run.scheduledFor.startsWith("2030-01-01T01:00:")).map((run) => run.scheduledFor);
    expect(occurrences, JSON.stringify(occurrences)).toHaveLength(1);
  });
});
