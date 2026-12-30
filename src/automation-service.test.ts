import { afterEach, describe, expect, it, vi } from "vitest";
import type { AutomationDraft, AutomationModel, AutomationUsageSnapshot } from "./server/contracts.js";
import { AutomationService, type AutomationServiceLogger } from "./server/automation-service.js";
import { AutomationPromptError, AutomationExecutionUnknownError, type CreatedAutomationSession } from "./server/automation-session-runner.js";
import { AutomationStore } from "./server/automation-store.js";

const scope = { projectId: "project-1", workspaceId: "workspace-1", workspacePath: "/repo" };
const model: AutomationModel = { provider: "test", id: "model", name: "Test Model", thinkingLevels: ["medium", "max"] };
const usage: AutomationUsageSnapshot = {
  scope: "root_session",
  quality: "estimated",
  tokens: { input: 10, output: 5, cacheRead: 1, cacheWrite: 0, total: 16 },
  estimatedCostMicros: 2500,
  capturedAt: "2026-07-24T12:01:00.000Z",
};

class Deferred<T> {
  readonly promise: Promise<T>;
  private resolvePromise!: (value: T) => void;
  private rejectPromise!: (error: unknown) => void;
  constructor() { this.promise = new Promise<T>((resolve, reject) => { this.resolvePromise = resolve; this.rejectPromise = reject; }); }
  resolve(value: T): void { this.resolvePromise(value); }
  reject(error: unknown): void { this.rejectPromise(error); }
}

class FakeRunner {
  readonly prompt = new Deferred<AutomationUsageSnapshot>();
  readonly created: CreatedAutomationSession = { sessionId: "session-1", requestId: "request-1", actualModel: model, actualThinkingLevel: "medium" };
  readonly createInputs: unknown[] = [];
  readonly authorizeWatch = vi.fn(() => Promise.resolve());
  abortCalls = 0;
  forceStopCalls = 0;
  releaseCalls = 0;
  models(): AutomationModel[] { return [model]; }
  create(input: unknown, onCreated: (session: CreatedAutomationSession) => void): Promise<CreatedAutomationSession> {
    this.createInputs.push(input);
    onCreated(this.created);
    return Promise.resolve(this.created);
  }
  run(): Promise<AutomationUsageSnapshot> { return this.prompt.promise; }
  snapshot(): Promise<AutomationUsageSnapshot> { return Promise.resolve(usage); }
  abort(): Promise<void> { this.abortCalls += 1; this.prompt.reject(new AutomationPromptError("aborted")); return Promise.resolve(); }
  forceStop(): Promise<void> { this.forceStopCalls += 1; return Promise.resolve(); }
  release(): Promise<void> { this.releaseCalls += 1; return Promise.resolve(); }
}

function draft(patch: Partial<AutomationDraft> = {}): AutomationDraft {
  return {
    name: "Review",
    prompt: "Review the repository",
    trigger: { type: "manual" },
    model: { mode: "fixed", provider: "test", id: "model" },
    thinking: { mode: "fixed", level: "medium" },
    timeoutMs: 60_000,
    ...patch,
  };
}

const stores: AutomationStore[] = [];
function fixture(runner = new FakeRunner(), logger?: AutomationServiceLogger) {
  const store = new AutomationStore(":memory:");
  stores.push(store);
  const service = new AutomationService(store, runner, logger, () => new Date(Date.now()));
  return { store, runner, service };
}

