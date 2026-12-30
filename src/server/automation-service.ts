import { randomUUID } from "node:crypto";
import { evaluateWatch, observeWatch } from "./watch.js";
import type { WatchState } from "../browser/watch.js";
import type {
  AutomationDefinition,
  AutomationDraft,
  AutomationModel,
  AutomationRun,
  AutomationScope,
  UpdateAutomationRequest,
} from "./contracts.js";
import {
  advanceAutomationNextRunAt,
  DEFAULT_AUTOMATION_ABORT_GRACE_MS,
  DEFAULT_AUTOMATION_TIMEOUT_MS,
  initialAutomationNextRunAt,
  MAX_AUTOMATION_TIMEOUT_MS,
  MIN_AUTOMATION_TIMEOUT_MS,
  validateAutomationTimeoutMs,
  validateAutomationTrigger,
} from "./automation-schedule.js";
import { AutomationSessionRunner, AutomationExecutionUnknownError, AutomationPromptError, type CreatedAutomationSession } from "./automation-session-runner.js";
import { AutomationStore, AutomationStoreConflictError, isTerminalRunStatus, type AutomationDefinitionListOptions, type AutomationRunListOptions } from "./automation-store.js";

const KNOWN_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

const POLL_INTERVAL_MS = 1_000;
const MAX_CONCURRENT_RUNS = 2;
const MAX_ERROR_LENGTH = 2_000;

export interface AutomationModels {
  models: AutomationModel[];
  thinkingLevels: string[];
  defaultTimeoutMs: number;
  minTimeoutMs: number;
  maxTimeoutMs: number;
}

interface ActiveAutomationRun {
  runId: string;
  automationId: string;
  session?: CreatedAutomationSession;
  cancellationKind?: "user" | "timeout";
  timeout?: ReturnType<typeof setTimeout>;
  cancellationTimer?: ReturnType<typeof setTimeout>;
  abortStarted: boolean;
  abortPromise?: Promise<void>;
  promise?: Promise<void>;
}

export interface AutomationServiceLogger {
  info(details: Record<string, unknown>, message: string): void;
  warn(details: Record<string, unknown>, message: string): void;
  error(details: Record<string, unknown>, message: string): void;
}

const noopLogger: AutomationServiceLogger = {
  info() { /* no-op */ },
  warn() { /* no-op */ },
  error() { /* no-op */ },
};

export class AutomationServiceError extends Error {
  constructor(message: string, readonly statusCode: 400 | 404 | 409 | 500 = 400) {
    super(message);
  }
}

export class AutomationService {
  private readonly probes = new Map<string, AbortController>();
  private readonly active = new Map<string, ActiveAutomationRun>();
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private ticking = false;
  private stopping = false;
  private storeClosed = false;
  private disposeRequested = false;

  constructor(
    private readonly store: AutomationStore,
    private readonly runner: Pick<AutomationSessionRunner, "models" | "create" | "run" | "snapshot" | "abort" | "release"> & Partial<Pick<AutomationSessionRunner, "authorizeWatch" | "notifyOrigin" | "proveOrigin">>,
    private readonly logger: AutomationServiceLogger = noopLogger,
    private readonly now: () => Date = () => new Date(),
  ) {}

  start(): void {
    if (this.pollTimer !== undefined) return;
    this.stopping = false;
    const recovered = this.store.recoverInterruptedRuns(this.nowIso());
    for (const run of recovered) {
      this.logger.warn({ runId: run.id, sessionId: run.sessionId }, "automation run became unknown after session daemon restart");
    }
    this.tickSafely();
    this.pollTimer = setInterval(() => { this.tickSafely(); }, POLL_INTERVAL_MS);
    this.pollTimer.unref();
  }

