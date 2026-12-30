import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AutomationDefinition, AutomationUsageSnapshot } from "./server/contracts.js";
import { RuntimeDatabase } from "./server/sqlite.js";
import { AutomationStore } from "./server/automation-store.js";

const stores: AutomationStore[] = [];
const tempRoots: string[] = [];

function store(): AutomationStore {
  const value = new AutomationStore(":memory:");
  stores.push(value);
  return value;
}

function definition(patch: Partial<AutomationDefinition> = {}): AutomationDefinition {
  return {
    id: "automation-1",
    projectId: "project-1",
    workspaceId: "workspace-1",
    workspacePath: "/repo",
    name: "Daily review",
    prompt: "Review the repository",
    enabled: false,
    revision: 1,
    trigger: { type: "cron", expression: "0 0 9 * * *", timeZone: "UTC" },
    model: { mode: "fixed", provider: "test", id: "model", name: "Test Model" },
    thinking: { mode: "fixed", level: "medium" },
    timeoutMs: 3_600_000,
    abortGraceMs: 15_000,
    createdAt: "2026-07-24T12:00:00.000Z",
    updatedAt: "2026-07-24T12:00:00.000Z",
    ...patch,
  };
}

afterEach(() => {
  for (const value of stores.splice(0)) value.close();
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("AutomationStore", () => {
  it("persists a recurring event cursor and its queued action together and fences stale checks after restart", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-web-watch-"));
    tempRoots.push(root);
    const path = join(root, "automations.sqlite");
    const first = new AutomationStore(path);
    stores.push(first);
    const checkedAt = "2026-07-24T12:00:00.000Z";
    const next = "2026-07-24T12:01:00.000Z";
    const watch = first.insertDefinition(definition({ enabled: true, nextRunAt: checkedAt, trigger: {
      type: "watch", source: { command: "/bin/probe", args: [] }, match: "event", recurring: true, intervalMs: 60000,
    } }));
    const state = { cursor: "event-1", checkedAt, failures: 0 };
    first.settleWatch(watch, state, true, next, "run1");
    first.close();
    const reopened = new AutomationStore(path);
    stores.push(reopened);
    reopened.settleWatch(watch, { ...state, cursor: "stale" }, true, undefined, "run2");
    expect(reopened.getDefinition(watch.id)).toMatchObject({ watchState: state, enabled: true, nextRunAt: next });
    expect(reopened.listQueuedRuns()).toMatchObject([{ id: "run1", trigger: watch.trigger }]);
    const current = reopened.getDefinition(watch.id);
    if (!current) throw new Error("Missing watch");
    reopened.requestCancellation("run1", "user", next);
    expect(() => { reopened.settleWatch(current, { ...state, cursor: "event-2" }, true, undefined, "run1"); }).toThrow();
    expect(reopened.getDefinition(watch.id)).toMatchObject({ watchState: state, enabled: true, nextRunAt: next });
  });
  it("persists reversible archives separately from deletions across reopen", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-web-automation-archive-"));
    tempRoots.push(root);
    const path = join(root, "automations.sqlite");
    const first = new AutomationStore(path);
    stores.push(first);
    const automation = first.insertDefinition(definition({ enabled: true, testedRevision: 1, nextRunAt: "2026-07-24T12:00:00.000Z" }));
    const archived = first.setDefinitionArchived(automation.id, automation.projectId, automation.workspaceId, 1, true, "2026-07-24T12:01:00.000Z");
    expect(archived).toMatchObject({ enabled: false, revision: 2, testedRevision: 2, archivedAt: "2026-07-24T12:01:00.000Z" });
    first.close();
    const reopened = new AutomationStore(path);
    stores.push(reopened);
    expect(reopened.getDefinition(automation.id)).toEqual(archived);
    expect(reopened.listDefinitions(automation.projectId, automation.workspaceId)).toEqual([archived]);
    expect(reopened.listDueDefinitions("2099-01-01T00:00:00.000Z")).toEqual([]);
    expect(() => reopened.claimScheduledOccurrence(automation, undefined, automation.createdAt, "stale-schedule")).toThrow("schedule changed");
    expect(() => reopened.setDefinitionArchived(automation.id, automation.projectId, automation.workspaceId, 1, false, automation.createdAt)).toThrow("changed by another client");
    const restored = reopened.setDefinitionArchived(automation.id, automation.projectId, automation.workspaceId, 2, false, "2026-07-24T12:02:00.000Z");
    expect(restored).toMatchObject({ enabled: false, revision: 3, testedRevision: 3 });
    expect(restored.archivedAt).toBeUndefined();
    expect(restored.nextRunAt).toBeUndefined();
    reopened.archiveDefinition(automation.id, automation.projectId, automation.workspaceId, "2026-07-24T12:03:00.000Z");
    expect(reopened.getDefinition(automation.id)).toBeUndefined();
  });

  it("opens a better-sqlite3 0.1.2 database preserving definitions, history, usage and recovery fences", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-web-automation-legacy-"));
    tempRoots.push(root);
    const path = join(root, "automations.sqlite");
    copyFileSync("src/fixtures/legacy-0.1.2.sqlite", path);
    const db = new AutomationStore(path);
    stores.push(db);
    expect(db.getDefinition("legacy-completed")).toMatchObject({
      prompt: "Retain this prompt", revision: 1, testedRevision: 1, enabled: false,
      projectId: "project-legacy", workspaceId: "workspace-legacy",
    });
    expect(db.getRun("legacy-run")).toMatchObject({
      status: "completed", sessionId: "legacy-session",
      usage: { quality: "partial", estimatedCostMicros: 123, tokens: { total: 12 } },
      attempt: { id: "legacy-attempt", status: "completed", forceStopped: false },
    });
    expect(db.costStatistics("project-legacy", "workspace-legacy")).toContainEqual({
      automationId: "legacy-completed", count: 1, priced: 1, totalMicros: 123,
    });
    expect(db.recoverInterruptedRuns("2026-07-25T12:00:00.000Z")).toMatchObject([
      { id: "legacy-interrupted", status: "unknown", attempt: { status: "unknown" } },
    ]);
    const unconfirmed = db.getDefinition("legacy-unconfirmed");
    expect(unconfirmed).toBeDefined();
    if (unconfirmed === undefined) throw new Error("Missing legacy definition");
    expect(() => db.createManualRun(unconfirmed, "unsafe-retry", "2026-07-25T12:00:00.000Z")).toThrow("unconfirmed");
    db.close();
    const reopened = new AutomationStore(path);
    stores.push(reopened);
    expect(reopened.hasUnknownRun("legacy-unconfirmed")).toBe(true);
    expect(reopened.getRun("legacy-run")?.usage?.estimatedCostMicros).toBe(123);
  });

  it("rolls back a failed v3 upgrade, preserving legacy unknowns without inventing or replaying pauses", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-web-automation-v3-")); tempRoots.push(root);
    const path = join(root, "v3.sqlite");
    copyFileSync("src/fixtures/legacy-0.1.2.sqlite", path);
    const seed = new RuntimeDatabase(path);
    seed.exec(`
      ALTER TABLE automations ADD COLUMN archived_at TEXT;
      ALTER TABLE automations ADD COLUMN watch_state TEXT;
      INSERT INTO automation_schema VALUES (2, datetime('now')), (3, datetime('now'));
      UPDATE automation_runs SET status = 'unknown', completed_at = queued_at, error = 'old error';
      UPDATE automation_attempts SET status = 'unknown';
      UPDATE automations SET enabled = 1 WHERE id = 'legacy-completed';
      CREATE TRIGGER reject_upgrade BEFORE INSERT ON automation_schema BEGIN SELECT RAISE(ABORT, 'upgrade failed'); END;
    `);
    try {
      expect(() => new AutomationStore(path)).toThrow("upgrade failed");
      expect(seed.prepare("SELECT MAX(version) AS version FROM automation_schema").get()).toEqual({ version: 3 });
      expect(seed.prepare("SELECT name FROM sqlite_schema WHERE name = 'automation_events'").get()).toBeUndefined();
      expect(seed.prepare("SELECT name FROM pragma_table_info('automation_runs') WHERE name = 'reconciled_at'").get()).toBeUndefined();
      seed.exec("DROP TRIGGER reject_upgrade");
    } finally { seed.close(); }
    const db = new AutomationStore(path); stores.push(db);
    const at = "2026-07-25T12:00:00.000Z";
    expect(db.diagnostics("legacy-completed").history).toEqual([]);
    expect(db.recoverInterruptedRuns(at)).toEqual([]);
    expect(db.getDefinition("legacy-completed")).toMatchObject({ enabled: false, updatedAt: at });
    const diagnostics = db.diagnostics("legacy-completed");
    expect(diagnostics.history).toEqual([{ reason: "execution_unconfirmed", source: "recovery", at, runId: "legacy-run", revision: 1 }]);
    expect(diagnostics.blocker).toMatchObject({ runId: "legacy-run", sessionId: "legacy-session" });
    expect(db.diagnostics("legacy-unconfirmed").history).toEqual([]);
    expect(db.hasUnknownRun("legacy-unconfirmed")).toBe(true);
    db.close();
    const reopened = new AutomationStore(path); stores.push(reopened);
    reopened.recoverInterruptedRuns("2026-07-26T12:00:00.000Z");
    expect(reopened.diagnostics("legacy-completed")).toEqual(diagnostics);
    expect(reopened.getDefinition("legacy-completed")?.updatedAt).toBe(at);
    expect(reopened.getRun("legacy-run")).toMatchObject({ status: "unknown", error: "old error" });
  });

  it("atomically reconciles only the newest blocker across connections and restart", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-web-automation-reconcile-")); tempRoots.push(root);
    const path = join(root, "automations.sqlite");
    const first = new AutomationStore(path);
    const second = new AutomationStore(path);
    stores.push(first, second);
    const automation = first.insertDefinition(definition());
    const { id, projectId, workspaceId, createdAt: at } = automation;
    const args = [id, projectId, workspaceId] as const;
    first.createManualRun(automation, "older", at);
    first.requestCancellation("older", "user", at);
    first.createManualRun(automation, "newer", at);
    first.markRunStarting("newer", "attempt", at);
    const restart = "2026-07-24T12:01:00.000Z";
    const [unknown] = first.recoverInterruptedRuns(restart);
    expect(first.getDefinition(id)?.updatedAt).toBe(restart);
    expect(first.diagnostics(id).history[0]).toEqual({ source: "recovery", at: restart, reason: "daemon_restart", revision: 1, runId: "newer" });
    const seed = new RuntimeDatabase(path);
    const reconciledAt = "2026-07-24T12:02:00.000Z";
    try {
      seed.exec(`UPDATE automation_runs SET status = 'unknown' WHERE id = 'older';
        CREATE TRIGGER reject_event BEFORE INSERT ON automation_events BEGIN SELECT RAISE(ABORT, 'event failed'); END;`);
      expect(() => first.reconcile(...args, 1, "older", reconciledAt)).toThrow("current unconfirmed blocker");
      expect(() => first.reconcile(...args, 1, "newer", reconciledAt)).toThrow("event failed");
      expect(second.getDefinition(id)?.revision).toBe(1);
      expect(second.diagnostics(id).blocker?.runId).toBe("newer");
      seed.exec("DROP TRIGGER reject_event");
    } finally { seed.close(); }
    const saved = first.reconcile(...args, 1, "newer", reconciledAt);
    expect(() => second.reconcile(...args, 1, "newer", reconciledAt)).toThrow("changed");
    expect(() => second.createManualRun(automation, "stale", at)).toThrow("changed");
    expect(() => second.createManualRun(saved, "unsafe", at)).toThrow("unconfirmed");
    expect(second.diagnostics(id).blocker?.runId).toBe("older");
    first.close(); second.close();
    const reopened = new AutomationStore(path); stores.push(reopened);
    reopened.recoverInterruptedRuns(reconciledAt);
    expect(reopened.diagnostics(id).blocker?.runId).toBe("older");
    const ready = reopened.reconcile(...args, 2, "older", reconciledAt);
    expect(reopened.hasUnknownRun(id)).toBe(false);
    expect(reopened.listQueuedRuns()).toEqual([]);
    reopened.close();
    const final = new AutomationStore(path); stores.push(final);
    final.recoverInterruptedRuns("2026-07-24T12:03:00.000Z");
    expect(final.getRun("newer")).toEqual(unknown);
    expect(final.getDefinition(id)).toEqual(ready);
    expect(final.diagnostics(id).history.map((event) => event.reason)).toEqual(["reconciled", "reconciled", "daemon_restart", "draft"]);
    expect(final.createManualRun(ready, "explicit", reconciledAt).status).toBe("queued");
  });

  it("invalidates an operator confirmation when recovery learns a session identity late", () => {
    const db = new AutomationStore(":memory:"); stores.push(db);
    const saved = db.insertDefinition(definition());
    const { id, projectId, workspaceId, createdAt: at } = saved;
    db.createManualRun(saved, "late", at);
    db.markRunStarting("late", "attempt", at);
    db.recoverInterruptedRuns(at);
    expect(db.diagnostics(id).blocker?.sessionId).toBeUndefined();
    db.recordSession("late", "newly-known", at);
    db.recordSession("late", "newly-known", at);
    expect(db.diagnostics(id).history[0]).toMatchObject({ reason: "session_identified", revision: 2 });
    expect(() => db.reconcile(id, projectId, workspaceId, 1, "late", at, "newly-known")).toThrow("changed");
    expect(db.hasUnknownRun(id)).toBe(true);
    expect(db.reconcile(id, projectId, workspaceId, 2, "late", at, "newly-known").enabled).toBe(false);
  });

  it("rejects reconciliation with active or queued work, and never starts a blocked queue entry", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-web-automation-blocked-queue-")); tempRoots.push(root);
    const path = join(root, "automations.sqlite");
    const db = new AutomationStore(path); stores.push(db);
    const automation = db.insertDefinition(definition());
    const { id, projectId, workspaceId, createdAt: at } = automation;
    db.createManualRun(automation, "blocking", at);
    db.requestCancellation("blocking", "user", at);
    db.createManualRun(automation, "other", at);
    const seed = new RuntimeDatabase(path);
    try {
      seed.exec("UPDATE automation_runs SET status = 'unknown' WHERE id = 'blocking'");
      expect(db.listQueuedRuns()).toEqual([]);
      expect(db.markRunStarting("other", "forbidden", at)).toBeUndefined();
      for (const status of ["queued", "starting", "running", "cancelling"]) {
        seed.prepare("UPDATE automation_runs SET status = ? WHERE id = 'other'").run(status);
        expect(db.diagnostics(id).activeRunId).toBe("other");
        expect(() => db.reconcile(id, projectId, workspaceId, 1, "blocking", at)).toThrow("active or queued");
      }
      seed.exec("UPDATE automation_runs SET status = 'cancelled' WHERE id = 'other'; UPDATE automations SET archived_at = created_at");
      expect(() => db.reconcile(id, projectId, workspaceId, 1, "blocking", at)).toThrow("unarchived");
      expect(db.getDefinition(id)?.revision).toBe(1);
      expect(db.hasUnknownRun(id)).toBe(true);
    } finally { seed.close(); }
  });

  it("enforces occurrence and overlap guards across independent connections", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-web-automation-connections-"));
    tempRoots.push(root);
    const path = join(root, "automations.sqlite");
    const first = new AutomationStore(path);
    const second = new AutomationStore(path);
    stores.push(first, second);
    const at = "2026-07-24T12:00:00.000Z";
    const automation = first.insertDefinition(definition({ enabled: true, nextRunAt: at }));
    first.claimScheduledOccurrence(automation, "2026-07-25T12:00:00.000Z", at, "scheduled-first");
    expect(() => second.claimScheduledOccurrence(automation, "2026-07-25T12:00:00.000Z", at, "scheduled-second")).toThrow("schedule changed");
    expect(() => second.createManualRun(automation, "manual-overlap", at)).toThrow("active run");
    expect(second.listRuns(automation.projectId, automation.workspaceId)).toHaveLength(1);
    const next = second.getDefinition(automation.id);
    if (next?.nextRunAt === undefined) throw new Error("Missing next occurrence");
    expect(second.diagnostics(automation.id).history).toHaveLength(1);
    second.claimScheduledOccurrence(next, undefined, next.nextRunAt, "last");
    expect(first.diagnostics(automation.id).history[0]).toEqual({ source: "scheduler", at: next.nextRunAt, revision: 1, reason: "schedule_ended", runId: "last" });
  });

  it("aggregates costs across retained history independently of the run list limit and scope", () => {
    const db = store();
    const automation = db.insertDefinition(definition());
    const at = "2026-07-24T12:01:00.000Z";
    for (let i = 0; i < 202; i++) {
      const id = `cost-${String(i)}`;
      db.createManualRun(automation, id, at);
      db.markRunStarting(id, `attempt-${id}`, at);
      db.finishRun(id, { status: "completed", completedAt: at, ...(i === 0 ? {} : { usage: {
        scope: "root_session", quality: "estimated", capturedAt: at,
        tokens: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 }, estimatedCostMicros: i === 1 ? 0 : 100,
      } }) });
    }
    expect(db.listRuns("project-1", "workspace-1")).toHaveLength(200);
    expect(db.costStatistics("project-1", "workspace-1")).toEqual([{ automationId: automation.id, count: 202, priced: 201, totalMicros: 20000 }]);
    expect(db.costStatistics("other", "workspace-1")).toEqual([]);
    expect(db.costStatistics("project-1", "other")).toEqual([]);
  });

  it("pages distinct exact scoped sessions across more than 500 runs and absent IDs", () => {
    const db = store();
    const automation = db.insertDefinition(definition());
    const other = db.insertDefinition(definition({ id: "other", name: "Other", projectId: "other-project" }));
    const at = automation.createdAt;
    for (let i = 0; i < 505; i++) {
      const id = `run-${String(i)}`;
      const queuedAt = new Date(Date.parse(at) + i * 1000).toISOString();
      db.createManualRun(automation, id, queuedAt);
      db.markRunStarting(id, `attempt-${id}`, at);
      if (i < 2) db.recordSession(id, "A-exact-old-session");
      db.finishRun(id, { status: "completed", completedAt: at });
    }
    db.createManualRun(other, "other-run", at); db.recordSession("other-run", "must-not-archive");
    expect(db.listRuns(automation.projectId, automation.workspaceId, { automationId: automation.id, limit: 9999 })).toHaveLength(500);
    expect(db.listRuns(automation.projectId, automation.workspaceId, { automationId: automation.id, limit: 500 }).every((run) => run.sessionId === undefined)).toBe(true);
    expect(db.sessionArchivePage(automation.id, automation.projectId, automation.workspaceId)).toEqual(["A-exact-old-session"]);
    expect(db.sessionArchivePage(automation.id, automation.projectId, automation.workspaceId, "A-exact-old-session")).toEqual([]);
    expect(db.sessionArchivePage(automation.id, automation.projectId, automation.workspaceId, "C-extra-attempt")).toEqual([]);
    expect(db.sessionArchivePage(automation.id, "other-project", automation.workspaceId)).toEqual([]);
    expect(db.sessionArchivePage(automation.id, automation.projectId, "other-workspace")).toEqual([]);
  });

  it("checks every attempt for the exact blocked run and refuses conflicting identities", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-web-attempt-blocker-")); tempRoots.push(root);
    const path = join(root, "fixture.sqlite");
    const db = new AutomationStore(path); stores.push(db);
    const automation = db.insertDefinition(definition());
    const { id, createdAt: at, projectId, workspaceId } = automation;
    db.createManualRun(automation, "unrelated", at);
    db.markRunStarting("unrelated", "previous", at);
    db.recordSession("unrelated", "previous-session");
    db.finishRun("unrelated", { status: "failed", completedAt: at });
    db.createManualRun(automation, "blocked", at);
    db.markRunStarting("blocked", "attempt", at);
    db.finishRun("blocked", { status: "unknown", completedAt: at });
    const seed = new RuntimeDatabase(path);
    try {
      seed.exec(`
        UPDATE automation_attempts SET session_id = 'attempt-only' WHERE id = 'attempt';
        INSERT INTO automation_attempts(id, run_id, attempt_number, status) VALUES ('latest', 'blocked', 2, 'unknown');
      `);
      expect(db.diagnostics(id).blocker).toEqual({ runId: "blocked", sessionId: "attempt-only", at });
      seed.exec("UPDATE automation_runs SET session_id = 'attempt-only' WHERE id = 'blocked'");
      expect(db.diagnostics(id).blocker).toEqual({ runId: "blocked", sessionId: "attempt-only", at });
      seed.exec("UPDATE automation_attempts SET session_id = 'different' WHERE id = 'latest'");
      expect(db.diagnostics(id).blocker).toEqual({ runId: "blocked", ambiguousSession: true, at });
      expect(() => db.reconcile(id, projectId, workspaceId, 1, "blocked", at)).toThrow("ambiguous session");
      expect(db.getDefinition(id)?.revision).toBe(1);
      expect(db.hasUnknownRun(id)).toBe(true);
    } finally { seed.close(); }
  });

  it("includes identities unique to any retained attempt", () => {
    const root = mkdtempSync(join(tmpdir(), "archive-attempts-")); tempRoots.push(root);
    const path = join(root, "fixture.sqlite");
    const db = new AutomationStore(path); stores.push(db);
    const automation = db.insertDefinition(definition());
    db.createManualRun(automation, "run", automation.createdAt);
    db.markRunStarting("run", "attempt", automation.createdAt);
    db.recordSession("run", "A-run-session");
    const fixture = new RuntimeDatabase(path);
    fixture.transaction(() => {
      fixture.prepare("UPDATE automation_attempts SET session_id = ? WHERE id = ?").run("B-attempt-only", "attempt");
      fixture.prepare("INSERT INTO automation_attempts(id, run_id, attempt_number, status, session_id) VALUES (?, ?, ?, ?, ?)").run("earlier-attempt", "run", 2, "completed", "C-extra-attempt");
    })();
    fixture.close();
    expect(db.sessionArchivePage(automation.id, automation.projectId, automation.workspaceId)).toEqual(["A-run-session", "B-attempt-only"]);
    expect(db.sessionArchivePage(automation.id, automation.projectId, automation.workspaceId, "A-run-session")).toEqual(["B-attempt-only", "C-extra-attempt"]);
  });

  it("uses the host-selected database path without a plugin owner file", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-web-automation-store-"));
    tempRoots.push(root);
    const path = join(root, "automations.sqlite");
    const durable = new AutomationStore(path);
    stores.push(durable);
    durable.insertDefinition(definition());
    expect(existsSync(path)).toBe(true);
    expect(existsSync(`${path}.owner`)).toBe(false);
  });

  it("persists scoped definitions and rejects duplicate active names", () => {
    const db = store();
    db.insertDefinition(definition());

    expect(db.listDefinitions("project-1", "workspace-1")).toEqual([definition()]);
    expect(() => db.insertDefinition(definition({ id: "automation-2" }))).toThrow("already exists");
    expect(db.listDefinitions("other", "workspace-1")).toEqual([]);
  });

  it("guards revisions and retains immutable run snapshots", () => {
    const db = store();
    const original = db.insertDefinition(definition({ testedRevision: 1 }));
    const run = db.createManualRun(original, "run-1", "2026-07-24T12:01:00.000Z");
    const updated = { ...original, prompt: "A changed prompt", revision: 2, enabled: false, updatedAt: "2026-07-24T12:02:00.000Z" };
    delete updated.testedRevision;
    db.replaceDefinition(updated, 1);

    expect(db.getRun(run.id)).toMatchObject({ automationRevision: 1, prompt: "Review the repository" });
    expect(() => db.replaceDefinition({ ...updated, revision: 3 }, 1)).toThrow("changed by another client");
  });

  it("forbids overlap and makes cancellation idempotent", () => {
    const db = store();
    const automation = db.insertDefinition(definition());
    const run = db.createManualRun(automation, "run-1", "2026-07-24T12:01:00.000Z");

    expect(() => db.createManualRun(automation, "run-2", "2026-07-24T12:01:01.000Z")).toThrow("active run");
    expect(db.requestCancellation(run.id, "user", "2026-07-24T12:01:02.000Z")).toMatchObject({ status: "cancelled", cancellationKind: "user" });
    expect(db.requestCancellation(run.id, "user", "2026-07-24T12:01:03.000Z")).toMatchObject({ status: "cancelled", completedAt: "2026-07-24T12:01:02.000Z" });
  });

  it("preserves the first cancellation intent when user cancel and timeout race", () => {
    const db = store();
    const automation = db.insertDefinition(definition());
    db.createManualRun(automation, "run-1", "2026-07-24T12:01:00.000Z");
    db.markRunStarting("run-1", "attempt-1", "2026-07-24T12:01:01.000Z");
    expect(db.markRunStarting("run-1", "attempt-duplicate", "2026-07-24T12:01:01.500Z")).toBeUndefined();
    db.markRunRunning("run-1", {
      sessionId: "session-1",
      startedAt: "2026-07-24T12:01:02.000Z",
      deadlineAt: "2026-07-24T13:01:02.000Z",
    });

    db.requestCancellation("run-1", "user", "2026-07-24T12:01:03.000Z");
    const raced = db.requestCancellation("run-1", "timeout", "2026-07-24T12:01:04.000Z");

    expect(raced).toMatchObject({ status: "cancelling", cancellationKind: "user", reason: "user", cancelRequestedAt: "2026-07-24T12:01:03.000Z" });
  });

  it("freezes terminal root usage and ignores late terminal rewrites", () => {
    const db = store();
    const automation = db.insertDefinition(definition());
    db.createManualRun(automation, "run-1", "2026-07-24T12:01:00.000Z");
    db.markRunStarting("run-1", "attempt-1", "2026-07-24T12:01:01.000Z");
    db.markRunRunning("run-1", {
      sessionId: "session-1",
      actualModel: { provider: "test", id: "model", name: "Test Model", thinkingLevels: ["medium"] },
      actualThinkingLevel: "medium",
      startedAt: "2026-07-24T12:01:02.000Z",
      deadlineAt: "2026-07-24T13:01:02.000Z",
    });
    const usage: AutomationUsageSnapshot = {
      scope: "root_session",
      quality: "estimated",
      tokens: { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, total: 17 },
      estimatedCostMicros: 1234,
      capturedAt: "2026-07-24T12:02:00.000Z",
    };

    const completed = db.finishRun("run-1", { status: "completed", completedAt: "2026-07-24T12:02:00.000Z", usage });
    db.finishRun("run-1", { status: "failed", completedAt: "2026-07-24T12:03:00.000Z", error: "late" });

    expect(db.getRun("run-1")).toEqual(completed);
    expect(completed).toMatchObject({ status: "completed", usage, attempt: { status: "completed", usage } });
    expect(db.getDefinition(automation.id)).toMatchObject({ testedRevision: automation.revision });
  });

  it("refuses deletion until reconciliation and preserves unknown history across reopen", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-web-automation-archive-"));
    tempRoots.push(root);
    const path = join(root, "automations.sqlite");
    const db = new AutomationStore(path);
    stores.push(db);
    const automation = db.insertDefinition(definition());
    db.createManualRun(automation, "unknown-run", "2026-07-24T12:01:00.000Z");
    db.markRunStarting("unknown-run", "attempt-1", "2026-07-24T12:01:01.000Z");
    db.markRunRunning("unknown-run", { sessionId: "old-session", startedAt: "2026-07-24T12:01:02.000Z", deadlineAt: "2026-07-24T13:01:02.000Z" });
    const history = db.finishRun("unknown-run", { status: "unknown", reason: "daemon_restart", error: "Unconfirmed old work", completedAt: "2026-07-24T12:02:00.000Z" });

    expect(db.hasActiveRun(automation.id)).toBe(false);
    expect(db.hasUnknownRun(automation.id)).toBe(true);
    expect(db.diagnostics(automation.id).history[0]).toMatchObject({ runId: history.id, reason: "daemon_restart", source: "recovery" });
    const at = "2026-07-24T12:03:00.000Z";
    expect(() => db.archiveDefinition(automation.id, automation.projectId, automation.workspaceId, at)).toThrow("unconfirmed");
    db.reconcile(automation.id, automation.projectId, automation.workspaceId, 1, history.id, at, "old-session");
    expect(() => db.archiveDefinition(automation.id, automation.projectId, automation.workspaceId, at, 1)).toThrow("changed");
    expect(db.archiveDefinition(automation.id, automation.projectId, automation.workspaceId, at, 2)).toBe(true);
    expect(db.getDefinition(automation.id)).toBeUndefined();
    expect(db.listDefinitions(automation.projectId, automation.workspaceId)).toEqual([]);
    expect(db.listRuns(automation.projectId, automation.workspaceId)).toEqual([history]);
    db.close();

    const reopened = new AutomationStore(path);
    stores.push(reopened);
    reopened.recoverInterruptedRuns("2026-07-24T12:04:00.000Z");
    expect(reopened.getDefinition(automation.id)).toBeUndefined();
    expect(reopened.getRun(history.id)).toEqual(history);
    expect(reopened.listDueDefinitions("2026-07-25T12:00:00.000Z")).toEqual([]);
    expect(reopened.listQueuedRuns()).toEqual([]);
  });

  it.each(["queued", "starting", "running", "cancelling"] as const)("refuses to archive genuinely %s work", (status) => {
    const db = store();
    const automation = db.insertDefinition(definition());
    db.createManualRun(automation, "active-run", "2026-07-24T12:01:00.000Z");
    if (status !== "queued") db.markRunStarting("active-run", "attempt-1", "2026-07-24T12:01:01.000Z");
    if (status === "running" || status === "cancelling") db.markRunRunning("active-run", { sessionId: "session", startedAt: "2026-07-24T12:01:02.000Z", deadlineAt: "2026-07-24T13:01:02.000Z" });
    if (status === "cancelling") db.requestCancellation("active-run", "user", "2026-07-24T12:01:03.000Z");
    expect(db.hasActiveRun(automation.id)).toBe(true);
    expect(() => db.archiveDefinition(automation.id, automation.projectId, automation.workspaceId, "2026-07-24T12:02:00.000Z")).toThrow("active run");
    expect(db.getDefinition(automation.id)).toEqual(automation);
    expect(db.getRun("active-run")).toMatchObject({ status });
  });

  it("still blocks manual and scheduled admission for unknown work", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-web-automation-unknown-")); tempRoots.push(root);
    const path = join(root, "automations.sqlite");
    const db = new AutomationStore(path); stores.push(db);
    const automation = db.insertDefinition(definition());
    db.createManualRun(automation, "unknown-run", "2026-07-24T12:01:00.000Z");
    db.markRunStarting("unknown-run", "attempt-1", "2026-07-24T12:01:01.000Z");
    db.finishRun("unknown-run", { status: "unknown", completedAt: "2026-07-24T12:02:00.000Z" });
    expect(() => db.createManualRun(automation, "retry", "2026-07-24T12:03:00.000Z")).toThrow("unconfirmed");
    const due = { ...automation, enabled: true, nextRunAt: "2026-07-24T12:04:00.000Z" };
    expect(() => db.replaceDefinition(due, automation.revision)).toThrow("unconfirmed");
    // Even a legacy enabled row must not admit new execution.
    const fixture = new RuntimeDatabase(path);
    fixture.prepare("UPDATE automations SET enabled = 1, next_run_at = ? WHERE id = ?").run(due.nextRunAt, due.id);
    fixture.close();
    expect(() => db.reconcile(due.id, due.projectId, due.workspaceId, 1, "unknown-run", due.nextRunAt)).toThrow("paused");
    expect(db.claimScheduledOccurrence(due, "2026-07-25T12:04:00.000Z", "2026-07-24T12:04:00.000Z", "scheduled")).toMatchObject({ status: "skipped" });
    expect(db.listQueuedRuns()).toEqual([]);
    expect(db.getRun("unknown-run")).toMatchObject({ status: "unknown" });
  });

  it("recovers ambiguous in-flight attempts as unknown without rerunning queued work", () => {
    const db = store();
    const automation = db.insertDefinition(definition());
    db.createManualRun(automation, "running", "2026-07-24T12:01:00.000Z");
    db.markRunStarting("running", "attempt-1", "2026-07-24T12:01:01.000Z");
    const other = db.insertDefinition(definition({ id: "automation-2", name: "Other" }));
    db.createManualRun(other, "queued", "2026-07-24T12:01:00.000Z");

    expect(db.recoverInterruptedRuns("2026-07-24T12:05:00.000Z")).toMatchObject([{ id: "running", status: "unknown", reason: "daemon_restart" }]);
    expect(db.getRun("queued")).toMatchObject({ status: "queued" });
  });
});