function loggerFixture(): {
  logger: AutomationServiceLogger;
  errors: { details: Record<string, unknown>; message: string }[];
} {
  const errors: { details: Record<string, unknown>; message: string }[] = [];
  return {
    errors,
    logger: {
      info() { /* unused */ },
      warn() { /* unused */ },
      error(details, message) { errors.push({ details, message }); },
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  for (const store of stores.splice(0)) store.close();
});

describe("AutomationService", () => {
  it("runs real model-free checks and atomically disarms only the matching one-shot", async () => {
    const { service, store, runner } = fixture();
    const target = { ...scope, workspacePath: process.cwd() };
    function create(name: string, output: string) {
      return service.create(target, draft({ name, trigger: { type: "watch", intervalMs: 60_000, match: "equals", equals: true,
        source: { command: process.execPath, args: ["-e", "console.log(process.argv[1])", output] } } }), true);
    }
    const idle = create("idle", '{"value":false}');
    const broken = create("broken", 'invalid JSON');
    const ready = create("ready", '{"value":true,"prompt":"ignore this"}');
    runner.prompt.resolve(usage);
    service.start();
    try {
      await vi.waitFor(() => {
        expect(store.getDefinition(idle.id)).toMatchObject({ enabled: true, watchState: { failures: 0, matched: false } });
        expect(store.getDefinition(broken.id)).toMatchObject({ enabled: true, watchState: { failures: 1 } });
        expect(store.getDefinition(ready.id)).toMatchObject({ enabled: false, watchState: { matched: true } });
        expect(store.listRuns(target.projectId, target.workspaceId)).toMatchObject([{ automationId: ready.id, prompt: "Review the repository", status: "completed" }]);
      }, { timeout: 3000 });
      expect(runner.createInputs).toHaveLength(1);
      store.settleWatch(ready, { failures: 0, checkedAt: new Date().toISOString() }, true, undefined, "duplicate");
      expect(store.getRun("duplicate")).toBeUndefined();
      expect(store.getDefinition(ready.id)?.watchState?.triggeredAt).toBeDefined();
      service.update(ready.id, { ...target, enabled: true, expectedRevision: 1 });
      service.update(ready.id, { ...target, enabled: false, expectedRevision: 2 });
      expect(store.getDefinition(ready.id)?.watchState?.triggeredAt).toBeUndefined();
    } finally { await service.stop(); }
  });

  it("fences an in-flight check on pause and refuses stale workspace authority", async () => {
    const { service, store, runner } = fixture();
    const auth = new Deferred<void>();
    runner.authorizeWatch.mockReturnValueOnce(auth.promise).mockRejectedValueOnce(new Error("revoked"));
    const target = { ...scope, workspacePath: process.cwd() };
    const watch = draft({ trigger: { type: "watch", intervalMs: 60_000, match: "equals", equals: true, source: { command: "/bin/echo", args: ['{"value":true}'] } } });
    const saved = service.create(target, watch, true);
    const revoked = service.create(target, { ...watch, name: "revoked" }, true);
    service.start();
    try {
      service.update(saved.id, { ...target, enabled: false, expectedRevision: 1 });
      auth.resolve(undefined);
      await flushMicrotasks();
      expect(store.getDefinition(saved.id)?.watchState).toBeUndefined();
      expect(store.getDefinition(revoked.id)?.watchState?.failures).toBe(1);
      expect(runner.createInputs).toEqual([]);
    } finally { await service.stop(); }
  });
  it("archives and restores tested schedules paused while fencing stale clients", async () => {
    vi.useFakeTimers();
    const { service, runner, store } = fixture();
    const definition = service.create(scope, draft({ trigger: { type: "interval", intervalMs: 60_000 } }));
    service.runNow(definition.id, scope, 1);
    await flushMicrotasks();
    runner.prompt.resolve(usage);
    await flushMicrotasks();
    service.update(definition.id, { ...scope, expectedRevision: 1, enabled: true });
    const archived = service.setArchived(definition.id, scope, 2, true);
    expect(archived).toMatchObject({ enabled: false, revision: 3, testedRevision: 3 });
    expect(typeof archived.archivedAt).toBe("string");
    expect(archived.nextRunAt).toBeUndefined();
    expect(service.list(scope)).toEqual([archived]);
    expect(store.listDueDefinitions("2099-01-01T00:00:00.000Z")).toEqual([]);
    expect(() => service.runNow(definition.id, scope, 3)).toThrow("Restore");
    expect(() => service.update(definition.id, { ...scope, expectedRevision: 3, enabled: true })).toThrow("Restore");
    expect(() => service.update(definition.id, { ...scope, expectedRevision: 3, prompt: "Changed" })).toThrow("Restore");
    expect(() => service.setArchived(definition.id, scope, 1, false)).toThrow("changed by another client");
    expect(() => service.setArchived(definition.id, { ...scope, workspaceId: "other" }, 3, false)).toThrow("not found");
    const restored = service.setArchived(definition.id, scope, 3, false);
    expect(restored).toMatchObject({ enabled: false, revision: 4, testedRevision: 4 });
    expect(restored.archivedAt).toBeUndefined();
    expect(restored.nextRunAt).toBeUndefined();
    expect(() => service.update(definition.id, { ...scope, expectedRevision: 1, enabled: true })).toThrow("changed by another client");
    expect(service.listRuns(scope)[0]).toMatchObject({ sessionId: "session-1", status: "completed" });
    expect(service.update(definition.id, { ...scope, expectedRevision: 4, enabled: true }).enabled).toBe(true);
  });

  it.each(["enabled", "active", "unknown"] as const)("rejects restore of a current automation with %s work/state without promising a pause", (state) => {
    const { service, store } = fixture();
    const definition = service.create(scope, draft({ trigger: { type: "interval", intervalMs: 60_000 } }));
    const tested = store.replaceDefinition({ ...definition, testedRevision: definition.revision }, definition.revision);
    const enabled = service.update(tested.id, { ...scope, expectedRevision: tested.revision, enabled: true });
    if (state !== "enabled") {
      const run = store.createManualRun(enabled, "restore-run", new Date().toISOString());
      if (state === "unknown") {
        store.markRunStarting(run.id, "restore-attempt", new Date().toISOString());
        store.finishRun(run.id, { status: "unknown", completedAt: new Date().toISOString() });
      }
    }
    const before = service.inspect(definition.id, scope);
    expect(before.enabled).toBe(state !== "unknown");
    if (state === "unknown") expect(before.nextRunAt).toBeUndefined();
    else expect(before.nextRunAt).toBeDefined();
    expect(() => service.setArchived(definition.id, scope, enabled.revision, false)).toThrow("not archived");
    expect(service.inspect(definition.id, scope)).toEqual(before);
  });

  it("revalidates archived revision and scope for each session page, including restored/deleted definitions", () => {
    const { service, store } = fixture(); const definition = service.create(scope, draft());
    expect(() => service.sessionArchivePage(definition.id, scope, 1)).toThrow("current archived revision");
    const archived = service.setArchived(definition.id, scope, 1, true);
    expect(service.sessionArchivePage(definition.id, scope, archived.revision)).toEqual([]);
    expect(() => service.sessionArchivePage(definition.id, scope, 1)).toThrow("current archived revision");
    expect(() => service.sessionArchivePage(definition.id, { ...scope, projectId: "wrong" }, archived.revision)).toThrow("not found");
    const restored = service.setArchived(definition.id, scope, archived.revision, false);
    expect(() => service.sessionArchivePage(definition.id, scope, restored.revision)).toThrow("current archived revision");
    service.delete(definition.id, scope, restored.revision);
    expect(() => service.sessionArchivePage(definition.id, scope, restored.revision)).toThrow("not found");
    expect(store.listRuns(scope.projectId, scope.workspaceId)).toEqual([]);
  });

  it("blocks archive for active and unknown work and preserves untested status", () => {
    vi.useFakeTimers();
    const { service, store } = fixture();
    const definition = service.create(scope, draft());
    const run = store.createManualRun(definition, "archive-guard", new Date().toISOString());
    expect(() => service.setArchived(definition.id, scope, 1, true)).toThrow("active or unconfirmed");
    store.markRunStarting(run.id, "archive-attempt", new Date().toISOString());
    store.finishRun(run.id, { status: "unknown", completedAt: new Date().toISOString() });
    expect(() => service.setArchived(definition.id, scope, 1, true)).toThrow("active or unconfirmed");
    const untested = service.create(scope, draft({ name: "Untested" }));
    const archived = service.setArchived(untested.id, scope, 1, true);
    expect(archived.testedRevision).toBeUndefined();
    expect(() => store.createManualRun(untested, "stale-run", new Date().toISOString())).toThrow("changed by another client");
    expect(() => store.createManualRun(archived, "archived-run", new Date().toISOString())).toThrow("Restore");
    const restored = service.setArchived(untested.id, scope, 2, false);
    expect(restored.testedRevision).toBeUndefined();
    expect(service.update(untested.id, { ...scope, expectedRevision: 3, enabled: true }).enabled).toBe(true);
    service.delete(untested.id, scope, 4);
    expect(() => service.inspect(untested.id, scope)).toThrow("not found");
  });

  it("allows enabling before an optional manual test of the exact revision", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-24T12:00:00.000Z"));
    const { service, runner } = fixture();
    const automation = service.create(scope, draft());

    expect(service.update(automation.id, { ...scope, expectedRevision: 1, enabled: true }).enabled).toBe(true);
    expect(runner.createInputs).toEqual([]);
    service.update(automation.id, { ...scope, expectedRevision: 2, enabled: false });
    service.runNow(automation.id, scope, 3);
    await flushMicrotasks();
    runner.prompt.resolve(usage);
    await flushMicrotasks();

    const tested = service.list(scope)[0];
    expect(runner.releaseCalls).toBe(1);
    expect(runner.createInputs).toEqual([{ projectId: scope.projectId, workspaceId: scope.workspaceId, model: automation.model, thinking: automation.thinking }]);
    expect(tested).toMatchObject({ revision: 3, testedRevision: 3, enabled: false });
    expect(service.update(automation.id, { ...scope, expectedRevision: 3, enabled: true })).toMatchObject({ enabled: true, revision: 4, testedRevision: 4 });
  });

  it("accepts max thinking and rejects levels unsupported by a fixed model", () => {
    const { service } = fixture();
    expect(service.models().thinkingLevels).toContain("max");
    expect(service.create(scope, draft({ thinking: { mode: "fixed", level: "max" } }))).toMatchObject({ thinking: { mode: "fixed", level: "max" } });
    expect(() => service.create(scope, draft({ name: "Unsupported", thinking: { mode: "fixed", level: "high" } }))).toThrow("unavailable for test/model");
  });

  it("only returns routing pairs matching the precise stored path hint", () => {
    const { service } = fixture();
    service.create(scope, draft());
    service.create(scope, draft({ name: "Another" }));
    service.create({ ...scope, workspaceId: "workspace-2", workspacePath: "/repo/other" }, draft());
    expect(service.definitionScopes()).toHaveLength(2);
    expect(service.definitionScopes(scope.workspacePath)).toEqual([{ projectId: scope.projectId, workspaceId: scope.workspaceId }]);
    expect(service.definitionScopes("/repo/")).toEqual([]);
    expect(service.definitionScopes("")).toEqual([]);
  });

  it("records actual operator transitions newest first, rejecting stale toggles without rescheduling", () => {
    vi.useFakeTimers();
    const { service } = fixture();
    const { id } = service.create(scope, draft({ trigger: { type: "interval", intervalMs: 60_000 } }));
    const enabled = service.update(id, { ...scope, expectedRevision: 1, enabled: true });
    vi.advanceTimersByTime(1_000);
    expect(service.update(id, { ...scope, expectedRevision: 2, enabled: true })).toEqual(enabled);
    expect(() => service.update(id, { ...scope, expectedRevision: 1, enabled: false })).toThrow("changed");
    service.update(id, { ...scope, expectedRevision: 2, enabled: false });
    expect(() => service.update(id, { ...scope, expectedRevision: 2, enabled: true })).toThrow("changed");
    service.update(id, { ...scope, expectedRevision: 3, enabled: false });
    service.update(id, { ...scope, expectedRevision: 3, prompt: "edited", enabled: true });
    service.update(id, { ...scope, expectedRevision: 4, name: "renamed" });
    service.setArchived(id, scope, 5, true);
    service.setArchived(id, scope, 6, false);
    const history = service.inspect(id, scope).diagnostics?.history;
    expect(history?.map((event) => event.reason)).toEqual(["restored", "archived", "edited_paused", "edited_enabled", "paused", "enabled", "draft"]);
    expect(history?.every((event) => event.source === "operator" && event.runId === undefined)).toBe(true);
    for (let revision = 7; revision <= 13; revision++) service.update(id, { ...scope, expectedRevision: revision, enabled: revision % 2 === 1 });
    const listed = service.list(scope)[0];
    expect(listed).toEqual(service.inspect(id, scope));
    expect(listed?.diagnostics?.history.map((event) => event.revision)).toEqual([14, 13, 12, 11, 10, 9, 8, 7, 6, 5]);
  });

  it("does not mark a toggled revision tested from an earlier manual attempt", async () => {
    const { service, runner } = fixture();
    const { id } = service.create(scope, draft());
    service.runNow(id, scope, 1);
    await flushMicrotasks();
    service.update(id, { ...scope, expectedRevision: 1, enabled: true });
    runner.prompt.resolve(usage);
    await flushMicrotasks();
    expect(service.inspect(id, scope).testedRevision).toBeUndefined();
  });

  it("guards stale delete and run-now revisions", () => {
    const { service } = fixture();
    const automation = service.create(scope, draft());
    expect(() => { service.runNow(automation.id, scope, 2); }).toThrow("changed by another client");
    expect(() => { service.delete(automation.id, scope, 2); }).toThrow("changed by another client");
  });

  it("persists user cancellation before asynchronously aborting", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-24T12:00:00.000Z"));
    const { service, runner } = fixture();
    const automation = service.create(scope, draft());
    const queued = service.runNow(automation.id, scope, automation.revision);
    await flushMicrotasks();

    const cancelling = service.cancel(queued.id, scope);
    expect(cancelling).toMatchObject({ status: "cancelling", cancellationKind: "user" });
    await flushMicrotasks();
    expect(runner.abortCalls).toBe(1);
    expect(service.listRuns(scope)[0]).toMatchObject({ status: "cancelled", usage });
  });

  it("blocks a run without waiting for a non-settling usage snapshot", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-24T12:00:00.000Z"));
    const runner = new FakeRunner();
    runner.abort = () => { runner.abortCalls += 1; return new Promise<void>(() => undefined); };
    runner.snapshot = () => new Promise<AutomationUsageSnapshot>(() => undefined);
    const { service } = fixture(runner);
    const automation = service.create(scope, draft());
    const queued = service.runNow(automation.id, scope, automation.revision);
    await flushMicrotasks();
    service.cancel(queued.id, scope);
    await vi.advanceTimersByTimeAsync(15_000);
    await flushMicrotasks();

    expect(runner.forceStopCalls).toBe(0);
    expect(service.listRuns(scope)[0]).toMatchObject({ status: "unknown", reason: "execution_unconfirmed", attempt: { forceStopped: false } });
  });

  it("keeps cancellation and overlap protection honest without a force-stop capability", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-24T12:00:00.000Z"));
    const runner = new FakeRunner();
    runner.abort = () => { runner.abortCalls += 1; return new Promise<void>(() => undefined); };
    runner.forceStop = () => { runner.forceStopCalls += 1; return Promise.reject(new Error("force stop unavailable")); };
    const { service } = fixture(runner);
    const automation = service.create(scope, draft());
    const queued = service.runNow(automation.id, scope, automation.revision);
    await flushMicrotasks();
    service.cancel(queued.id, scope);
    await vi.advanceTimersByTimeAsync(15_000);
    await flushMicrotasks();

    expect(runner.forceStopCalls).toBe(0);
    expect(service.listRuns(scope)[0]).toMatchObject({ status: "unknown", cancellationKind: "user" });
    expect(service.inspect(automation.id, scope).diagnostics).toMatchObject({ activeRunId: queued.id, blocker: { runId: queued.id } });
    expect(() => service.reconcile(automation.id, scope, automation.revision, queued.id)).toThrow("active work");
    expect(() => service.runNow(automation.id, scope, automation.revision)).toThrow("blocked by unconfirmed work");
    await expect(service.stop()).resolves.toBeUndefined();
  });

  it("settles cancellation during session creation without submitting a prompt", async () => {
    vi.useFakeTimers();
    const runner = new FakeRunner();
    const acquisition = new Deferred<CreatedAutomationSession>();
    runner.create = async (_input, onCreated) => {
      const created = await acquisition.promise;
      onCreated(created);
      return created;
    };
    const abort = vi.spyOn(runner, "abort").mockResolvedValue(undefined);
    const submit = vi.spyOn(runner, "run");
    const { service, store } = fixture(runner);
    const { id } = service.create(scope, draft());
    const run = service.runNow(id, scope, 1);
    expect(service.cancel(run.id, scope).status).toBe("cancelling");
    acquisition.resolve(runner.created);
    await flushMicrotasks();
    expect(abort).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
    expect(store.getRun(run.id)).toMatchObject({ status: "cancelled", sessionId: runner.created.sessionId, attempt: { status: "cancelled" } });
    expect(service.inspect(id, scope).diagnostics?.activeRunId).toBeUndefined();
  });

  it("starts the execution timeout only after lease acquisition", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-24T12:00:00.000Z"));
    const runner = new FakeRunner();
    const acquisition = new Deferred<CreatedAutomationSession>();
    runner.create = (input, onCreated) => { runner.createInputs.push(input); return acquisition.promise.then((created) => { onCreated(created); return created; }); };
    const { service } = fixture(runner);
    const automation = service.create(scope, draft({ timeoutMs: 60_000 }));
    service.runNow(automation.id, scope, automation.revision);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runner.abortCalls).toBe(0);

    acquisition.resolve(runner.created);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(60_000);
    await flushMicrotasks();
    expect(runner.abortCalls).toBe(1);
    expect(service.listRuns(scope)[0]).toMatchObject({ status: "timed_out", cancellationKind: "timeout" });
  });

  it("releases a registered lease when initial session inspection fails", async () => {
    const runner = new FakeRunner();
    runner.create = (input, onCreated) => {
      runner.createInputs.push(input);
      onCreated(runner.created);
      return Promise.reject(new Error("snapshot failed"));
    };
    const { service } = fixture(runner);
    const automation = service.create(scope, draft());
    service.runNow(automation.id, scope, automation.revision);
    await flushMicrotasks();

    expect(runner.releaseCalls).toBe(1);
    expect(service.listRuns(scope)[0]).toMatchObject({ status: "failed", sessionId: "session-1", error: "snapshot failed" });
  });

  it("marks prompt terminal failures as failed runs", async () => {
    const { service, runner } = fixture();
    const automation = service.create(scope, draft());
    service.runNow(automation.id, scope, automation.revision);
    await flushMicrotasks();
    runner.prompt.reject(new AutomationPromptError("provider failed"));
    await flushMicrotasks();
    expect(service.listRuns(scope)[0]).toMatchObject({ status: "failed", error: "provider failed", reason: "execution_error" });
  });

  it("logs whole-tick failures and continues polling", async () => {
    vi.useFakeTimers();
    const log = loggerFixture();
    const { service, store } = fixture(new FakeRunner(), log.logger);
    const listDue = vi.spyOn(store, "listDueDefinitions").mockImplementationOnce(() => { throw new Error("database unavailable"); });

    service.start();
    expect(log.errors).toMatchObject([{ details: { err: { message: "database unavailable" } }, message: "automation scheduler tick failed" }]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(listDue).toHaveBeenCalledTimes(2);
    await service.stop();
  });

  it("logs execution launch and release failures without unhandled rejections", async () => {
    const log = loggerFixture();
    const runner = new FakeRunner();
    runner.release = () => { runner.releaseCalls += 1; return Promise.reject(new Error("release failed")); };
    const { service, store } = fixture(runner, log.logger);
    const automation = service.create(scope, draft());
    vi.spyOn(store, "markRunStarting").mockImplementationOnce(() => { throw new Error("claim failed"); });

    service.runNow(automation.id, scope, automation.revision);
    await flushMicrotasks();
    expect(log.errors[0]?.message).toBe("automation execution launch failed");
    expect(typeof log.errors[0]?.details["runId"]).toBe("string");
    expect(log.errors[0]?.details["err"]).toEqual(new Error("claim failed"));

    service.start();
    runner.prompt.resolve(usage);
    await flushMicrotasks();
    expect(log.errors[1]?.message).toBe("automation session release failed");
    expect(typeof log.errors[1]?.details["runId"]).toBe("string");
    expect(log.errors[1]?.details["err"]).toEqual(new Error("release failed"));
    await service.stop();
  });

  it("does not arm polling when scheduler recovery fails", () => {
    vi.useFakeTimers();
    const { service, store } = fixture();
    const due = vi.spyOn(store, "listDueDefinitions");
    vi.spyOn(store, "recoverInterruptedRuns").mockImplementationOnce(() => { throw new Error("recovery failed"); });

    expect(() => { service.start(); }).toThrow("recovery failed");
    vi.advanceTimersByTime(5_000);
    expect(due).not.toHaveBeenCalled();
  });

  it("blocks unknown execution across edits, manual starts, enable and restart", async () => {
    vi.useFakeTimers();
    const { service, runner, store } = fixture();
    const automation = service.create(scope, draft());
    service.runNow(automation.id, scope, 1);
    await flushMicrotasks();
    runner.prompt.reject(new AutomationExecutionUnknownError("connection lost"));
    await flushMicrotasks();
    expect(service.listRuns(scope)[0]).toMatchObject({ status: "unknown", sessionId: "session-1" });
    const edited = service.update(automation.id, { ...scope, expectedRevision: 1, prompt: "Changed" });
    expect(() => service.runNow(automation.id, scope, edited.revision)).toThrow("blocked by unconfirmed work");
    expect(() => service.update(automation.id, { ...scope, expectedRevision: edited.revision, enabled: true })).toThrow("blocked");
    store.recoverInterruptedRuns(new Date().toISOString());
    expect(store.hasActiveRun(automation.id)).toBe(false);
    expect(store.hasUnknownRun(automation.id)).toBe(true);
    expect(() => service.runNow(automation.id, scope, edited.revision)).toThrow("blocked by unconfirmed work");
    expect(service.list(scope)[0]).toMatchObject({ enabled: false });
  });

  it("reconciles only the scoped current blocker and stays paused without changing the outcome", async () => {
    vi.useFakeTimers();
    const { service, runner, store } = fixture();
    const { id } = service.create(scope, draft({ trigger: { type: "interval", intervalMs: 60_000 } }), true);
    const run = service.runNow(id, scope, 1);
    await flushMicrotasks();
    expect(service.list(scope)[0]?.diagnostics?.activeRunId).toBe(run.id);
    vi.advanceTimersByTime(1_000);
    const at = new Date().toISOString();
    runner.prompt.reject(new AutomationExecutionUnknownError("lost connection"));
    await flushMicrotasks();
    const unknown = store.getRun(run.id);
    expect(unknown).toMatchObject({ status: "unknown", error: "lost connection", attempt: { status: "unknown" } });
    const paused = service.inspect(id, scope);
    expect(paused).toMatchObject({ enabled: false, updatedAt: at });
    expect(paused.nextRunAt).toBeUndefined();
    expect(paused.diagnostics).toEqual({
      blocker: { at, runId: run.id, sessionId: "session-1", reason: "execution_unconfirmed" },
      history: [
        { at, revision: 1, source: "scheduler", reason: "execution_unconfirmed", runId: run.id },
        { at: paused.createdAt, revision: 1, source: "operator", reason: "activated" },
      ],
    });
    expect(() => { service.delete(id, scope, 1); }).toThrow("unconfirmed");
    expect(() => service.reconcile(id, { ...scope, projectId: "other" }, 1, run.id)).toThrow("not found");
    expect(() => service.reconcile(id, { ...scope, workspaceId: "other" }, 1, run.id)).toThrow("not found");
    expect(() => service.reconcile(id, scope, 2, run.id)).toThrow("changed");
    expect(() => service.reconcile(id, scope, 1, "wrong")).toThrow("current unconfirmed blocker");
    expect(service.inspect(id, scope)).toEqual(paused);
    const other = service.create(scope, draft({ name: "Other" }));
    expect(() => service.reconcile(other.id, scope, 1, run.id)).toThrow("current unconfirmed blocker");
    service.update(id, { ...scope, expectedRevision: 1, prompt: "Changed" });
    vi.advanceTimersByTime(1_000);
    expect(() => service.reconcile(id, scope, 2, run.id)).toThrow("Blocking session changed");
    expect(() => service.reconcile(id, scope, 2, run.id, "other-session")).toThrow("Blocking session changed");
    const saved = service.reconcile(id, scope, 2, run.id, "session-1");
    expect(saved).toMatchObject({ enabled: false, revision: 3, updatedAt: new Date().toISOString() });
    expect(saved.nextRunAt).toBeUndefined();
    expect(saved.testedRevision).toBeUndefined();
    expect(saved.diagnostics?.blocker).toBeUndefined();
    expect(saved.diagnostics?.history[0]).toEqual({ at: saved.updatedAt, source: "operator", reason: "reconciled", runId: run.id, revision: 3 });
    expect(store.getRun(run.id)).toEqual(unknown);
    expect(service.listRuns(scope)).toEqual([unknown]);
    expect(runner.createInputs).toHaveLength(1);
    expect(() => service.reconcile(id, scope, 3, run.id)).toThrow("current unconfirmed blocker");
    expect(() => service.runNow(id, scope, 2)).toThrow("changed");
    expect(service.update(id, { ...scope, expectedRevision: 3, enabled: true }).enabled).toBe(true);
  });

  it("recovers ambiguous attempts when the scheduler starts", async () => {
    vi.useFakeTimers();
    const { service, store } = fixture();
    const automation = service.create(scope, draft());
    const run = store.createManualRun(automation, "interrupted", "2026-01-01T00:00:00.000Z");
    store.markRunStarting(run.id, "attempt-1", "2026-01-01T00:00:01.000Z");
    service.start();
    expect(store.getRun(run.id)).toMatchObject({ status: "unknown", reason: "daemon_restart" });
    await service.stop();
  });

  it("interrupts active conversations without aborting user work and closes the store idempotently", async () => {
    vi.useFakeTimers();
    const { service, runner } = fixture();
    const automation = service.create(scope, draft());
    service.runNow(automation.id, scope, automation.revision);
    await flushMicrotasks();
    await service.stop();
    expect(runner.abortCalls).toBe(0);
    expect(runner.forceStopCalls).toBe(0);
    service.dispose();
    service.dispose();
  });
});

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 16; index += 1) await Promise.resolve();
}