  /** Lifetime ingress is already closed: do not attempt cancellation over a revoked connection. */
  stop(): Promise<void> {
    this.stopping = true;
    for (const probe of this.probes.values()) probe.abort();
    if (this.pollTimer !== undefined) clearInterval(this.pollTimer);
    this.pollTimer = undefined;
    for (const context of this.active.values()) {
      clearContextTimers(context);
      this.markUnknown(context, "Plugin stopped before completion was confirmed; inspect Sessions. Work may continue.");
      if (context.session) this.observe(this.runner.release(context.session), { runId: context.runId }, "automation connection close failed");
    }
    return Promise.resolve();
  }

  dispose(): void {
    this.disposeRequested = true;
    if (this.storeClosed || this.active.size > 0) return;
    this.storeClosed = true;
    this.store.close();
  }

  /** The stored path is only a routing hint; callers must authorize each returned scope. */
  definitionScopes(path?: string): { projectId: string; workspaceId: string }[] {
    return this.store.definitionScopes(path);
  }

  /** Routing metadata only; callers must authorize this scope before accessing the definition. */
  definitionScope(id: string): { projectId: string; workspaceId: string } | undefined {
    const definition = this.store.getDefinition(id);
    return definition === undefined ? undefined : { projectId: definition.projectId, workspaceId: definition.workspaceId };
  }

  private activeFor(id: string): ActiveAutomationRun | undefined {
    return Array.from(this.active.values()).find((context) => context.automationId === id);
  }

  private withDiagnostics(definition: AutomationDefinition): AutomationDefinition {
    const diagnostics = this.store.diagnostics(definition.id);
    const context = this.activeFor(definition.id);
    if (context) diagnostics.activeRunId = context.runId;
    return { ...definition, diagnostics };
  }

  inspect(id: string, scope: AutomationScope): AutomationDefinition {
    return this.withDiagnostics(this.requireDefinition(id, scope));
  }

  list(scope: AutomationScope, options?: AutomationDefinitionListOptions): AutomationDefinition[] {
    try {
      return this.store.listDefinitions(scope.projectId, scope.workspaceId, options).map((definition) => this.withDiagnostics(definition));
    } catch (error) {
      throw conflictFrom(error);
    }
  }

  listRuns(scope: AutomationScope, options?: AutomationRunListOptions): AutomationRun[] {
    if (options?.automationId !== undefined) this.requireDefinition(options.automationId, scope);
    try {
      return this.store.listRuns(scope.projectId, scope.workspaceId, options);
    } catch (error) {
      throw conflictFrom(error);
    }
  }

  costStatistics(scope: AutomationScope) {
    return this.store.costStatistics(scope.projectId, scope.workspaceId);
  }

  models(): AutomationModels {
    const models = this.runner.models();
    const thinkingLevels = new Set<string>(KNOWN_THINKING_LEVELS);
    for (const model of models) for (const level of model.thinkingLevels) thinkingLevels.add(level);
    return {
      models,
      thinkingLevels: [...thinkingLevels],
      defaultTimeoutMs: DEFAULT_AUTOMATION_TIMEOUT_MS,
      minTimeoutMs: MIN_AUTOMATION_TIMEOUT_MS,
      maxTimeoutMs: MAX_AUTOMATION_TIMEOUT_MS,
    };
  }

  async proveOrigin(scope: AutomationScope, sessionId: string, token: string): Promise<void> {
    if (!this.runner.proveOrigin) throw new Error("Origin delivery unavailable");
    await this.runner.proveOrigin(scope, sessionId, token);
  }

