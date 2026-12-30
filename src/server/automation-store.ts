import type { AutomationDiagnostics, AutomationEvent } from "../browser/contracts.js";
import { parseWatch, type WatchState } from "../browser/watch.js";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { RuntimeDatabase } from "./sqlite.js";
import type { SQLInputValue } from "node:sqlite";
import type {
  AutomationAttempt,
  AutomationAttemptStatus,
  AutomationDefinition,
  AutomationModelPolicy,
  AutomationRun,
  AutomationRunStatus,
  AutomationThinkingPolicy,
  AutomationTrigger,
  AutomationUsageSnapshot,
  AutomationModel,
} from "./contracts.js";

const ACTIVE_RUN_STATUSES: readonly AutomationRunStatus[] = ["queued", "starting", "running", "cancelling"];
const TERMINAL_RUN_STATUSES: readonly AutomationRunStatus[] = ["completed", "failed", "cancelled", "timed_out", "skipped", "unknown"];

interface AutomationRow {
  id: string;
  project_id: string;
  workspace_id: string;
  workspace_path: string;
  name: string;
  description: string | null;
  prompt: string;
  enabled: number;
  archived_at: string | null;
  revision: number;
  tested_revision: number | null;
  watch_state: string | null;
  trigger_json: string;
  model_json: string;
  thinking_json: string;
  timeout_ms: number;
  abort_grace_ms: number;
  next_run_at: string | null;
  created_at: string;
  updated_at: string;
}

interface RunRow {
  id: string;
  automation_id: string;
  automation_revision: number;
  automation_name: string;
  project_id: string;
  workspace_id: string;
  workspace_path: string;
  source: string;
  scheduled_for: string;
  status: string;
  prompt: string;
  trigger_json: string;
  configured_model_json: string;
  configured_thinking_json: string;
  actual_model_json: string | null;
  actual_thinking_level: string | null;
  timeout_ms: number;
  queued_at: string;
  started_at: string | null;
  completed_at: string | null;
  deadline_at: string | null;
  cancel_requested_at: string | null;
  cancellation_kind: string | null;
  session_id: string | null;
  reason: string | null;
  error: string | null;
  usage_json: string | null;
}

interface AttemptRow {
  id: string;
  run_id: string;
  attempt_number: number;
  status: string;
  session_id: string | null;
  started_at: string | null;
  completed_at: string | null;
  error: string | null;
  force_stopped: number;
  usage_json: string | null;
}

export interface AutomationDefinitionListOptions {
  limit: number;
  afterId?: string;
}

export interface AutomationRunListOptions {
  automationId?: string;
  limit?: number;
  beforeRunId?: string;
}

export class AutomationStoreConflictError extends Error {
  constructor(readonly kind: "duplicate-name" | "revision" | "active-run" | "unconfirmed-run" | "archived" | "cursor", message: string) {
    super(message);
  }
}

