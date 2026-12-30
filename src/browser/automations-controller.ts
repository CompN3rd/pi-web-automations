import type { JsonValue, WorkspacePanelContextV5 } from "@jmfederico/pi-web/plugin-api";
import {
  AUTOMATIONS_CONTRACT_VERSION,
  AUTOMATIONS_OPERATIONS,
  parseAutomationEnvelope,
  parseAutomationHistory,
  parseAutomationSnapshot,
  type AutomationDefinition,
  type AutomationDraft,
  type AutomationModelPolicy,
  type AutomationPatch,
  type AutomationRunSummary as AutomationRun,
  type AutomationSnapshot,
  type AutomationThinkingPolicy,
  type AutomationTrigger,
} from "./contracts.js";

import { parseSessionArchiveSummary, type SessionArchiveSummary } from "./session-archive-result.js";
import { chatRecord } from "./chat-protocol.js";

export const ACTIVE_POLL_INTERVAL_MS = 2_000;
export const IDLE_POLL_INTERVAL_MS = 15_000;
const STATE_LIMIT = 8;
const CATALOG_TIMEOUT_MS = 5_000;
const CATALOG_CONCURRENCY = 4;
const ACTIVE_STATUSES = new Set(["queued", "starting", "running", "cancelling"]);

type TimerHandle = ReturnType<typeof setTimeout>;
export interface TimerApi {
  setTimeout(callback: () => void, delay: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

export interface AutomationTarget {
  projectId: string;
  workspaceId: string;
  label: string;
}

export interface AutomationEditor {
  projectId: string;
  workspaceId: string;
  automationId?: string;
  expectedRevision?: number;
  name: string;
  description: string;
  prompt: string;
  trigger: AutomationTrigger;
  model: AutomationModelPolicy;
  thinking: AutomationThinkingPolicy;
  timeoutMs: number;
}

export type TriggerFilter = "all" | "scheduled" | "watch" | "manual";

export function triggerKind({ trigger }: AutomationDefinition): Exclude<TriggerFilter, "all"> {
  return trigger.type === "manual" || trigger.type === "watch" ? trigger.type : "scheduled";
}

export function visibleDefinitions(state: AutomationPanelState): AutomationDefinition[] {
  return state.snapshot?.definitions.filter((item) => (item.archivedAt !== undefined) === (state.showArchived === true)
    && (state.filter === undefined || state.filter === "all" || triggerKind(item) === state.filter)) ?? [];
}

interface RunHistory {
  automationId: string;
  revision: number;
  runs: AutomationRun[];
  nextBeforeRunId?: string;
  pageRequest?: AbortController;
  statusRequest?: { runId: string; cancellation: AbortController };
  complete: boolean;
  error?: string;
  refreshError?: string;
}

export interface AutomationPanelState {
  filter?: TriggerFilter;
  context: WorkspacePanelContextV5;
  snapshot?: AutomationSnapshot;
  snapshotValid: boolean;
  loading: boolean;
  mutating: boolean;
  error: string | undefined;
  notice: string | undefined;
  editor?: AutomationEditor;
  selectedId?: string;
  routeKey?: string;
  linkedId?: string;
  showArchived?: boolean;
  detailTab?: "overview" | "runs" | "configuration";
  workspaceActivity?: boolean;
  history?: RunHistory;
  attestation?: { automationId: string; expectedRevision: number; runId: string };
  confirmation?: { definition: AutomationDefinition; action: "archive" | "delete"; archiveSessions?: boolean };
  sessionArchive?: { automationId: string; summary: SessionArchiveSummary; expectedRevision?: number; unconfirmedBatch?: string };
  archiveCancellation?: AbortController;
  targets?: AutomationTarget[];
  targetError?: string;
  targetDiscovery?: AbortController;
  retained: boolean;
  requestSequence: number;
  snapshotCancellation?: AbortController;
  request: Promise<void> | undefined;
}

// Optional in newer v5 hosts; keep compiling against the original v5 declarations.
type PanelNavigation = NonNullable<WorkspacePanelContextV5["navigation"]> & {
  patch?(values: Readonly<Record<string, string | null>>): void;
};

function navigate(context: WorkspacePanelContextV5, archived: boolean, id: string | undefined, tab: string, filter: TriggerFilter | undefined): boolean {
  const navigation: PanelNavigation | undefined = context.navigation;
  if (!navigation?.patch) return false;
  // The host validates the workspace and query snapshot. Let its next render apply
  // the route; never fall back to a local selection after a stale write is refused.
  const stale = navigation.query["filter"] !== undefined && filter === "all";
  navigation.patch({ ...(stale ? { filter: null } : {}), automation: id ?? null, view: archived ? "archived" : null, tab: tab === "overview" ? null : tab });
  return true;
}

const browserTimers: TimerApi = {
  setTimeout: (callback, delay) => globalThis.setTimeout(callback, delay),
  clearTimeout: (handle) => { globalThis.clearTimeout(handle); },
};

export class AutomationsController {
  private readonly states = new Map<string, AutomationPanelState>();
  private connectedKey: string | undefined;
  private timer: TimerHandle | undefined;
  private visible = true;

  constructor(private readonly timers: TimerApi = browserTimers) {}

  state(context: WorkspacePanelContextV5): AutomationPanelState {
    return this.stateFor(context);
  }

  // Only the rendered panel owns navigation, not badge reads or async callbacks.
  panelState(context: WorkspacePanelContextV5): AutomationPanelState {
    const state = this.stateFor(context);
    const navigation: PanelNavigation | undefined = context.navigation;
    if (!navigation?.patch) return state;
    const { automation, view, tab, filter } = navigation.query;
    const key = JSON.stringify([automation, view, tab, filter]);
    if (key !== state.routeKey) {
      state.routeKey = key;
      resetDetail(state);
      delete state.confirmation;
      delete state.selectedId;
      delete state.linkedId;
      state.showArchived = view === "archived";
      state.filter = filter === "watch" || filter === "manual" || filter === "scheduled" ? filter : "all";
      state.workspaceActivity = tab === "activity";
      state.detailTab = tab === "configuration" || tab === "runs" ? tab : "overview";
      if (!state.workspaceActivity && automation !== undefined) {
        // Repeated or empty IDs must not select an arbitrary definition.
        state.linkedId = typeof automation === "string" ? automation : "";
      }
      this.reconcileSelection(state);
    }
    return state;
  }

  connect(context: WorkspacePanelContextV5, visible = true): void {
    const key = contextKey(context);
    const changed = this.connectedKey !== key;
    if (changed) {
      this.invalidateConnectedRequest();
      this.clearTimer();
      this.connectedKey = key;
    }
    this.visible = visible;
    const state = this.stateFor(context);
    if (visible && state.request === undefined && (changed || state.snapshot === undefined)) void this.refresh(context);
  }

  disconnect(context: WorkspacePanelContextV5): void {
    if (this.connectedKey !== contextKey(context)) return;
    this.invalidateConnectedRequest();
    this.connectedKey = undefined;
    this.clearTimer();
  }

  visibilityChanged(context: WorkspacePanelContextV5, visible: boolean): void {
    if (this.connectedKey !== contextKey(context)) return;
    this.visible = visible;
    this.clearTimer();
    if (visible) void this.refresh(context);
  }

  invalidate(context: WorkspacePanelContextV5): Promise<void> {
    return this.refresh(context);
  }

  refresh(context: WorkspacePanelContextV5): Promise<void> {
    const state = this.stateFor(context);
    if (state.request !== undefined) return state.request;
    const sequence = state.requestSequence + 1;
    state.requestSequence = sequence;
    state.loading = state.snapshot === undefined;
    this.render(state);
    const cancellation = new AbortController();
    state.snapshotCancellation = cancellation;
    const request = this.readSnapshot(context, cancellation.signal)
      .then((snapshot) => {
        if (!this.accepts(state, context, sequence)) return;
        const previous = selectedDefinition(state);
        const previousCount = state.history && retainedRunCount(state.snapshot, state.history.automationId);
        state.snapshot = snapshot;
        state.snapshotValid = true;
        this.reconcileSelection(state);
        const selected = selectedDefinition(state);
        if (previous?.id !== selected?.id || previous?.revision !== selected?.revision) resetDetail(state);
        if (previous?.diagnostics?.blocker?.runId !== selected?.diagnostics?.blocker?.runId
          || previous?.diagnostics?.blocker?.sessionId !== selected?.diagnostics?.blocker?.sessionId
          || (selected && reconciliationPrerequisite(selected) !== undefined)) delete state.attestation;
        if (state.history) void this.refreshHistory(context, state, state.history, snapshot, previousCount);
        state.error = undefined;
      })
      .catch((error: unknown) => {
        if (!this.accepts(state, context, sequence)) return;
        state.snapshotValid = false;
        delete state.attestation;
        state.error = errorMessage(error);
      })
      .finally(() => {
        if (state.request === request) { state.request = undefined; delete state.snapshotCancellation; }
        if (!this.accepts(state, context, sequence)) return;
        state.loading = false;
        this.render(state);
        this.schedule(context, state);
      });
    state.request = request;
    return request;
  }

  private async readSnapshot(context: WorkspacePanelContextV5, signal: AbortSignal): Promise<AutomationSnapshot> {
    const input = { contractVersion: AUTOMATIONS_CONTRACT_VERSION, compact: true };
    const read = (input: JsonValue) => this.request(context, AUTOMATIONS_OPERATIONS.snapshot, input, parseAutomationSnapshot, signal);
    let first: AutomationSnapshot;
    try {
      first = await read(input);
    } catch (error) {
      // Older v1 backends reject additional keys rather than ignoring them.
      if (!(error instanceof AutomationDomainError && error.code === "invalid-input" && error.message === "Unexpected input field: compact")) throw error;
      signal.throwIfAborted();
      return read({ contractVersion: AUTOMATIONS_CONTRACT_VERSION, limit: 200 });
    }
    let cursor = first.nextAfterId;
    delete first.nextAfterId;
    while (cursor !== undefined) {
      signal.throwIfAborted();
      if (!cursor || first.definitions.at(-1)?.id !== cursor) throw new Error("Invalid snapshot cursor");
      const page = await read({ ...input, afterId: cursor });
      if (page.nextAfterId !== undefined && page.nextAfterId <= cursor) throw new Error("Snapshot cursor did not advance");
      first.definitions.push(...page.definitions);
      cursor = page.nextAfterId;
    }
    // Match the old SQLite ORDER BY name COLLATE NOCASE, created_at (ASCII case folding).
    const fold = (name: string) => name.replace(/[A-Z]/gu, (letter) => letter.toLowerCase());
    first.definitions.sort((a, b) => {
      const left = fold(a.name), right = fold(b.name);
      return left === right ? a.createdAt.localeCompare(b.createdAt) : left < right ? -1 : 1;
    });
    return first;
  }

  beginCreate(context: WorkspacePanelContextV5): void {
    const state = this.stateFor(context);
    const snapshot = state.snapshot;
    delete state.targets;
    state.editor = {
      projectId: context.workspace.projectId, workspaceId: context.workspace.id,
      name: "", description: "", prompt: "", trigger: { type: "manual" }, model: { mode: "default" }, thinking: { mode: "default" },
      timeoutMs: snapshot?.defaultTimeoutMs ?? 3_600_000,
    };
    state.error = undefined;
    void this.discoverTargets(context);
  }

  async discoverTargets(context: WorkspacePanelContextV5): Promise<void> {
    const state = this.stateFor(context);
    state.targetDiscovery?.abort();
    const discovery = new AbortController();
    state.targetDiscovery = discovery;
    delete state.targetError;
    this.render(state);
    const { signal } = discovery;
    const targets: AutomationTarget[] = [];
    const failures: string[] = [];
    const timeout = this.timers.setTimeout(() => { discovery.abort(); }, CATALOG_TIMEOUT_MS);
    const discover = async () => {
      const projects = await context.catalog.projects.list({ signal });
      const queue = projects.values();
      const worker = async () => {
        for (const project of queue) {
          if (signal.aborted) return;
          try {
            const workspaces = await context.catalog.workspaces.list(project.id, { signal });
            signal.throwIfAborted();
            for (const workspace of workspaces) {
              targets.push({ projectId: project.id, workspaceId: workspace.id, label: `${project.name} / ${workspace.label} (${project.id} / ${workspace.id})` });
            }
          } catch (error) {
            failures.push(`${project.name}: ${errorMessage(error)}`);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(CATALOG_CONCURRENCY, projects.length) }, worker));
    };
    try {
      // Older hosts may ignore the signal. Return the successes already available at the deadline.
      await Promise.race([discover(), new Promise<void>((resolve) => { signal.addEventListener("abort", () => { resolve(); }, { once: true }); })]);
    } catch (error) {
      failures.push(errorMessage(error));
    } finally {
      this.timers.clearTimeout(timeout);
    }
    if (!state.retained || state.targetDiscovery !== discovery || this.connectedKey !== contextKey(context)) return;
    delete state.targetDiscovery;
    state.targets = targets.sort((a, b) => a.label.localeCompare(b.label));
    if (signal.aborted) failures.unshift("Discovery timed out");
    if (failures.length > 0) state.targetError = `Partial target list. ${failures.slice(0, 3).join("; ")}. The current workspace is still available.`;
    this.render(state);
  }

  beginEdit(context: WorkspacePanelContextV5, definition: AutomationDefinition): void {
    const state = this.stateFor(context);
    state.editor = {
      projectId: definition.projectId, workspaceId: definition.workspaceId,
      automationId: definition.id,
      expectedRevision: definition.revision,
      name: definition.name,
      description: definition.description ?? "",
      prompt: definition.prompt,
      trigger: definition.trigger,
      model: definition.model,
      thinking: definition.thinking,
      timeoutMs: definition.timeoutMs,
    };
    state.error = undefined;
    this.render(state);
  }

  cancelEdit(context: WorkspacePanelContextV5): void {
    const state = this.stateFor(context);
    delete state.editor;
    state.targetDiscovery?.abort();
    delete state.targetDiscovery;
    this.render(state);
  }

  updateEditor(context: WorkspacePanelContextV5, patch: Partial<AutomationEditor>): void {
    const state = this.stateFor(context);
    if (state.editor === undefined) return;
    state.editor = { ...state.editor, ...patch };
    this.render(state);
  }

  async saveEditor(context: WorkspacePanelContextV5, displayedTarget?: string): Promise<void> {
    const state = this.stateFor(context);
    const editor = state.editor;
    if (editor === undefined) return;
    if (editor.automationId === undefined) {
      if (displayedTarget !== undefined && displayedTarget !== JSON.stringify([editor.projectId, editor.workspaceId])) {
        state.error = "Target workspace changed. Select the intended workspace again before saving.";
        this.render(state);
        return;
      }
      const draft: AutomationDraft = editorDraft(editor);
      await this.mutate(context, { action: "create", projectId: editor.projectId, workspaceId: editor.workspaceId, draft: json(draft) },
        `Automation draft created in project ${editor.projectId}, workspace ${editor.workspaceId}. Open that workspace to enable it.`);
    } else {
      const patch: AutomationPatch = { ...editorDraft(editor), description: editor.description };
      await this.mutate(context, {
        action: "update",
        automationId: editor.automationId,
        expectedRevision: editor.expectedRevision ?? 0,
        patch: json(patch),
      }, "Automation saved paused; testing is optional");
    }
    if (state.error === undefined) delete state.editor;
  }

  runNow(context: WorkspacePanelContextV5, definition: AutomationDefinition): Promise<void> {
    if (workState(this.stateFor(context), definition.id).busy) return Promise.resolve();
    return this.mutate(context, {
      action: "run", automationId: definition.id, expectedRevision: definition.revision,
    }, "Automation queued");
  }

  setEnabled(context: WorkspacePanelContextV5, definition: AutomationDefinition, enabled: boolean): Promise<void> {
    if (enabled && workState(this.stateFor(context), definition.id).blocked) return Promise.resolve();
    return this.mutate(context, {
      action: enabled ? "enable" : "pause", automationId: definition.id, expectedRevision: definition.revision,
    }, enabled ? "Automation enabled" : "Automation paused");
  }

  selectDefinition(context: WorkspacePanelContextV5, id: string): void {
    const state = this.stateFor(context);
    if (navigate(context, state.showArchived === true, id, state.detailTab ?? "overview", state.filter)) return;
    resetDetail(state);
    state.selectedId = id;
    state.workspaceActivity = false;
    delete state.confirmation;
    this.render(state);
  }

  filterDefinitions(context: WorkspacePanelContextV5, filter: TriggerFilter): void {
    const state = this.stateFor(context);
    const current = state.snapshot?.definitions.find((item) => item.id === state.selectedId);
    const keep = current !== undefined && (filter === "all" || triggerKind(current) === filter);
    const navigation: PanelNavigation | undefined = context.navigation;
    if (navigation?.patch) {
      navigation.patch({ filter: filter === "all" ? null : filter, automation: keep ? current.id : null,
        view: state.showArchived === true ? "archived" : null, tab: null });
      return;
    }
    resetDetail(state);
    state.filter = filter;
    state.workspaceActivity = false;
    state.detailTab = "overview";
    delete state.confirmation;
    this.reconcileSelection(state);
    this.render(state);
  }

  showArchived(context: WorkspacePanelContextV5, archived: boolean): void {
    const state = this.stateFor(context);
    if (navigate(context, archived, undefined, "overview", state.filter)) return;
    resetDetail(state);
    state.showArchived = archived;
    state.workspaceActivity = false;
    delete state.selectedId;
    this.reconcileSelection(state);
    delete state.confirmation;
    this.render(state);
  }

  showDetailTab(context: WorkspacePanelContextV5, tab: "overview" | "runs" | "configuration"): void {
    const state = this.stateFor(context);
    if (navigate(context, state.showArchived === true, state.selectedId, tab, state.filter)) return;
    resetDetail(state);
    state.detailTab = tab;
    this.render(state);
  }

  showWorkspaceActivity(context: WorkspacePanelContextV5): void {
    const state = this.stateFor(context);
    if (navigate(context, state.showArchived === true, undefined, "activity", state.filter)) return;
    resetDetail(state);
    state.workspaceActivity = true;
    delete state.confirmation;
    this.render(state);
  }

  async loadHistory(context: WorkspacePanelContextV5, definition: AutomationDefinition): Promise<void> {
    const state = this.stateFor(context);
    const current = selectedDefinition(state, definition);
    const previous = historyFor(state, definition);
    if (this.connectedKey !== contextKey(context) || state.workspaceActivity === true || state.detailTab !== "runs"
      || !current || previous?.pageRequest !== undefined || previous?.complete === true) return;
    const runs = previous?.runs ?? state.snapshot?.runs.filter((run) => run.automationId === current.id) ?? [];
    const beforeRunId = previous?.nextBeforeRunId ?? runs.at(-1)?.id;
    const history: RunHistory = previous ?? { automationId: current.id, revision: current.revision, runs, complete: false };
    const request = new AbortController();
    history.pageRequest = request;
    delete history.error;
    state.history = history;
    this.render(state);
    try {
      const page = await this.historyPage(context, current.id, beforeRunId, request.signal);
      if (state.history !== history || !state.retained || this.connectedKey !== contextKey(context)) return;
      if (page.nextBeforeRunId !== undefined && runs.some((run) => run.id === page.nextBeforeRunId)) {
        throw new Error("History cursor did not advance");
      }
      history.runs = mergeRuns(history.runs, page.runs);
      if (page.nextBeforeRunId === undefined) {
        if (history.runs.length < (retainedRunCount(state.snapshot, current.id) ?? 0)) {
          discardHistory(state);
          this.render(state);
          return;
        }
        history.complete = true;
        delete history.nextBeforeRunId;
      } else history.nextBeforeRunId = page.nextBeforeRunId;
    } catch (error) {
      history.error = errorMessage(error);
    } finally {
      delete history.pageRequest;
      if (state.history === history) this.render(state);
    }
  }

  private async historyPage(context: WorkspacePanelContextV5, automationId: string, beforeRunId: string | undefined, signal: AbortSignal) {
    const page = await this.request(context, AUTOMATIONS_OPERATIONS.history, { contractVersion: AUTOMATIONS_CONTRACT_VERSION, automationId,
      ...(beforeRunId === undefined ? {} : { beforeRunId }) }, parseAutomationHistory, signal);
    if (page.runs.some((run) => run.automationId !== automationId || run.projectId !== context.workspace.projectId || run.workspaceId !== context.workspace.id)) {
      throw new Error("History returned for a different automation or workspace");
    }
    return page;
  }

  private async refreshHistory(context: WorkspacePanelContextV5, state: AutomationPanelState, history: RunHistory, snapshot: AutomationSnapshot, previousCount: number | undefined): Promise<void> {
    const recent = snapshot.runs.filter((run) => run.automationId === history.automationId);
    const merged = mergeRuns(recent, history.runs);
    const count = retainedRunCount(snapshot, history.automationId);
    const added = merged.length - history.runs.length;
    // New runs can age out of the workspace preview between polls. The old cursor skips that gap.
    // A first history page can already include runs newer than the previous snapshot.
    const overlaps = recent.some((row) => row.id === history.runs[0]?.id);
    if (count !== undefined && (history.complete ? count !== merged.length : !overlaps && previousCount !== undefined && count > previousCount + added)) {
      discardHistory(state);
      return;
    }
    history.runs = merged;
    // A long-running job can age out of the preview while the operator is paging.
    const index = history.runs.findIndex((run, i) => i >= recent.length && ACTIVE_STATUSES.has(run.status));
    const active = history.runs[index];
    if (active && history.statusRequest?.runId === active.id) return;
    history.statusRequest?.cancellation.abort();
    delete history.statusRequest;
    if (!active) { delete history.refreshError; return; }
    const cancellation = new AbortController();
    history.statusRequest = { runId: active.id, cancellation };
    try {
      const page = await this.historyPage(context, history.automationId, history.runs[index - 1]?.id, cancellation.signal);
      if (state.history !== history || cancellation.signal.aborted) return;
      const update = page.runs.find((run) => run.id === active.id);
      if (!update) throw new Error("Active run missing from history response");
      history.runs = history.runs.map((run) => run.id === active.id ? update : run);
      delete history.refreshError;
    } catch (error) {
      if (state.history !== history || cancellation.signal.aborted) return;
      history.refreshError = errorMessage(error);
    } finally {
      if (!cancellation.signal.aborted) delete history.statusRequest;
    }
    this.render(state);
  }

  attestStopped(context: WorkspacePanelContextV5, definition: AutomationDefinition, checked: boolean): void {
    const state = this.stateFor(context);
    const runId = definition.diagnostics?.blocker?.runId;
    if (this.connectedKey !== contextKey(context) || runId === undefined || !canReconcile(state, definition)) return;
    if (checked) state.attestation = { automationId: definition.id, expectedRevision: definition.revision, runId };
    else delete state.attestation;
    this.render(state);
  }

  async reconcile(context: WorkspacePanelContextV5, definition: AutomationDefinition): Promise<void> {
    const state = this.stateFor(context);
    if (this.connectedKey !== contextKey(context) || !canReconcile(state, definition) || !attested(state, definition)) return;
    const attestation = state.attestation;
    delete state.attestation;
    await this.mutate(context, { action: "reconcile", ...attestation, confirmStopped: true },
      "Run reconciled. This did not stop work or resume scheduling.");
  }

  confirmLifecycle(context: WorkspacePanelContextV5, definition?: AutomationDefinition, action: "archive" | "delete" = "delete"): void {
    const state = this.stateFor(context);
    if (definition && !workState(state, definition.id).busy) state.confirmation = { definition, action };
    else delete state.confirmation;
    this.render(state);
  }

  async applyLifecycle(context: WorkspacePanelContextV5): Promise<void> {
    const state = this.stateFor(context);
    const confirmation = state.confirmation;
    if (!confirmation || state.mutating || workState(state, confirmation.definition.id).busy || !selectedDefinition(state, confirmation.definition)) return;
    if (confirmation.action === "delete") await this.delete(context, confirmation.definition);
    else await this.setArchived(context, confirmation.definition, true, confirmation.archiveSessions === true);
    delete state.confirmation;
    this.render(state);
  }

  setArchiveSessions(context: WorkspacePanelContextV5, checked: boolean): void {
    const state = this.stateFor(context);
    if (state.confirmation?.action === "archive") state.confirmation.archiveSessions = checked;
    this.render(state);
  }

  async continueSessionArchive(context: WorkspacePanelContextV5): Promise<void> {
    const state = this.stateFor(context);
    const batch = state.sessionArchive;
    if (!batch || batch.summary.traversalComplete || state.mutating) return;
    await this.refresh(context);
    if (state.error !== undefined || this.connectedKey !== contextKey(context)) return;
    const definition = state.snapshot?.definitions.find((item) => item.id === batch.automationId);
    if (definition?.archivedAt === undefined) { state.error = "Automation is no longer archived; session batch stopped"; this.render(state); return; }
    if (batch.expectedRevision !== undefined && batch.expectedRevision !== definition.revision) { state.error = "Automation revision changed; inspect before starting a new archive pass"; this.render(state); return; }
    if (workState(state, definition.id).busy) { state.error = "Cannot archive sessions with active or unconfirmed work"; this.render(state); return; }
    await this.archiveRecordedSessions(context, definition, batch.summary.continuationAfter ?? "");
  }

  stopSessionArchive(context: WorkspacePanelContextV5): void {
    this.stateFor(context).archiveCancellation?.abort(new Error("Session archive stopped by user; inspect before retrying"));
  }

  setArchived(context: WorkspacePanelContextV5, definition: AutomationDefinition, archived: boolean, archiveSessions = false): Promise<void> {
    if (workState(this.stateFor(context), definition.id).busy) return Promise.resolve();
    if (archived && archiveSessions) return this.archiveRecordedSessions(context, definition);
    return this.mutate(context, {
      action: archived ? "archive" : "restore", automationId: definition.id, expectedRevision: definition.revision,
    }, archived ? "Automation archived; sessions retained" : "Automation restored with schedule paused");
  }

  delete(context: WorkspacePanelContextV5, definition: AutomationDefinition): Promise<void> {
    if (workState(this.stateFor(context), definition.id).busy) return Promise.resolve();
    return this.mutate(context, {
      action: "delete", automationId: definition.id, expectedRevision: definition.revision,
    }, "Automation deleted");
  }

  cancelRun(context: WorkspacePanelContextV5, run: Pick<AutomationRun, "automationId" | "id">): Promise<void> {
    return this.mutate(context, {
      action: "cancel", automationId: run.automationId, runId: run.id,
    }, "Cancellation requested; inspect for settlement");
  }

  private async archiveRecordedSessions(context: WorkspacePanelContextV5, definition: AutomationDefinition, after?: string): Promise<void> {
    const state = this.stateFor(context);
    if (state.mutating) return;
    const cancellation = new AbortController();
    state.archiveCancellation = cancellation;
    state.mutating = true;
    state.error = undefined;
    state.notice = "Archiving recorded sessions automatically…";
    if (after === undefined) {
      const unconfirmedBatch = state.sessionArchive?.automationId === definition.id ? state.sessionArchive.unconfirmedBatch : undefined;
      state.sessionArchive = { automationId: definition.id, summary: { results: [], traversalComplete: false, continuationAfter: "" },
        ...(unconfirmedBatch !== undefined ? { unconfirmedBatch } : {}) };
    }
    this.render(state);
    let cursor = after;
    let revision = definition.revision;
    const visited = new Set<string>([after ?? ""]);
    try {
      const peer = context.backend?.forScope({ kind: "workspace", projectId: context.workspace.projectId, workspaceId: context.workspace.id });
      if (!peer?.request) throw new Error("Automations backend is unavailable on this machine");
      for (;;) {
        cancellation.signal.throwIfAborted();
        const response = chatRecord(await peer.request("manage", { action: "archive", automationId: definition.id, expectedRevision: revision,
          archiveSessions: true, ...(cursor !== undefined ? { archiveSessionAfter: cursor } : {}) }, { signal: cancellation.signal }));
        cancellation.signal.throwIfAborted();
        if (this.connectedKey !== contextKey(context)) return;
        parseManagementResult(response);
        if (response["automationId"] !== definition.id) throw new Error("Invalid session archive management response");
        const saved = chatRecord(response["definition"]);
        if (saved["id"] !== definition.id || typeof saved["revision"] !== "number" || !Number.isSafeInteger(saved["revision"])
          || typeof saved["archivedAt"] !== "string") throw new Error("Invalid archived definition response");
        revision = saved["revision"];
        const summary = parseSessionArchiveSummary(response["sessionArchive"]);
        const aggregate = new Map(state.sessionArchive?.summary.results.map((result) => [result.sessionId, result]));
        for (const result of summary.results) aggregate.set(result.sessionId, result);
        const unconfirmedBatch = state.sessionArchive?.unconfirmedBatch;
        state.sessionArchive = { automationId: definition.id, expectedRevision: revision, summary: { ...summary, results: [...aggregate.values()] },
          ...(!summary.traversalComplete && unconfirmedBatch !== undefined ? { unconfirmedBatch } : {}) };
        if (state.routeKey === undefined) {
          state.showArchived = true;
          state.selectedId = definition.id;
        }
        state.notice = summary.traversalComplete ? "Automation archived and schedule paused. Session traversal finished; review aggregate outcomes below." : "Archiving recorded sessions automatically…";
        this.render(state);
        if (summary.traversalComplete) break;
        if (summary.stopReason && summary.stopReason !== "budget") {
          state.notice = `Session archive stopped (${summary.stopReason}); remaining sessions were not attempted. Inspect before continuing or retrying.`;
          break;
        }
        const next = summary.continuationAfter;
        if (next === undefined || visited.has(next)) {
          state.notice = "Session archive stopped without cursor progress; remaining sessions were not attempted. Inspect before retrying.";
          break;
        }
        visited.add(next);
        cursor = next;
      }
    } catch (error) {
      state.error = `${errorMessage(error)}. The latest batch may already have occurred; its outcomes are unconfirmed. Inspect before retrying. Earlier aggregate results are retained.`;
      if (state.sessionArchive !== undefined) state.sessionArchive.unconfirmedBatch = state.error;
      state.notice = "Session archive stopped; no further batches will be sent.";
    } finally {
      delete state.archiveCancellation;
      state.mutating = false;
      if (this.connectedKey === contextKey(context)) {
        const error = state.error;
        this.detachRequest(state);
        await this.refresh(context);
        if (error !== undefined) state.error = error;
        this.render(state);
      }
    }
  }

  private async mutate(context: WorkspacePanelContextV5, input: JsonValue, notice: string): Promise<void> {
    const state = this.stateFor(context);
    if (state.mutating) return;
    state.mutating = true;
    state.error = undefined;
    state.notice = undefined;
    this.render(state);
    try {
      const peer = context.backend?.forScope({ kind: "workspace", projectId: context.workspace.projectId, workspaceId: context.workspace.id });
      if (peer?.request === undefined) throw new Error("Automations backend is unavailable on this machine");
      const response = await peer.request("manage", input);
      parseManagementResult(response);
      if (this.connectedKey !== contextKey(context)) return;
      state.notice = notice;
      this.clearTimer();
      this.detachRequest(state);
      await this.refresh(context);
    } catch (error) {
      if (this.connectedKey === contextKey(context)) {
        this.detachRequest(state);
        await this.refresh(context);
        state.error = `${errorMessage(error)}. The action may already have occurred; refresh was attempted. Inspect current state before explicitly retrying.`;
      }
    } finally {
      state.mutating = false;
      if (this.connectedKey === contextKey(context)) this.render(state);
    }
  }

  private async request<T>(context: WorkspacePanelContextV5, operation: string, input: JsonValue, parser: (value: unknown) => T, signal: AbortSignal): Promise<T> {
    if (context.peer?.request === undefined) throw new Error("Automations backend is unavailable on this machine");
    const envelope = parseAutomationEnvelope(await context.peer.request(operation, input, { signal }));
    if (!envelope.ok) throw new AutomationDomainError(envelope.error.code, envelope.error.message);
    return parser(envelope.value);
  }

  private schedule(context: WorkspacePanelContextV5, state: AutomationPanelState): void {
    this.clearTimer();
    if (!this.visible || this.connectedKey !== contextKey(context)) return;
    const delay = hasActiveRuns(state.snapshot) ? ACTIVE_POLL_INTERVAL_MS : IDLE_POLL_INTERVAL_MS;
    this.timer = this.timers.setTimeout(() => {
      this.timer = undefined;
      if (this.visible && this.connectedKey === contextKey(context)) void this.refresh(context);
    }, delay);
  }

  private accepts(state: AutomationPanelState, context: WorkspacePanelContextV5, sequence: number): boolean {
    return state.retained && state.requestSequence === sequence && this.connectedKey === contextKey(context);
  }

  private invalidateConnectedRequest(): void {
    if (this.connectedKey === undefined) return;
    const state = this.states.get(this.connectedKey);
    if (!state) return;
    state.archiveCancellation?.abort(new Error("Session archive view disconnected; inspect before retrying"));
    if (state.targetDiscovery) {
      state.targetDiscovery.abort();
      delete state.targetDiscovery;
      state.targetError = "Target discovery was interrupted. The current workspace is still available.";
    }
    this.detachRequest(state);
    resetDetail(state);
    delete state.confirmation;
  }

  private detachRequest(state: AutomationPanelState): void {
    state.requestSequence += 1;
    state.snapshotValid = false;
    state.snapshotCancellation?.abort();
    delete state.snapshotCancellation;
    delete state.attestation;
    state.request = undefined;
  }

  private stateFor(context: WorkspacePanelContextV5): AutomationPanelState {
    const key = contextKey(context);
    const existing = this.states.get(key);
    if (existing !== undefined) {
      existing.context = context;
      this.states.delete(key);
      this.states.set(key, existing);
      return existing;
    }
    if (this.states.size >= STATE_LIMIT) {
      const oldest: string | undefined = this.states.keys().next().value;
      if (oldest !== undefined) {
        const state = this.states.get(oldest);
        if (state !== undefined) { state.retained = false; this.detachRequest(state); resetDetail(state); }
        this.states.delete(oldest);
      }
    }
    const created: AutomationPanelState = { context, snapshotValid: false, loading: false, mutating: false, error: undefined, notice: undefined, retained: true, requestSequence: 0, request: undefined };
    this.states.set(key, created);
    return created;
  }

  private reconcileSelection(state: AutomationPanelState): void {
    if (state.linkedId !== undefined) {
      const linked = state.snapshot?.definitions.find((item) => item.id === state.linkedId);
      if (linked) {
        state.showArchived = linked.archivedAt !== undefined;
        state.selectedId = linked.id;
        if (state.filter !== triggerKind(linked)) state.filter = "all";
      } else {
        delete state.selectedId;
        delete state.confirmation;
      }
      return;
    }
    const visible = visibleDefinitions(state);
    if (visible.some((definition) => definition.id === state.selectedId)) return;
    const first = visible[0];
    if (first === undefined) delete state.selectedId;
    else state.selectedId = first.id;
  }

  private clearTimer(): void {
    if (this.timer === undefined) return;
    this.timers.clearTimeout(this.timer);
    this.timer = undefined;
  }

  private render(state: AutomationPanelState): void {
    if (state.retained && this.connectedKey === contextKey(state.context)) state.context.host.requestRender();
  }
}

export class AutomationDomainError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

function selectedDefinition(state: AutomationPanelState, expected?: AutomationDefinition): AutomationDefinition | undefined {
  const current = state.snapshot?.definitions.find((item) => item.id === state.selectedId);
  if (current?.projectId !== state.context.workspace.projectId || current.workspaceId !== state.context.workspace.id) return undefined;
  if (expected && (expected.id !== current.id || expected.revision !== current.revision
    || expected.projectId !== current.projectId || expected.workspaceId !== current.workspaceId)) return undefined;
  return current;
}

function retainedRunCount(snapshot: AutomationSnapshot | undefined, automationId: string): number | undefined {
  const statistics = snapshot?.costStatistics;
  return statistics && (statistics.find((entry) => entry.automationId === automationId)?.count ?? 0);
}

function mergeRuns(newer: AutomationRun[], older: AutomationRun[]): AutomationRun[] {
  const ids = new Set(newer.map((run) => run.id));
  return [...newer, ...older.filter((run) => !ids.has(run.id))];
}

function discardHistory(state: AutomationPanelState): void {
  state.history?.pageRequest?.abort();
  state.history?.statusRequest?.cancellation.abort();
  delete state.history;
}

function resetDetail(state: AutomationPanelState): void {
  delete state.attestation;
  discardHistory(state);
}

export function historyFor(state: AutomationPanelState, definition: AutomationDefinition): RunHistory | undefined {
  const history = state.history;
  return history?.automationId === definition.id && history.revision === definition.revision ? history : undefined;
}

export function reconciliationPrerequisite(definition: AutomationDefinition): string | undefined {
  if (definition.diagnostics?.blocker?.ambiguousSession === true) return "Conflicting session identities. Reconciliation is unavailable; inspect Sessions.";
  if (definition.archivedAt !== undefined) return "Reconciliation requires an unarchived automation.";
  if (definition.enabled || definition.nextRunAt !== undefined) return "Pause scheduling before reconciling.";
  if (definition.diagnostics?.activeRunId !== undefined) return "Wait for active or queued work to settle before reconciling.";
  return undefined;
}

export function canReconcile(state: AutomationPanelState, definition: AutomationDefinition): boolean {
  const current = selectedDefinition(state, definition);
  const runId = definition.diagnostics?.blocker?.runId;
  return !state.mutating && state.snapshotValid && state.workspaceActivity !== true && (state.detailTab ?? "overview") === "overview"
    && current !== undefined && reconciliationPrerequisite(current) === undefined
    && runId !== undefined && runId.length > 0 && current.diagnostics?.blocker?.runId === runId;
}

export function attested(state: AutomationPanelState, definition: AutomationDefinition): boolean {
  const attestation = state.attestation;
  return attestation?.automationId === definition.id && attestation.expectedRevision === definition.revision
    && attestation.runId === definition.diagnostics?.blocker?.runId;
}

export function workState(state: AutomationPanelState, automationId: string) {
  const diagnostics = state.snapshot?.definitions.find((item) => item.id === automationId)?.diagnostics;
  // Legacy hosts only expose recent runs. A historical unknown must never override current diagnostics.
  const legacy = diagnostics === undefined ? state.snapshot?.runs.filter((run) => run.automationId === automationId) ?? [] : [];
  const blocked = diagnostics?.blocker !== undefined || legacy.some((run) => run.status === "unknown");
  return { blocked, busy: blocked || diagnostics?.activeRunId !== undefined || legacy.some((run) => ACTIVE_STATUSES.has(run.status)) };
}

export function activeRunCount(snapshot: AutomationSnapshot | undefined): number {
  if (!snapshot) return 0;
  const active = new Set(snapshot.runs.filter((run) => ACTIVE_STATUSES.has(run.status)).map((run) => run.id));
  for (const item of snapshot.definitions) if (item.diagnostics?.activeRunId !== undefined) active.add(item.diagnostics.activeRunId);
  return active.size;
}

export function hasActiveRuns(snapshot: AutomationSnapshot | undefined): boolean {
  return activeRunCount(snapshot) > 0;
}

export function availableThinkingLevels(snapshot: AutomationSnapshot | undefined, policy: AutomationModelPolicy): readonly string[] {
  if (snapshot === undefined || policy.mode === "default") return snapshot?.thinkingLevels ?? [];
  return snapshot.models.find((model) => model.provider === policy.provider && model.id === policy.id)?.thinkingLevels ?? snapshot.thinkingLevels;
}

function editorDraft(editor: AutomationEditor): AutomationDraft {
  return {
    name: editor.name,
    ...(editor.description.trim() === "" ? {} : { description: editor.description }),
    prompt: editor.prompt,
    trigger: editor.trigger,
    model: editor.model,
    thinking: editor.thinking,
    timeoutMs: editor.timeoutMs,
  };
}

function contextKey(context: WorkspacePanelContextV5): string {
  return `${context.machine.id}\u0000${context.workspace.projectId}\u0000${context.workspace.id}`;
}

function json(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Automations input contains a non-finite number");
    return value;
  }
  if (Array.isArray(value)) return value.map(json);
  if (typeof value === "object") {
    const result: Record<string, JsonValue> = {};
    for (const [key, child] of Object.entries(value)) if (child !== undefined) result[key] = json(child);
    return result;
  }
  throw new Error("Automations input is not JSON-compatible");
}

function parseManagementResult(value: unknown): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)
    || !("machine" in value) || !("project" in value) || !("workspace" in value)
    || !("message" in value) || typeof value.message !== "string") throw new Error("Invalid Automations management response");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