  create(scope: AutomationScope, draft: AutomationDraft, activate = false): AutomationDefinition {
    const workspace = scope;
    const now = this.now();
    const trigger = validateAutomationTrigger(draft.trigger, now);
    const description = optionalText(draft.description, 500);
    const availableModels = this.runner.models();
    const model = this.validateModelPolicy(draft.model, availableModels);
    const thinking = validateThinkingPolicy(draft.thinking, model, availableModels);
    const definition: AutomationDefinition = {
      id: randomUUID(),
      projectId: workspace.projectId,
      workspaceId: workspace.workspaceId,
      workspacePath: workspace.workspacePath,
      name: requireText(draft.name, "name", 120),
      ...(description === undefined ? {} : { description }),
      prompt: requireText(draft.prompt, "prompt", 100_000),
      enabled: activate,
      revision: 1,
      trigger,
      model,
      thinking,
      timeoutMs: validateAutomationTimeoutMs(draft.timeoutMs),
      abortGraceMs: DEFAULT_AUTOMATION_ABORT_GRACE_MS,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
    const next = activate ? initialAutomationNextRunAt(trigger, now) : undefined;
    if (next !== undefined) definition.nextRunAt = next;
    try {
      const created = this.store.insertDefinition(definition);
      return created;
    } catch (error) {
      throw conflictFrom(error);
    }
  }

  update(id: string, request: UpdateAutomationRequest): AutomationDefinition {
    const workspace = request;
    const current = this.requireDefinition(id, request);
    if (current.archivedAt !== undefined) throw new AutomationServiceError("Restore the archived automation before editing or enabling it", 409);
    if (current.revision !== request.expectedRevision) throw new AutomationServiceError("Automation was changed by another client", 409);

    const definitionChanged = request.name !== undefined
      || request.description !== undefined
      || request.prompt !== undefined
      || request.trigger !== undefined
      || request.model !== undefined
      || request.thinking !== undefined
      || request.timeoutMs !== undefined;
    if (definitionChanged && current.trigger.type === "watch" && current.trigger.originSessionId !== undefined) throw new AutomationServiceError("Recreate origin watches from the originating session to change their instructions", 409);

    const now = this.now();
    let trigger = request.trigger === undefined ? current.trigger : validateAutomationTrigger(request.trigger, now);
    const enabled = request.enabled ?? (definitionChanged ? false : current.enabled);
    if (enabled && this.store.hasUnknownRun(id)) throw new AutomationServiceError("Automation blocked by unconfirmed work; inspect Sessions before creating a replacement", 409);
    if (!definitionChanged && enabled === current.enabled) return current;
    if (enabled) trigger = validateAutomationTrigger(trigger, now);
    const revision = current.revision + 1;
    let model = current.model;
    let thinking = current.thinking;
    if (request.model !== undefined || request.thinking !== undefined) {
      const availableModels = this.runner.models();
      model = this.validateModelPolicy(request.model ?? current.model, availableModels);
      thinking = validateThinkingPolicy(request.thinking ?? current.thinking, model, availableModels);
    }
    const updated: AutomationDefinition = {
      ...current,
      workspacePath: workspace.workspacePath,
      name: request.name === undefined ? current.name : requireText(request.name, "name", 120),
      prompt: request.prompt === undefined ? current.prompt : requireText(request.prompt, "prompt", 100_000),
      trigger,
      model,
      thinking,
      timeoutMs: request.timeoutMs === undefined ? current.timeoutMs : validateAutomationTimeoutMs(request.timeoutMs),
      enabled,
      revision,
      updatedAt: now.toISOString(),
    };
    if (request.description !== undefined) {
      delete updated.description;
      const description = optionalText(request.description, 500);
      if (description !== undefined) updated.description = description;
    }
    delete updated.nextRunAt;
    const nextRunAt = enabled ? initialAutomationNextRunAt(trigger, now) : undefined;
    if (nextRunAt !== undefined) updated.nextRunAt = nextRunAt;
    if (!definitionChanged && current.testedRevision === current.revision) updated.testedRevision = revision;
    else delete updated.testedRevision;
    if (request.trigger !== undefined) delete updated.watchState;
    if (enabled && updated.watchState) delete updated.watchState.triggeredAt;
    try {
      const saved = this.store.replaceDefinition(updated, request.expectedRevision, definitionChanged ? "edit" : "toggle");
      this.probes.get(id)?.abort();
      return saved;
    } catch (error) {
      throw conflictFrom(error);
    }
  }

  setArchived(id: string, scope: AutomationScope, expectedRevision: number, archived: boolean): AutomationDefinition {
    const definition = this.requireDefinition(id, scope);
    if (definition.revision !== expectedRevision) throw new AutomationServiceError("Automation was changed by another client", 409);
    if (!archived && definition.archivedAt === undefined) throw new AutomationServiceError("Automation is not archived; restore requires an archived definition", 409);
    if ((definition.archivedAt !== undefined) === archived) return this.withDiagnostics(definition);
    try {
      const saved = this.store.setDefinitionArchived(id, scope.projectId, scope.workspaceId, expectedRevision, archived, this.nowIso());
      this.probes.get(id)?.abort();
      return this.withDiagnostics(saved);
    } catch (error) {
      throw conflictFrom(error);
    }
  }

  /** Only after the operator has independently verified the blocked work stopped. */
  reconcile(id: string, scope: AutomationScope, expectedRevision: number, runId: string, verifiedSessionId?: string): AutomationDefinition {
    this.requireDefinition(id, scope);
    if (this.stopping || this.probes.has(id) || this.activeFor(id)) {
      throw new AutomationServiceError("Cannot reconcile while stopping or with active work or a watch probe", 409);
    }
    try {
      return this.withDiagnostics(this.store.reconcile(id, scope.projectId, scope.workspaceId, expectedRevision, runId, this.nowIso(), verifiedSessionId));
    } catch (error) {
      throw conflictFrom(error);
    }
  }

  sessionArchivePage(id: string, scope: AutomationScope, expectedRevision: number, after?: string): string[] {
    const definition = this.requireDefinition(id, scope);
    if (definition.revision !== expectedRevision || definition.archivedAt === undefined) throw new AutomationServiceError("Session archiving requires the current archived revision; inspect before retrying", 409);
    if (this.store.hasActiveRun(id) || this.store.hasUnknownRun(id)) throw new AutomationServiceError("Cannot archive sessions with active or unconfirmed work", 409);
    return this.store.sessionArchivePage(id, scope.projectId, scope.workspaceId, after);
  }

  delete(id: string, scope: AutomationScope, expectedRevision: number): void {
    const definition = this.requireDefinition(id, scope);
    if (definition.revision !== expectedRevision) throw new AutomationServiceError("Automation was changed by another client", 409);
    try {
      if (!this.store.archiveDefinition(id, scope.projectId, scope.workspaceId, this.nowIso(), expectedRevision)) {
        throw new AutomationServiceError("Automation not found", 404);
      }
      this.probes.get(id)?.abort();
    } catch (error) {
      throw conflictFrom(error);
    }
  }

  runNow(id: string, scope: AutomationScope, expectedRevision: number): AutomationRun {
    if (this.stopping) throw new AutomationServiceError("Automations service is stopping", 409);
    const definition = this.requireDefinition(id, scope);
    if (definition.archivedAt !== undefined) throw new AutomationServiceError("Restore the archived automation before running it", 409);
    if (definition.revision !== expectedRevision) throw new AutomationServiceError("Automation was changed by another client", 409);
    let run: AutomationRun;
    try {
      run = this.store.createManualRun(definition, randomUUID(), this.nowIso());
    } catch (error) {
      throw conflictFrom(error);
    }
    this.drainQueue();
    return run;
  }

  cancel(runId: string, scope: AutomationScope, automationId?: string): AutomationRun {
    const existing = this.store.getRunScoped(runId, scope.projectId, scope.workspaceId);
    if (existing === undefined || (automationId !== undefined && existing.automationId !== automationId)) throw new AutomationServiceError("Automation run not found", 404);
    const run = this.store.requestCancellation(runId, "user", this.nowIso());
    const context = this.active.get(runId);
    if (context !== undefined) {
      context.cancellationKind = run.cancellationKind ?? "user";
      if (context.timeout !== undefined) {
        clearTimeout(context.timeout);
        delete context.timeout;
      }
      this.observe(this.beginAbort(context), { runId: context.runId }, "automation abort failed");
    }
    return run;
  }

  private tickSafely(): void {
    try {
      this.tick();
    } catch (error) {
      this.logger.error({ err: error }, "automation scheduler tick failed");
    }
  }

  private tick(): void {
    if (this.ticking || this.stopping) return;
    this.ticking = true;
    try {
      const now = this.now();
      for (const definition of this.store.listDueDefinitions(now.toISOString())) {
        try {
          if (definition.trigger.type === "watch") {
            if (this.probes.size < 4 && !this.probes.has(definition.id) && !this.store.hasActiveRun(definition.id) && !this.store.hasUnknownRun(definition.id)) {
              this.observe(this.checkWatch(definition), { automationId: definition.id }, "watch settlement failed");
            }
            continue;
          }
          const nextRunAt = advanceAutomationNextRunAt(definition.trigger, definition.nextRunAt ?? now.toISOString(), now);
          this.store.claimScheduledOccurrence(definition, nextRunAt, now.toISOString(), randomUUID());
        } catch (error) {
          this.logger.warn({ automationId: definition.id, err: error }, "could not claim scheduled automation occurrence");
        }
      }
      this.drainQueue();
    } finally {
      this.ticking = false;
    }
  }

  private async checkWatch(definition: AutomationDefinition): Promise<void> {
    const { trigger, watchState: prior, id } = definition;
    if (trigger.type !== "watch") return;
    const controller = new AbortController();
    this.probes.set(id, controller);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    const expiry = trigger.expiresAt !== undefined ? Date.parse(trigger.expiresAt) : Infinity;
    try {
      let fire = false;
      let state: WatchState = prior ? { ...prior } : { checkedAt: this.nowIso(), failures: 0 };
      if (this.now().getTime() < expiry) {
        try {
          const check = async () => {
            if (!this.runner.authorizeWatch) throw new Error("Missing workspace authority");
            await this.runner.authorizeWatch(definition);
            signal.throwIfAborted();
            return observeWatch(trigger, definition.workspacePath, prior, signal);
          };
          const result = await Promise.race([check(), new Promise<never>((_, reject) => {
            signal.addEventListener("abort", () => { reject(new Error("Probe interrupted")); }, { once: true });
          })]);
          ({ fire, state } = evaluateWatch(trigger, prior, result, this.nowIso()));
        } catch {
          state = { ...prior, checkedAt: this.nowIso(), failures: (prior?.failures ?? 0) + 1, error: signal.aborted ? "Watch check timed out" : "Check failed: verify workspace access, probe and JSON output" };
        }
      }
      if (this.stopping || this.storeClosed || controller.signal.aborted) return;
      const now = this.now().getTime();
      if (now >= expiry) { fire = false; state.error = "Expired"; }
      const delay = trigger.intervalMs * 2 ** Math.min(state.failures, 5);
      const next = now >= expiry || (fire && trigger.recurring !== true) ? undefined : new Date(Math.min(expiry, now + delay)).toISOString();
      this.store.settleWatch(definition, state, fire, next, randomUUID(), new Date(now).toISOString());
      if (fire) this.drainQueue();
    } finally { this.probes.delete(id); }
  }

  private drainQueue(): void {
    if (this.stopping) return;
    for (const run of this.store.listQueuedRuns(MAX_CONCURRENT_RUNS * 2)) {
      if (this.active.size >= MAX_CONCURRENT_RUNS) return;
      if (this.active.has(run.id)) continue;
      const context: ActiveAutomationRun = { runId: run.id, automationId: run.automationId, abortStarted: false };
      let launchFailed = false;
      this.active.set(run.id, context);
      context.promise = this.execute(context)
        .catch((error: unknown) => {
          launchFailed = true;
          this.logger.error({ runId: context.runId, err: error }, "automation execution launch failed");
        })
        .finally(() => {
          clearContextTimers(context);
          if (context.session !== undefined) {
            this.observe(this.runner.release(context.session), { runId: context.runId }, "automation session release failed");
          }
          this.active.delete(run.id);
          if (this.disposeRequested) this.dispose();
          if (!this.stopping && !launchFailed) this.tickSafely();
        });
    }
  }

  private async execute(context: ActiveAutomationRun): Promise<void> {
    const attemptId = randomUUID();
    const claimed = this.store.markRunStarting(context.runId, attemptId, this.nowIso());
    if (claimed === undefined) return;
    let run = claimed;
    try {
      if (this.isStoreClosed()) return;
      run = this.store.getRun(run.id) ?? run;
      if (run.status === "cancelling") {
        this.finishCancellation(run.id, run.cancellationKind ?? "user", undefined);
        return;
      }
      if (isTerminalRunStatus(run.status)) return;

      if (run.trigger.type === "watch" && run.trigger.originSessionId !== undefined) {
        if (!this.runner.notifyOrigin) throw new Error("Origin delivery unavailable");
        // Never record a user's pre-existing session as an archiveable automation session.
        const runId = run.id;
        await this.runner.notifyOrigin(run, run.trigger.originSessionId, run.prompt, () => {
          if (this.stopping || this.storeClosed || this.active.get(runId) !== context) return false;
          const pending = this.store.getRun(runId);
          return pending?.status === "starting" && pending.attempt?.id === attemptId && pending.attempt.status === "starting";
        });
        if (!this.isStoreClosed()) this.store.finishRun(runId, { status: "completed", completedAt: this.nowIso(), reason: "notice_submitted" });
        return;
      }
      const session = await this.runner.create(
        { projectId: run.projectId, workspaceId: run.workspaceId, model: run.configuredModel, thinking: run.configuredThinking },
        (created) => { this.acceptCreatedSession(context, created); },
      );
      context.session = session;
      if (this.isStoreClosed() || this.active.get(context.runId) !== context) {
        try {
          await this.runner.release(session);
        } catch (error) {
          this.logger.warn({ runId: context.runId, err: error }, "automation late session cleanup failed");
        }
        return;
      }
      run = this.store.getRun(run.id) ?? run;
      if (isTerminalRunStatus(run.status)) {
        try {
          await this.runner.release(session);
        } catch (error) {
          this.logger.warn({ runId: context.runId, err: error }, "automation terminal session cleanup failed");
        }
        return;
      }
      const startedAt = this.now();
      const transitioned = this.store.markRunRunning(run.id, {
        sessionId: session.sessionId,
        ...(session.actualModel === undefined ? {} : { actualModel: session.actualModel }),
        ...(session.actualThinkingLevel === undefined ? {} : { actualThinkingLevel: session.actualThinkingLevel }),
        startedAt: startedAt.toISOString(),
        deadlineAt: new Date(startedAt.getTime() + run.timeoutMs).toISOString(),
      });
      // Recovery on another connection can revoke this attempt during session creation.
      if (!transitioned || this.stopping || this.storeClosed || this.active.get(context.runId) !== context) return;
      const pending = this.store.getRun(run.id);
      if (pending?.attempt?.id !== attemptId) return;
      run = pending;
      if (run.status === "cancelling") {
        context.cancellationKind = run.cancellationKind ?? "user";
        await this.beginAbort(context);
        if (this.isStoreClosed() || this.active.get(context.runId) !== context) return;
        const cancellationRun = this.store.getRun(run.id);
        if (cancellationRun === undefined || isTerminalRunStatus(cancellationRun.status)) return;
        const usage = await this.runner.snapshot(session, this.nowIso());
        if (this.isStoreClosed()) return;
        this.finishCancellation(run.id, context.cancellationKind, usage);
        return;
      }

      if (transitioned.status !== "running" || run.status !== "running" || pending.attempt.status !== "running" || run.sessionId !== session.sessionId) return;
      context.timeout = setTimeout(() => {
        this.observe(this.timeoutRun(context), { runId: context.runId }, "automation timeout handling failed");
      }, run.timeoutMs);
      context.timeout.unref();
      const usage = await this.runner.run(session, run.prompt, () => this.nowIso());
      if (this.isStoreClosed()) return;
      const latest = this.store.getRun(run.id) ?? run;
      if (latest.status === "cancelling" || context.cancellationKind !== undefined) {
        this.finishCancellation(run.id, latest.cancellationKind ?? context.cancellationKind ?? "user", usage);
      } else {
        this.store.finishRun(run.id, { status: "completed", completedAt: this.nowIso(), usage });
      }
    } catch (error) {
      if (this.isStoreClosed()) return;
      const latest = this.store.getRun(context.runId);
      if (latest === undefined || isTerminalRunStatus(latest.status)) return;
      const usage = context.session === undefined || latest.sessionId === undefined
        ? undefined
        : await this.runner.snapshot(context.session, this.nowIso());
      const originNotice = latest.trigger.type === "watch" && latest.trigger.originSessionId !== undefined;
      if (error instanceof AutomationExecutionUnknownError || (!originNotice && (latest.status === "running" || latest.status === "cancelling") && !(error instanceof AutomationPromptError))) {
        this.markUnknown(context, errorMessage(error));
      } else if (latest.status === "cancelling" || context.cancellationKind !== undefined) {
        this.finishCancellation(context.runId, latest.cancellationKind ?? context.cancellationKind ?? "user", usage);
      } else {
        this.store.finishRun(context.runId, {
          status: "failed",
          completedAt: this.nowIso(),
          error: errorMessage(error),
          reason: classifyFailure(error),
          ...(usage === undefined ? {} : { usage }),
        });
        this.logger.error({ runId: context.runId, err: error }, "automation run failed");
      }
    }
  }

  private async timeoutRun(context: ActiveAutomationRun): Promise<void> {
    const run = this.store.getRun(context.runId);
    if (run === undefined || isTerminalRunStatus(run.status)) return;
    const cancelling = this.store.requestCancellation(run.id, "timeout", this.nowIso());
    context.cancellationKind = cancelling.cancellationKind ?? "timeout";
    await this.beginAbort(context);
  }

  private acceptCreatedSession(context: ActiveAutomationRun, session: CreatedAutomationSession): void {
    context.session = session;
    if (!this.storeClosed) this.store.recordSession(context.runId, session.sessionId, this.nowIso());
    if (this.stopping || this.active.get(context.runId) !== context) {
      this.observe(this.runner.release(session), { runId: context.runId }, "automation late connection cleanup failed");
      return;
    }
    if (context.abortStarted) this.observe(this.beginAbort(context), { runId: context.runId }, "automation abort failed");
  }

  private async beginAbort(context: ActiveAutomationRun): Promise<void> {
    if (!context.abortStarted) {
      context.abortStarted = true;
      const run = this.store.getRun(context.runId);
      const graceMs = run === undefined ? DEFAULT_AUTOMATION_ABORT_GRACE_MS : this.store.getDefinition(run.automationId)?.abortGraceMs ?? DEFAULT_AUTOMATION_ABORT_GRACE_MS;
      context.cancellationTimer = setTimeout(() => {
        this.markUnknown(context, "Cancellation was not confirmed before the grace deadline; work may continue. Inspect Sessions.");
        if (context.session) this.observe(this.runner.release(context.session), { runId: context.runId }, "automation connection close failed");
      }, graceMs);
      context.cancellationTimer.unref();
    }
    if (context.session === undefined) return;
    context.abortPromise ??= this.runner.abort(context.session);
    await context.abortPromise;
  }

  private markUnknown(context: ActiveAutomationRun, error: string): void {
    if (this.storeClosed) return;
    this.store.finishRun(context.runId, { status: "unknown", completedAt: this.nowIso(), reason: "execution_unconfirmed", error });
    clearContextTimers(context);
  }

  private observe(promise: Promise<unknown>, details: Record<string, unknown>, message: string): void {
    void promise.catch((error: unknown) => {
      this.logger.error({ ...details, err: error }, message);
    });
  }

  private finishCancellation(runId: string, fallbackKind: "user" | "timeout", usage: Parameters<AutomationStore["finishRun"]>[1]["usage"]): void {
    const kind = this.store.getRun(runId)?.cancellationKind ?? fallbackKind;
    this.store.finishRun(runId, {
      status: kind === "timeout" ? "timed_out" : "cancelled",
      completedAt: this.nowIso(),
      reason: kind,
      ...(usage === undefined ? {} : { usage }),
    });
  }

  private isStoreClosed(): boolean {
    return this.storeClosed;
  }

  private validateModelPolicy(model: AutomationDraft["model"], models: readonly AutomationModel[]): AutomationDraft["model"] {
    if (model.mode === "default") return model;
    const provider = requireText(model.provider, "model provider", 120);
    const id = requireText(model.id, "model id", 240);
    const available = models.find((candidate) => candidate.provider === provider && candidate.id === id);
    return { mode: "fixed", provider, id, ...(available === undefined ? {} : { name: available.name }) };
  }

  private requireDefinition(id: string, scope: AutomationScope): AutomationDefinition {
    const definition = this.store.getDefinitionScoped(id, scope.projectId, scope.workspaceId);
    if (definition === undefined) throw new AutomationServiceError("Automation not found", 404);
    return definition;
  }

  private nowIso(): string {
    return this.now().toISOString();
  }
}

function validateThinkingPolicy(
  thinking: AutomationDraft["thinking"],
  model: AutomationDraft["model"],
  models: readonly AutomationModel[],
): AutomationDraft["thinking"] {
  if (thinking.mode === "default") return thinking;
  const level = requireText(thinking.level, "thinking level", 40);
  const aggregate = new Set<string>(KNOWN_THINKING_LEVELS);
  for (const candidate of models) for (const available of candidate.thinkingLevels) aggregate.add(available);
  if (!aggregate.has(level)) throw new AutomationServiceError(`Invalid thinking level: ${level}`);
  if (model.mode === "fixed") {
    const selected = models.find((candidate) => candidate.provider === model.provider && candidate.id === model.id);
    if (selected !== undefined && !selected.thinkingLevels.includes(level)) {
      throw new AutomationServiceError(`Thinking level ${level} is unavailable for ${model.provider}/${model.id}`, 409);
    }
  }
  return { mode: "fixed", level };
}

function requireText(value: string, field: string, maxLength: number): string {
  const normalized = value.trim();
  if (normalized === "") throw new AutomationServiceError(`${field} is required`);
  if (normalized.length > maxLength) throw new AutomationServiceError(`${field} must be at most ${String(maxLength)} characters`);
  return normalized;
}

function optionalText(value: string | undefined, maxLength: number): string | undefined {
  const normalized = value?.trim();
  if (normalized === undefined || normalized === "") return undefined;
  if (normalized.length > maxLength) throw new AutomationServiceError(`Value must be at most ${String(maxLength)} characters`);
  return normalized;
}

function conflictFrom(error: unknown): AutomationServiceError {
  if (error instanceof AutomationServiceError) return error;
  if (error instanceof AutomationStoreConflictError) return new AutomationServiceError(error.message, error.kind === "cursor" ? 404 : 409);
  throw error instanceof Error ? error : new Error(String(error));
}

function classifyFailure(error: unknown): string {
  const message = errorMessage(error);
  if (/model|thinking|auth/iu.test(message)) return "configuration";
  if (/workspace|project/iu.test(message)) return "workspace_unavailable";
  return "execution_error";
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR_LENGTH);
}

function clearContextTimers(context: ActiveAutomationRun): void {
  if (context.timeout !== undefined) clearTimeout(context.timeout);
  if (context.cancellationTimer !== undefined) clearTimeout(context.cancellationTimer);
}