export class AutomationStore {
  private readonly db: RuntimeDatabase;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new RuntimeDatabase(path);
    try {
      this.db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
      if (path !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.transaction(() => { this.migrate(); })();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    if (this.db.open) this.db.close();
  }

  listDefinitions(projectId: string, workspaceId: string, options?: AutomationDefinitionListOptions): AutomationDefinition[] {
    const filter = "project_id = ? AND workspace_id = ? AND deleted_at IS NULL";
    if (options === undefined) {
      return this.db.prepare<[string, string], AutomationRow>(`
        SELECT * FROM automations WHERE ${filter} ORDER BY name COLLATE NOCASE, created_at
      `).all(projectId, workspaceId).map(automationFromRow);
    }
    const { afterId } = options;
    if (afterId !== undefined && !this.db.prepare(`SELECT 1 FROM automations WHERE ${filter} AND id = ?`).get(projectId, workspaceId, afterId)) {
      throw new AutomationStoreConflictError("cursor", "Automation definition cursor not found");
    }
    const limit = Number.isSafeInteger(options.limit) ? Math.min(Math.max(options.limit, 1), 500) : 1;
    return this.db.prepare<SQLInputValue[], AutomationRow>(`
      SELECT * FROM automations WHERE ${filter} ${afterId === undefined ? "" : "AND id > ?"}
      ORDER BY id ASC LIMIT ?
    `).all(projectId, workspaceId, ...(afterId === undefined ? [] : [afterId]), limit).map(automationFromRow);
  }

  definitionScopes(path?: string): { projectId: string; workspaceId: string }[] {
    return this.db.prepare<string[], { projectId: string; workspaceId: string }>(`
      SELECT DISTINCT project_id AS projectId, workspace_id AS workspaceId FROM automations
      WHERE deleted_at IS NULL ${path === undefined ? "" : "AND workspace_path = ?"}
      ORDER BY project_id, workspace_id
    `).all(...(path === undefined ? [] : [path]));
  }

  getDefinition(id: string): AutomationDefinition | undefined {
    const row = this.db.prepare<[string], AutomationRow>("SELECT * FROM automations WHERE id = ? AND deleted_at IS NULL").get(id);
    return row === undefined ? undefined : automationFromRow(row);
  }

  getDefinitionScoped(id: string, projectId: string, workspaceId: string): AutomationDefinition | undefined {
    const row = this.db.prepare<[string, string, string], AutomationRow>(`
      SELECT * FROM automations
      WHERE id = ? AND project_id = ? AND workspace_id = ? AND deleted_at IS NULL
    `).get(id, projectId, workspaceId);
    return row === undefined ? undefined : automationFromRow(row);
  }

  insertDefinition(definition: AutomationDefinition): AutomationDefinition {
    try {
      this.db.transaction(() => {
        this.db.prepare(`
          INSERT INTO automations (
            id, project_id, workspace_id, workspace_path, name, description, prompt, enabled,
            revision, tested_revision, trigger_json, model_json, thinking_json, timeout_ms,
            abort_grace_ms, next_run_at, created_at, updated_at, archived_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          definition.id,
          definition.projectId,
          definition.workspaceId,
          definition.workspacePath,
          definition.name,
          definition.description ?? null,
          definition.prompt,
          definition.enabled ? 1 : 0,
          definition.revision,
          definition.testedRevision ?? null,
          stringify(definition.trigger),
          stringify(definition.model),
          stringify(definition.thinking),
          definition.timeoutMs,
          definition.abortGraceMs,
          definition.nextRunAt ?? null,
          definition.createdAt,
          definition.updatedAt,
          definition.archivedAt ?? null,
        );
        this.recordEvent(definition.id, definition.createdAt, "operator", definition.enabled ? "activated" : "draft");
      })();
    } catch (error) {
      throw translateConstraint(error, `An automation named "${definition.name}" already exists`);
    }
    return definition;
  }

  replaceDefinition(definition: AutomationDefinition, expectedRevision: number, change?: "edit" | "toggle"): AutomationDefinition {
    try {
      this.db.transaction(() => {
        const current = this.getDefinitionScoped(definition.id, definition.projectId, definition.workspaceId);
        if (current?.revision !== expectedRevision) throw new AutomationStoreConflictError("revision", "Automation was changed by another client");
        if (change === "toggle" && current.enabled === definition.enabled) throw new AutomationStoreConflictError("revision", "Automation was changed by another client");
        if (definition.enabled && this.hasUnknownRun(definition.id)) throw new AutomationStoreConflictError("unconfirmed-run", "Automation blocked by unconfirmed work; inspect Sessions before enabling it");
        const result = this.db.prepare(`
          UPDATE automations SET
            workspace_path = ?, name = ?, description = ?, prompt = ?, enabled = ?, revision = ?,
            tested_revision = ?, trigger_json = ?, model_json = ?, thinking_json = ?, timeout_ms = ?,
            abort_grace_ms = ?, next_run_at = ?, updated_at = ?, watch_state = ?
          WHERE id = ? AND project_id = ? AND workspace_id = ? AND revision = ? AND deleted_at IS NULL
        `).run(
          definition.workspacePath,
          definition.name,
          definition.description ?? null,
          definition.prompt,
          definition.enabled ? 1 : 0,
          definition.revision,
          definition.testedRevision ?? null,
          stringify(definition.trigger),
          stringify(definition.model),
          stringify(definition.thinking),
          definition.timeoutMs,
          definition.abortGraceMs,
          definition.nextRunAt ?? null,
          definition.updatedAt,
          definition.watchState ? stringify(definition.watchState) : null,
          definition.id,
          definition.projectId,
          definition.workspaceId,
          expectedRevision,
        );
        if (result.changes !== 1) throw new AutomationStoreConflictError("revision", "Automation was changed by another client");
        if (change === "edit" || (change === undefined && definition.revision !== current.revision)) {
          this.recordEvent(definition.id, definition.updatedAt, "operator", definition.enabled ? "edited_enabled" : "edited_paused");
        } else if (definition.enabled !== current.enabled) {
          this.recordEvent(definition.id, definition.updatedAt, "operator", definition.enabled ? "enabled" : "paused");
        }
      })();
    } catch (error) {
      throw translateConstraint(error, `An automation named "${definition.name}" already exists`);
    }
    return definition;
  }

  archiveDefinition(id: string, projectId: string, workspaceId: string, at: string, expectedRevision?: number): boolean {
    return this.db.transaction(() => {
      const current = this.getDefinitionScoped(id, projectId, workspaceId);
      if (!current) return false;
      if (expectedRevision !== undefined && current.revision !== expectedRevision) throw new AutomationStoreConflictError("revision", "Automation was changed by another client");
      if (this.hasActiveRun(id)) throw new AutomationStoreConflictError("active-run", "Cannot delete an automation while it has an active run");
      if (this.hasUnknownRun(id)) throw new AutomationStoreConflictError("unconfirmed-run", "Cannot delete an automation with unconfirmed work; inspect Sessions first");
      const result = this.db.prepare(`
        UPDATE automations SET enabled = 0, deleted_at = ?, updated_at = ?
        WHERE id = ? AND project_id = ? AND workspace_id = ? AND deleted_at IS NULL
      `).run(at, at, id, projectId, workspaceId);
      return result.changes === 1;
    })();
  }

  setDefinitionArchived(id: string, projectId: string, workspaceId: string, expectedRevision: number, archived: boolean, at: string): AutomationDefinition {
    return this.db.transaction(() => {
      if (this.hasActiveRun(id) || this.hasUnknownRun(id)) throw new AutomationStoreConflictError("active-run", "Cannot archive or restore an automation with active or unconfirmed work");
      const result = this.db.prepare(`
        UPDATE automations SET archived_at = ?, enabled = 0, next_run_at = NULL,
          watch_state = json_remove(watch_state, '$.triggeredAt'),
          tested_revision = CASE WHEN tested_revision = revision THEN revision + 1 ELSE NULL END,
          revision = revision + 1, updated_at = ?
        WHERE id = ? AND project_id = ? AND workspace_id = ? AND revision = ? AND deleted_at IS NULL
      `).run(archived ? at : null, at, id, projectId, workspaceId, expectedRevision);
      if (result.changes !== 1) throw new AutomationStoreConflictError("revision", "Automation was changed by another client");
      const saved = this.getDefinitionScoped(id, projectId, workspaceId);
      if (!saved) throw new Error("Automation disappeared after archive change");
      this.recordEvent(id, at, "operator", archived ? "archived" : "restored");
      return saved;
    })();
  }

  listDueDefinitions(now: string): AutomationDefinition[] {
    const rows = this.db.prepare<[string], AutomationRow>(`
      SELECT * FROM automations
      WHERE deleted_at IS NULL AND archived_at IS NULL AND enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
      ORDER BY next_run_at, created_at
    `).all(now);
    return rows.map(automationFromRow);
  }

  settleWatch(definition: AutomationDefinition, state: WatchState, fire: boolean, next: string | undefined, runId: string, at = state.checkedAt): void {
    this.db.transaction(() => {
      if (this.hasActiveRun(definition.id) || this.hasUnknownRun(definition.id)) return;
      const result = this.db.prepare(`UPDATE automations SET watch_state = ?, next_run_at = ?, enabled = ?, updated_at = ?
        WHERE id = ? AND revision = ? AND enabled = 1 AND next_run_at = ? AND archived_at IS NULL AND deleted_at IS NULL`)
        .run(stringify(fire && next === undefined ? { ...state, triggeredAt: state.checkedAt } : state), next ?? null, next !== undefined ? 1 : 0, at, definition.id, definition.revision, definition.nextRunAt ?? null);
      if (result.changes !== 1) return;
      if (fire) {
        this.insertRun(runFromDefinition(definition, { id: runId, source: "scheduled", scheduledFor: definition.nextRunAt ?? state.checkedAt, queuedAt: state.checkedAt, status: "queued" }));
      }
      if (next === undefined) this.recordEvent(definition.id, at, "scheduler", fire ? "watch_triggered" : "watch_expired", fire ? runId : undefined);
    })();
  }

  claimScheduledOccurrence(definition: AutomationDefinition, nextRunAt: string | undefined, now: string, runId: string): AutomationRun {
    return this.db.transaction(() => {
      const current = this.getDefinition(definition.id);
      if (current === undefined || current.archivedAt !== undefined || !current.enabled || current.revision !== definition.revision || current.nextRunAt === undefined || current.nextRunAt !== definition.nextRunAt) {
        throw new Error("Automation schedule changed before the occurrence could be claimed");
      }
      const overlapping = this.hasActiveRun(definition.id) || this.hasUnknownRun(definition.id);
      const run = runFromDefinition(definition, {
        id: runId,
        source: "scheduled",
        scheduledFor: definition.nextRunAt ?? now,
        queuedAt: now,
        status: overlapping ? "skipped" : "queued",
        ...(overlapping ? { completedAt: now, reason: "overlap" } : {}),
      });
      this.insertRun(run);
      this.db.prepare(`
        UPDATE automations SET next_run_at = ?, enabled = ?, updated_at = ?
        WHERE id = ? AND revision = ? AND next_run_at = ?
      `).run(nextRunAt ?? null, nextRunAt === undefined ? 0 : 1, now, definition.id, definition.revision, definition.nextRunAt ?? null);
      if (nextRunAt === undefined) this.recordEvent(definition.id, now, "scheduler", current.trigger.type === "once" ? "once_consumed" : "schedule_ended", runId);
      return run;
    })();
  }

  createManualRun(definition: AutomationDefinition, runId: string, now: string): AutomationRun {
    return this.db.transaction(() => {
      const current = this.getDefinitionScoped(definition.id, definition.projectId, definition.workspaceId);
      if (current?.revision !== definition.revision) throw new AutomationStoreConflictError("revision", "Automation was changed by another client");
      if (current.archivedAt !== undefined) throw new AutomationStoreConflictError("archived", "Restore the archived automation before running it");
      if (this.hasUnknownRun(definition.id)) throw new AutomationStoreConflictError("unconfirmed-run", "Automation blocked by unconfirmed work; inspect Sessions before creating a replacement");
      if (this.hasActiveRun(definition.id)) throw new AutomationStoreConflictError("active-run", "Automation already has an active run");
      const run = runFromDefinition(definition, { id: runId, source: "manual", scheduledFor: now, queuedAt: now, status: "queued" });
      this.insertRun(run);
      return run;
    })();
  }

  listQueuedRuns(limit = 20): AutomationRun[] {
    const rows = this.db.prepare<[number], RunRow>(`
      SELECT * FROM automation_runs q WHERE status = 'queued' AND NOT EXISTS (
        SELECT 1 FROM automation_runs b WHERE b.automation_id = q.automation_id AND b.status = 'unknown' AND b.reconciled_at IS NULL
      ) ORDER BY queued_at LIMIT ?
    `).all(limit);
    return rows.map((row) => this.runFromRow(row));
  }

  listRuns(projectId: string, workspaceId: string, options: AutomationRunListOptions = {}): AutomationRun[] {
    const limit = Math.min(Math.max(options.limit ?? 200, 1), 500);
    let filter = "project_id = ? AND workspace_id = ?";
    const bindings = [projectId, workspaceId];
    if (options.automationId !== undefined) {
      filter += " AND automation_id = ?";
      bindings.push(options.automationId);
    }
    if (options.beforeRunId !== undefined) {
      const cursor = this.db.prepare<string[], { queued_at: string }>(`
        SELECT queued_at FROM automation_runs WHERE ${filter} AND id = ?
      `).get(...bindings, options.beforeRunId);
      if (!cursor) throw new AutomationStoreConflictError("cursor", "Automation run cursor not found");
      filter += " AND (queued_at, id) < (?, ?)";
      bindings.push(cursor.queued_at, options.beforeRunId);
    }
    const rows = this.db.prepare<SQLInputValue[], RunRow>(`
      SELECT * FROM automation_runs WHERE ${filter} ORDER BY queued_at DESC, id DESC LIMIT ?
    `).all(...bindings, limit);
    return rows.map((row) => this.runFromRow(row));
  }

  /** Exact retained identities, including every attempt, independent of the UI history cap. */
  sessionArchivePage(automationId: string, projectId: string, workspaceId: string, after = ""): string[] {
    return this.db.prepare<[string, string, string, string], { sessionId: string }>(`
      WITH scoped_runs AS (
        SELECT id, session_id FROM automation_runs
        WHERE automation_id = ? AND project_id = ? AND workspace_id = ?
      ), identities AS (
        SELECT session_id FROM scoped_runs
        UNION SELECT a.session_id FROM automation_attempts a JOIN scoped_runs r ON r.id = a.run_id
      )
      SELECT session_id AS sessionId FROM identities
      WHERE session_id IS NOT NULL AND session_id > ?
      ORDER BY session_id COLLATE BINARY LIMIT 2
    `).all(automationId, projectId, workspaceId, after).map((row) => row.sessionId);
  }

  costStatistics(projectId: string, workspaceId: string): { automationId: string; count: number; priced: number; totalMicros: number }[] {
    return this.db.prepare<[string, string], { automationId: string; count: number; priced: number; totalMicros: number }>(`
      SELECT automation_id AS automationId, COUNT(*) AS count,
        COUNT(json_extract(usage_json, '$.estimatedCostMicros')) AS priced,
        COALESCE(SUM(json_extract(usage_json, '$.estimatedCostMicros')), 0) AS totalMicros
      FROM automation_runs WHERE project_id = ? AND workspace_id = ?
      GROUP BY automation_id
    `).all(projectId, workspaceId);
  }

  getRun(id: string): AutomationRun | undefined {
    const row = this.db.prepare<[string], RunRow>("SELECT * FROM automation_runs WHERE id = ?").get(id);
    return row === undefined ? undefined : this.runFromRow(row);
  }

  getRunScoped(id: string, projectId: string, workspaceId: string): AutomationRun | undefined {
    const row = this.db.prepare<[string, string, string], RunRow>(`
      SELECT * FROM automation_runs WHERE id = ? AND project_id = ? AND workspace_id = ?
    `).get(id, projectId, workspaceId);
    return row === undefined ? undefined : this.runFromRow(row);
  }

  markRunStarting(runId: string, attemptId: string, at: string): AutomationRun | undefined {
    return this.db.transaction(() => {
      const result = this.db.prepare(`
        UPDATE automation_runs SET status = 'starting' WHERE id = ? AND status = 'queued' AND NOT EXISTS (
          SELECT 1 FROM automation_runs b WHERE b.automation_id = automation_runs.automation_id AND b.status = 'unknown' AND b.reconciled_at IS NULL
        )
      `).run(runId);
      if (result.changes !== 1) return undefined;
      this.db.prepare(`
        INSERT INTO automation_attempts (id, run_id, attempt_number, status, started_at)
        VALUES (?, ?, 1, 'starting', ?)
      `).run(attemptId, runId, at);
      return this.requireRun(runId);
    })();
  }

  markRunRunning(runId: string, input: {
    sessionId: string;
    actualModel?: AutomationModel;
    actualThinkingLevel?: string;
    startedAt: string;
    deadlineAt: string;
  }): AutomationRun | undefined {
    return this.db.transaction(() => {
      const result = this.db.prepare(`
        UPDATE automation_runs SET status = CASE WHEN status = 'starting' THEN 'running' ELSE status END,
          session_id = ?, actual_model_json = ?, actual_thinking_level = ?, started_at = ?, deadline_at = ?
        WHERE id = ? AND status IN ('starting', 'cancelling')
      `).run(
        input.sessionId,
        input.actualModel === undefined ? null : stringify(input.actualModel),
        input.actualThinkingLevel ?? null,
        input.startedAt,
        input.deadlineAt,
        runId,
      );
      if (result.changes !== 1) return undefined;
      this.db.prepare(`
        UPDATE automation_attempts SET status = CASE WHEN status = 'starting' THEN 'running' ELSE status END,
          session_id = ?, started_at = ?
        WHERE run_id = ? AND attempt_number = 1 AND status IN ('starting', 'aborting')
      `).run(input.sessionId, input.startedAt, runId);
      return this.requireRun(runId);
    })();
  }

  recordSession(runId: string, sessionId: string, at = new Date().toISOString()): void {
    this.db.transaction(() => {
      const late = this.db.prepare<[string, string], { automation_id: string }>(`
        SELECT automation_id FROM automation_runs WHERE id = ? AND status = 'unknown'
          AND reconciled_at IS NULL AND session_id IS NOT ?
      `).get(runId, sessionId);
      this.db.prepare("UPDATE automation_runs SET session_id = ? WHERE id = ?").run(sessionId, runId);
      this.db.prepare("UPDATE automation_attempts SET session_id = ? WHERE run_id = ?").run(sessionId, runId);
      // A confirmation made before the session became known must not apply to it.
      if (late) {
        this.db.prepare("UPDATE automations SET revision = revision + 1, updated_at = ? WHERE id = ?").run(at, late.automation_id);
        this.recordEvent(late.automation_id, at, "recovery", "session_identified", runId);
      }
    })();
  }

  private blockingRun(automationId: string) {
    return this.db.prepare<[string], Pick<RunRow, "id" | "reason" | "project_id" | "workspace_id"> & { at: string }>(`
      SELECT id, reason, project_id, workspace_id, COALESCE(completed_at, queued_at) AS at
      FROM automation_runs WHERE automation_id = ? AND status = 'unknown' AND reconciled_at IS NULL
      ORDER BY at DESC, id DESC LIMIT 1
    `).get(automationId);
  }

  /** The saved origin is a verification target, never an automation-created session to archive. */
  private verificationSession(runId: string): { sessionId?: string; ambiguousSession?: boolean } {
    const identities = this.db.prepare<[string, string, string], { sessionId: string }>(`
      WITH identities(session_id) AS (
        SELECT session_id FROM automation_runs WHERE id = ?
        UNION ALL SELECT session_id FROM automation_attempts WHERE run_id = ?
        UNION ALL SELECT json_extract(trigger_json, '$.originSessionId') FROM automation_runs
          WHERE id = ? AND json_extract(trigger_json, '$.type') = 'watch'
      )
      SELECT DISTINCT session_id AS sessionId FROM identities WHERE session_id IS NOT NULL LIMIT 2
    `).all(runId, runId, runId);
    if (identities.length > 1) return { ambiguousSession: true };
    return identities[0] ?? {};
  }

  hasUnknownRun(automationId: string): boolean {
    return this.blockingRun(automationId) !== undefined;
  }

  diagnostics(automationId: string): AutomationDiagnostics {
    const events = this.db.prepare<[string], Omit<AutomationEvent, "runId"> & { run_id: string | null }>(`
      SELECT at, reason, source, revision, run_id FROM automation_events
      WHERE automation_id = ? ORDER BY id DESC LIMIT 10
    `).all(automationId);
    const diagnostics: AutomationDiagnostics = {
      history: events.map(({ run_id, ...event }) => run_id === null ? event : { ...event, runId: run_id }),
    };
    const blocker = this.blockingRun(automationId);
    if (blocker) {
      diagnostics.blocker = { runId: blocker.id, at: blocker.at, ...this.verificationSession(blocker.id) };
      if (blocker.reason !== null) diagnostics.blocker.reason = blocker.reason;
    }
    const activeRunId = this.activeRunId(automationId);
    if (activeRunId !== undefined) diagnostics.activeRunId = activeRunId;
    return diagnostics;
  }

  reconcile(id: string, projectId: string, workspaceId: string, expectedRevision: number, runId: string, at: string, verifiedSessionId?: string): AutomationDefinition {
    return this.db.transaction(() => {
      const current = this.getDefinitionScoped(id, projectId, workspaceId);
      if (current?.revision !== expectedRevision) throw new AutomationStoreConflictError("revision", "Automation was changed by another client");
      if (current.enabled || current.nextRunAt !== undefined || current.archivedAt !== undefined) {
        throw new AutomationStoreConflictError("unconfirmed-run", "Reconciliation requires a paused, unarchived automation");
      }
      if (this.hasActiveRun(id)) throw new AutomationStoreConflictError("active-run", "Cannot reconcile while an automation has active or queued work");
      const blocker = this.blockingRun(id);
      if (blocker?.project_id !== projectId || blocker.workspace_id !== workspaceId || blocker.id !== runId) {
        throw new AutomationStoreConflictError("unconfirmed-run", "Run is not the current unconfirmed blocker; inspect before retrying");
      }
      // A late session creation can change the recorded identity during an async host check.
      const identity = this.verificationSession(runId);
      if (identity.ambiguousSession === true) throw new AutomationStoreConflictError("unconfirmed-run", "Cannot reconcile ambiguous session identities for the blocking run");
      if (identity.sessionId !== verifiedSessionId) throw new AutomationStoreConflictError("unconfirmed-run", "Blocking session changed; inspect and verify again");
      this.db.prepare("UPDATE automation_runs SET reconciled_at = ? WHERE id = ?").run(at, runId);
      this.db.prepare(`UPDATE automations SET revision = revision + 1, tested_revision = NULL, updated_at = ? WHERE id = ?`).run(at, id);
      this.recordEvent(id, at, "operator", "reconciled", runId);
      const saved = this.getDefinitionScoped(id, projectId, workspaceId);
      if (!saved) throw new Error("Automation disappeared after reconciliation");
      return saved;
    })();
  }

  private recordEvent(id: string, at: string, source: "operator" | "scheduler" | "recovery", reason: string, runId?: string): void {
    this.db.prepare(`
      INSERT INTO automation_events (automation_id, revision, at, source, reason, run_id)
      SELECT id, revision, ?, ?, ?, ? FROM automations WHERE id = ?
    `).run(at, source, reason, runId ?? null, id);
  }

  private pauseUnconfirmed(id: string, runId: string, at: string, source: "scheduler" | "recovery", reason: "execution_unconfirmed" | "daemon_restart"): void {
    this.db.prepare("UPDATE automations SET enabled = 0, next_run_at = NULL, tested_revision = NULL, updated_at = ? WHERE id = ?").run(at, id);
    this.recordEvent(id, at, source, reason, runId);
  }

  requestCancellation(runId: string, kind: "user" | "timeout", at: string): AutomationRun {
    return this.db.transaction(() => {
      const current = this.requireRun(runId);
      if (isTerminalRunStatus(current.status)) return current;
      if (current.status === "queued") {
        this.db.prepare(`
          UPDATE automation_runs SET status = ?, completed_at = ?, cancel_requested_at = ?, cancellation_kind = ?, reason = ?
          WHERE id = ? AND status = 'queued'
        `).run(kind === "timeout" ? "timed_out" : "cancelled", at, at, kind, kind, runId);
        return this.requireRun(runId);
      }
      this.db.prepare(`
        UPDATE automation_runs SET status = 'cancelling', cancel_requested_at = COALESCE(cancel_requested_at, ?),
          cancellation_kind = COALESCE(cancellation_kind, ?), reason = COALESCE(reason, ?)
        WHERE id = ? AND status IN ('starting', 'running', 'cancelling')
      `).run(at, kind, kind, runId);
      this.db.prepare(`
        UPDATE automation_attempts SET status = 'aborting'
        WHERE run_id = ? AND status IN ('starting', 'running', 'aborting')
      `).run(runId);
      return this.requireRun(runId);
    })();
  }

  finishRun(runId: string, input: {
    status: Extract<AutomationRunStatus, "completed" | "failed" | "cancelled" | "timed_out" | "unknown">;
    completedAt: string;
    error?: string;
    reason?: string;
    usage?: AutomationUsageSnapshot;
    forceStopped?: boolean;
  }): AutomationRun {
    return this.db.transaction(() => {
      const current = this.requireRun(runId);
      if (isTerminalRunStatus(current.status)) return current;
      const result = this.db.prepare(`
        UPDATE automation_runs SET status = ?, completed_at = ?, error = ?, reason = ?, usage_json = ?
        WHERE id = ? AND status IN ('starting', 'running', 'cancelling')
      `).run(
        input.status,
        input.completedAt,
        input.error ?? null,
        input.reason ?? null,
        input.usage === undefined ? null : stringify(input.usage),
        runId,
      );
      if (result.changes !== 1) return this.requireRun(runId);
      this.db.prepare(`
        UPDATE automation_attempts SET status = ?, completed_at = ?, error = ?, force_stopped = ?, usage_json = ?
        WHERE run_id = ? AND attempt_number = 1
      `).run(
        attemptStatusFromRun(input.status),
        input.completedAt,
        input.error ?? null,
        input.forceStopped === true ? 1 : 0,
        input.usage === undefined ? null : stringify(input.usage),
        runId,
      );
      if (input.status === "unknown") {
        if (input.reason === "daemon_restart") this.pauseUnconfirmed(current.automationId, runId, input.completedAt, "recovery", "daemon_restart");
        else this.pauseUnconfirmed(current.automationId, runId, input.completedAt, "scheduler", "execution_unconfirmed");
      }
      if (input.status === "completed" && current.source === "manual") {
        this.db.prepare(`
          UPDATE automations SET tested_revision = ?, updated_at = ?
          WHERE id = ? AND revision = ? AND deleted_at IS NULL
        `).run(current.automationRevision, input.completedAt, current.automationId, current.automationRevision);
      }
      return this.requireRun(runId);
    })();
  }

  recoverInterruptedRuns(at: string): AutomationRun[] {
    return this.db.transaction(() => {
      const rows = this.db.prepare<[], RunRow>(`
        SELECT * FROM automation_runs WHERE status IN ('starting', 'running', 'cancelling')
      `).all();
      for (const row of rows) {
        this.db.prepare(`
          UPDATE automation_runs SET status = 'unknown', completed_at = ?, reason = 'daemon_restart',
            error = 'The session daemon restarted before run completion could be confirmed'
          WHERE id = ? AND status IN ('starting', 'running', 'cancelling')
        `).run(at, row.id);
        this.db.prepare(`
          UPDATE automation_attempts SET status = 'unknown', completed_at = ?,
            error = 'The session daemon restarted before attempt completion could be confirmed'
          WHERE run_id = ? AND status IN ('starting', 'running', 'aborting')
        `).run(at, row.id);
        this.pauseUnconfirmed(row.automation_id, row.id, at, "recovery", "daemon_restart");
      }
      // Only record a legacy fence if recovery actually changes the definition now.
      const unsafe = this.db.prepare<[], { id: string }>(`
        SELECT DISTINCT a.id FROM automation_runs r JOIN automations a ON a.id = r.automation_id
        WHERE r.status = 'unknown' AND r.reconciled_at IS NULL AND a.deleted_at IS NULL
          AND (a.enabled = 1 OR a.next_run_at IS NOT NULL OR a.tested_revision IS NOT NULL)
      `).all();
      for (const { id } of unsafe) {
        const blocker = this.blockingRun(id);
        if (blocker) this.pauseUnconfirmed(id, blocker.id, at, "recovery", "execution_unconfirmed");
      }
      return rows.map((row) => this.requireRun(row.id));
    })();
  }

  private activeRunId(automationId: string): string | undefined {
    const placeholders = ACTIVE_RUN_STATUSES.map(() => "?").join(", ");
    return this.db.prepare<SQLInputValue[], { id: string }>(`
      SELECT id FROM automation_runs WHERE automation_id = ? AND status IN (${placeholders})
      ORDER BY queued_at DESC, id DESC LIMIT 1
    `).get(automationId, ...ACTIVE_RUN_STATUSES)?.id;
  }

  hasActiveRun(automationId: string): boolean {
    return this.activeRunId(automationId) !== undefined;
  }

  private insertRun(run: AutomationRun): void {
    this.db.prepare(`
      INSERT INTO automation_runs (
        id, automation_id, automation_revision, automation_name, project_id, workspace_id,
        workspace_path, source, scheduled_for, status, prompt, trigger_json,
        configured_model_json, configured_thinking_json, timeout_ms, queued_at,
        completed_at, reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      run.id,
      run.automationId,
      run.automationRevision,
      run.automationName,
      run.projectId,
      run.workspaceId,
      run.workspacePath,
      run.source,
      run.scheduledFor,
      run.status,
      run.prompt,
      stringify(run.trigger),
      stringify(run.configuredModel),
      stringify(run.configuredThinking),
      run.timeoutMs,
      run.queuedAt,
      run.completedAt ?? null,
      run.reason ?? null,
    );
  }

  private requireRun(id: string): AutomationRun {
    const run = this.getRun(id);
    if (run === undefined) throw new Error("Automation run not found");
    return run;
  }

  private runFromRow(row: RunRow): AutomationRun {
    const attemptRow = this.db.prepare<[string], AttemptRow>(`
      SELECT * FROM automation_attempts WHERE run_id = ? ORDER BY attempt_number DESC LIMIT 1
    `).get(row.id);
    return runFromRow(row, attemptRow);
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS automation_schema (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      ) STRICT;
    `);
    const current = this.db.prepare<[], { version: number | null }>("SELECT MAX(version) AS version FROM automation_schema").get();
    if (current === undefined) throw new Error("Could not read automations database schema version");
    if ((current.version ?? 0) > 4) throw new Error(`Unsupported automations database schema: ${String(current.version)}`);
    if (current.version === 4) return;
    if ((current.version ?? 0) === 0) {
      this.db.exec(`
        CREATE TABLE automations (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          workspace_id TEXT NOT NULL,
          workspace_path TEXT NOT NULL,
          name TEXT NOT NULL,
          description TEXT,
          prompt TEXT NOT NULL,
          enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
          revision INTEGER NOT NULL CHECK (revision > 0),
          tested_revision INTEGER,
          trigger_json TEXT NOT NULL,
          model_json TEXT NOT NULL,
          thinking_json TEXT NOT NULL,
          timeout_ms INTEGER NOT NULL CHECK (timeout_ms > 0),
          abort_grace_ms INTEGER NOT NULL CHECK (abort_grace_ms > 0),
          next_run_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          deleted_at TEXT
        ) STRICT;
        CREATE UNIQUE INDEX automations_scope_name_active
          ON automations(project_id, workspace_id, name COLLATE NOCASE)
          WHERE deleted_at IS NULL;
        CREATE INDEX automations_due ON automations(enabled, next_run_at) WHERE deleted_at IS NULL;

        CREATE TABLE automation_runs (
          id TEXT PRIMARY KEY,
          automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE RESTRICT,
          automation_revision INTEGER NOT NULL,
          automation_name TEXT NOT NULL,
          project_id TEXT NOT NULL,
          workspace_id TEXT NOT NULL,
          workspace_path TEXT NOT NULL,
          source TEXT NOT NULL CHECK (source IN ('manual', 'scheduled')),
          scheduled_for TEXT NOT NULL,
          status TEXT NOT NULL,
          prompt TEXT NOT NULL,
          trigger_json TEXT NOT NULL,
          configured_model_json TEXT NOT NULL,
          configured_thinking_json TEXT NOT NULL,
          actual_model_json TEXT,
          actual_thinking_level TEXT,
          timeout_ms INTEGER NOT NULL,
          queued_at TEXT NOT NULL,
          started_at TEXT,
          completed_at TEXT,
          deadline_at TEXT,
          cancel_requested_at TEXT,
          cancellation_kind TEXT,
          session_id TEXT,
          reason TEXT,
          error TEXT,
          usage_json TEXT
        ) STRICT;
        CREATE UNIQUE INDEX automation_scheduled_occurrence
          ON automation_runs(automation_id, automation_revision, scheduled_for)
          WHERE source = 'scheduled';
        CREATE INDEX automation_runs_scope_history
          ON automation_runs(project_id, workspace_id, queued_at DESC);
        CREATE INDEX automation_runs_active
          ON automation_runs(automation_id, status);

        CREATE TABLE automation_attempts (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES automation_runs(id) ON DELETE RESTRICT,
          attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
          status TEXT NOT NULL,
          session_id TEXT,
          started_at TEXT,
          completed_at TEXT,
          error TEXT,
          force_stopped INTEGER NOT NULL DEFAULT 0 CHECK (force_stopped IN (0, 1)),
          usage_json TEXT,
          UNIQUE(run_id, attempt_number)
        ) STRICT;
        INSERT INTO automation_schema(version, applied_at) VALUES (1, datetime('now'));
      `);
    }
    if ((current.version ?? 0) < 2) {
      this.db.exec(`
        ALTER TABLE automations ADD COLUMN archived_at TEXT;
        INSERT INTO automation_schema(version, applied_at) VALUES (2, datetime('now'));
      `);
    }
    if ((current.version ?? 0) < 3) {
      this.db.exec(`
        ALTER TABLE automations ADD COLUMN watch_state TEXT;
        INSERT INTO automation_schema(version, applied_at) VALUES (3, datetime('now'));
      `);
    }
    this.db.exec(`
      CREATE TABLE automation_events (
        id INTEGER PRIMARY KEY,
        automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE RESTRICT,
        revision INTEGER NOT NULL,
        at TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('operator', 'scheduler', 'recovery')),
        reason TEXT NOT NULL,
        run_id TEXT REFERENCES automation_runs(id) ON DELETE RESTRICT
      ) STRICT;
      CREATE INDEX automation_events_history ON automation_events(automation_id, id DESC);
      CREATE INDEX automations_scope_page ON automations(project_id, workspace_id, id) WHERE deleted_at IS NULL;
      ALTER TABLE automation_runs ADD COLUMN reconciled_at TEXT;
      CREATE INDEX automation_runs_blockers ON automation_runs(automation_id, COALESCE(completed_at, queued_at) DESC, id DESC)
        WHERE status = 'unknown' AND reconciled_at IS NULL;
      DROP INDEX IF EXISTS automation_runs_scope_history;
      CREATE INDEX automation_runs_scope_history ON automation_runs(project_id, workspace_id, queued_at DESC, id DESC);
      CREATE INDEX automation_runs_definition_history ON automation_runs(project_id, workspace_id, automation_id, queued_at DESC, id DESC);
      INSERT INTO automation_schema(version, applied_at) VALUES (4, datetime('now'));
    `);
  }
}

function automationFromRow(row: AutomationRow): AutomationDefinition {
  return {
    id: row.id,
    projectId: row.project_id,
    workspaceId: row.workspace_id,
    workspacePath: row.workspace_path,
    name: row.name,
    ...(row.description === null ? {} : { description: row.description }),
    prompt: row.prompt,
    enabled: row.enabled === 1,
    ...(row.archived_at === null ? {} : { archivedAt: row.archived_at }),
    revision: row.revision,
    ...(row.watch_state === null ? {} : { watchState: parseStoredWatchState(row.watch_state) }),
    ...(row.tested_revision === null ? {} : { testedRevision: row.tested_revision }),
    trigger: parseStoredTrigger(row.trigger_json),
    model: parseStoredModel(row.model_json),
    thinking: parseStoredThinking(row.thinking_json),
    timeoutMs: row.timeout_ms,
    abortGraceMs: row.abort_grace_ms,
    ...(row.next_run_at === null ? {} : { nextRunAt: row.next_run_at }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function runFromRow(row: RunRow, attemptRow: AttemptRow | undefined): AutomationRun {
  return {
    id: row.id,
    automationId: row.automation_id,
    automationRevision: row.automation_revision,
    automationName: row.automation_name,
    projectId: row.project_id,
    workspaceId: row.workspace_id,
    workspacePath: row.workspace_path,
    source: row.source === "scheduled" ? "scheduled" : "manual",
    scheduledFor: row.scheduled_for,
    status: requireRunStatus(row.status),
    prompt: row.prompt,
    trigger: parseStoredTrigger(row.trigger_json),
    configuredModel: parseStoredModel(row.configured_model_json),
    configuredThinking: parseStoredThinking(row.configured_thinking_json),
    ...(row.actual_model_json === null ? {} : { actualModel: parseStoredAutomationModel(row.actual_model_json) }),
    ...(row.actual_thinking_level === null ? {} : { actualThinkingLevel: row.actual_thinking_level }),
    timeoutMs: row.timeout_ms,
    queuedAt: row.queued_at,
    ...(row.started_at === null ? {} : { startedAt: row.started_at }),
    ...(row.completed_at === null ? {} : { completedAt: row.completed_at }),
    ...(row.deadline_at === null ? {} : { deadlineAt: row.deadline_at }),
    ...(row.cancel_requested_at === null ? {} : { cancelRequestedAt: row.cancel_requested_at }),
    ...(row.cancellation_kind === "user" || row.cancellation_kind === "timeout" ? { cancellationKind: row.cancellation_kind } : {}),
    ...(row.session_id === null ? {} : { sessionId: row.session_id }),
    ...(row.reason === null ? {} : { reason: row.reason }),
    ...(row.error === null ? {} : { error: row.error }),
    ...(row.usage_json === null ? {} : { usage: parseStoredUsage(row.usage_json) }),
    ...(attemptRow === undefined ? {} : { attempt: attemptFromRow(attemptRow) }),
  };
}

function attemptFromRow(row: AttemptRow): AutomationAttempt {
  return {
    id: row.id,
    runId: row.run_id,
    attemptNumber: row.attempt_number,
    status: requireAttemptStatus(row.status),
    ...(row.session_id === null ? {} : { sessionId: row.session_id }),
    ...(row.started_at === null ? {} : { startedAt: row.started_at }),
    ...(row.completed_at === null ? {} : { completedAt: row.completed_at }),
    ...(row.error === null ? {} : { error: row.error }),
    forceStopped: row.force_stopped === 1,
    ...(row.usage_json === null ? {} : { usage: parseStoredUsage(row.usage_json) }),
  };
}

function runFromDefinition(definition: AutomationDefinition, input: Pick<AutomationRun, "id" | "source" | "scheduledFor" | "queuedAt" | "status"> & Partial<Pick<AutomationRun, "completedAt" | "reason">>): AutomationRun {
  return {
    id: input.id,
    automationId: definition.id,
    automationRevision: definition.revision,
    automationName: definition.name,
    projectId: definition.projectId,
    workspaceId: definition.workspaceId,
    workspacePath: definition.workspacePath,
    source: input.source,
    scheduledFor: input.scheduledFor,
    status: input.status,
    prompt: definition.prompt,
    trigger: definition.trigger,
    configuredModel: definition.model,
    configuredThinking: definition.thinking,
    timeoutMs: definition.timeoutMs,
    queuedAt: input.queuedAt,
    ...(input.completedAt === undefined ? {} : { completedAt: input.completedAt }),
    ...(input.reason === undefined ? {} : { reason: input.reason }),
  };
}

function attemptStatusFromRun(status: AutomationRunStatus): AutomationAttemptStatus {
  if (status === "completed") return "completed";
  if (status === "cancelled") return "cancelled";
  if (status === "timed_out") return "timed_out";
  if (status === "unknown") return "unknown";
  return "failed";
}

function requireRunStatus(value: string): AutomationRunStatus {
  const statuses: readonly AutomationRunStatus[] = [...ACTIVE_RUN_STATUSES, ...TERMINAL_RUN_STATUSES];
  const status = statuses.find((candidate) => candidate === value);
  if (status === undefined) throw new Error(`Invalid automation run status in database: ${value}`);
  return status;
}

function requireAttemptStatus(value: string): AutomationAttemptStatus {
  const statuses: readonly AutomationAttemptStatus[] = ["starting", "running", "aborting", "completed", "failed", "cancelled", "timed_out", "unknown"];
  const status = statuses.find((candidate) => candidate === value);
  if (status === undefined) throw new Error(`Invalid automation attempt status in database: ${value}`);
  return status;
}

export function isTerminalRunStatus(status: AutomationRunStatus): boolean {
  return TERMINAL_RUN_STATUSES.includes(status);
}

function stringify(value: unknown): string {
  return JSON.stringify(value);
}

function parseStoredWatchState(value: string): WatchState {
  const record = parseStoredRecord(value);
  const state: WatchState = { checkedAt: storedString(record, "checkedAt"), failures: storedNumber(record, "failures") };
  for (const key of ["error", "fingerprint", "cursor", "triggeredAt"] as const) {
    if (record[key] !== undefined) state[key] = storedString(record, key);
  }
  if (typeof record["matched"] === "boolean") state.matched = record["matched"];
  return state;
}

function parseStoredTrigger(value: string): AutomationTrigger {
  const record = parseStoredRecord(value);
  const type = storedString(record, "type");
  if (type === "manual") return { type };
  if (type === "once") return { type, at: storedString(record, "at") };
  if (type === "interval") return { type, intervalMs: storedNumber(record, "intervalMs") };
  if (type === "watch") return parseWatch(record, true);
  if (type === "cron") return { type, expression: storedString(record, "expression"), timeZone: storedString(record, "timeZone") };
  throw new Error(`Invalid automation trigger in database: ${type}`);
}

function parseStoredModel(value: string): AutomationModelPolicy {
  const record = parseStoredRecord(value);
  const mode = storedString(record, "mode");
  if (mode === "default") return { mode };
  if (mode !== "fixed") throw new Error(`Invalid automation model policy in database: ${mode}`);
  const name = storedOptionalString(record, "name");
  return {
    mode,
    provider: storedString(record, "provider"),
    id: storedString(record, "id"),
    ...(name === undefined ? {} : { name }),
  };
}

function parseStoredThinking(value: string): AutomationThinkingPolicy {
  const record = parseStoredRecord(value);
  const mode = storedString(record, "mode");
  if (mode === "default") return { mode };
  if (mode === "fixed") return { mode, level: storedString(record, "level") };
  throw new Error(`Invalid automation thinking policy in database: ${mode}`);
}

function parseStoredAutomationModel(value: string): AutomationModel {
  const record = parseStoredRecord(value);
  return {
    provider: storedString(record, "provider"),
    id: storedString(record, "id"),
    name: storedString(record, "name"),
    thinkingLevels: [],
  };
}

function parseStoredUsage(value: string): AutomationUsageSnapshot {
  const record = parseStoredRecord(value);
  const scope = storedString(record, "scope");
  const quality = storedString(record, "quality");
  if (scope !== "root_session" && scope !== "assistant_messages") throw new Error(`Invalid automation usage scope in database: ${scope}`);
  if (quality !== "estimated" && quality !== "partial" && quality !== "provider_reported" && quality !== "unknown") {
    throw new Error(`Invalid automation usage quality in database: ${quality}`);
  }
  const tokens = storedRecord(record, "tokens");
  const estimatedCostMicros = storedOptionalNumber(record, "estimatedCostMicros");
  return {
    scope,
    quality,
    tokens: {
      input: storedNumber(tokens, "input"),
      output: storedNumber(tokens, "output"),
      cacheRead: storedNumber(tokens, "cacheRead"),
      cacheWrite: storedNumber(tokens, "cacheWrite"),
      total: storedNumber(tokens, "total"),
    },
    ...(estimatedCostMicros === undefined ? {} : { estimatedCostMicros }),
    capturedAt: storedString(record, "capturedAt"),
  };
}

function parseStoredRecord(value: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(value);
  if (!isRecord(parsed)) throw new Error("Expected an object in automations database JSON");
  return parsed;
}

function storedRecord(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = record[key];
  if (!isRecord(value)) throw new Error(`Expected object field in automations database: ${key}`);
  return value;
}

function storedString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string") throw new Error(`Expected string field in automations database: ${key}`);
  return value;
}

function storedOptionalString(record: Record<string, unknown>, key: string): string | undefined {
  return record[key] === undefined ? undefined : storedString(record, key);
}

function storedNumber(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`Expected number field in automations database: ${key}`);
  return value;
}

function storedOptionalNumber(record: Record<string, unknown>, key: string): number | undefined {
  return record[key] === undefined ? undefined : storedNumber(record, key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function translateConstraint(error: unknown, message: string): Error {
  if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
    return new AutomationStoreConflictError("duplicate-name", message);
  }
  return error instanceof Error ? error : new Error(String(error));
}
