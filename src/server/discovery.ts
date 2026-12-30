import { isAbsolute } from "node:path";
import type { PiWebHostWorkspaceAuthority, PiWebHostWorkspaceSelection, PiWebHostWorkspacesV1, PluginCatalogV1 } from "@jmfederico/pi-web/server-plugin-api";
import { diagnosticSummary } from "../browser/diagnostics.js";
import type { AutomationService } from "./automation-service.js";
import type { AutomationDefinition, AutomationScope } from "./contracts.js";

type Selection = PiWebHostWorkspaceSelection;
type Target = Selection & { path?: string };
type StopReason = "unavailable" | "timeout" | "limit" | "capacity" | "budget";
const PARALLEL_READS = 4;
const MAX_OUTSTANDING = 16;
const MAX_TARGETS = 256;
const MAX_DEFINITIONS = 500;
const WORKSPACE_PAGE_SIZE = 100;
const MAX_RESULT_BYTES = 512 * 1024;
const DEPENDENCY_MS = 1500;
const CURRENT_ERROR = "Current workspace discovery is incomplete or no matching saved workspace is available; supply BOTH exact projectId/workspaceId";

function compact(value: string, limit: number) {
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
}

export function summarizeDefinition(definition: AutomationDefinition) {
  const { id, name, description, enabled, revision, testedRevision, archivedAt, nextRunAt, trigger, diagnostics, watchState } = definition;
  const schedule = trigger.type === "watch" ? { type: trigger.type, intervalMs: trigger.intervalMs, match: trigger.match,
    recurring: trigger.recurring, expiresAt: trigger.expiresAt?.slice(0, 64) }
    : trigger.type === "cron" ? { type: trigger.type, expression: compact(trigger.expression, 512), timeZone: compact(trigger.timeZone, 128) } : trigger;
  return { id, name: compact(name, 120), description: description === undefined ? undefined : compact(description, 500),
    enabled, revision, testedRevision, archivedAt, nextRunAt, diagnostics, summary: compact(diagnosticSummary(definition), 512), trigger: schedule,
    ...(watchState ? { watchState: { checkedAt: watchState.checkedAt.slice(0, 64), triggeredAt: watchState.triggeredAt?.slice(0, 64),
      matched: watchState.matched, failures: watchState.failures, errored: watchState.error !== undefined } } : {}) };
}

function jsonBytes(value: object) { return Buffer.byteLength(JSON.stringify(value)); }

// The caller accounts for the empty array and its envelope. Add only the rows and separators that fit.
function definitionPrefix(rows: AutomationDefinition[], limit: number, bytes: number, withCursor: boolean) {
  const definitions = [];
  for (const row of rows) {
    if (definitions.length === limit) break;
    const summary = summarizeDefinition(row);
    const size = jsonBytes(summary) + (definitions.length ? 1 : 0);
    // Adding a field to a nonempty object costs a comma instead of two braces.
    const cursorBytes = withCursor && definitions.length + 1 < rows.length ? jsonBytes({ nextAfterId: row.id }) - 1 : 0;
    if (size + cursorBytes > bytes) break;
    definitions.push(summary);
    bytes -= size;
  }
  return { definitions, bytes };
}

/** The caller must freshly resolve this exact scope for every page, including continuations. */
export function exactDefinitions(service: Pick<AutomationService, "list">, scope: AutomationScope, afterId?: string) {
  const rows = service.list(scope, { limit: WORKSPACE_PAGE_SIZE + 1, ...(afterId === undefined ? {} : { afterId }) });
  const { definitions } = definitionPrefix(rows, WORKSPACE_PAGE_SIZE, MAX_RESULT_BYTES - jsonBytes({ definitions: [] }), true);
  if (definitions.length === rows.length) return { definitions };
  const nextAfterId = definitions.at(-1)?.id;
  if (!validId(nextAfterId) || nextAfterId === afterId) throw new Error("Cannot make progress within the exact definition page limit");
  return { definitions, nextAfterId };
}

// A timed-out resolver has no cancellation API. Count the actual provider promise, not our wait for it.
let outstanding = 0;

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}
function validId(value: unknown): value is string { return text(value) && value.length <= 512; }
function same(a: Selection, b: Selection) { return a.projectId === b.projectId && a.workspaceId === b.workspaceId; }
function targetKey(target: Selection) { return JSON.stringify([target.projectId, target.workspaceId]); }

export function validateAuthority(scope: Selection, authority: PiWebHostWorkspaceAuthority) {
  const { project, workspace } = authority;
  if (!validId(scope.projectId) || !validId(scope.workspaceId) || project.id !== scope.projectId || workspace.projectId !== scope.projectId || workspace.id !== scope.workspaceId
    || !text(project.path) || !isAbsolute(project.path) || !text(workspace.path) || !isAbsolute(workspace.path)
    || !text(project.name) || !text(workspace.label) || typeof workspace.isMain !== "boolean") {
    throw new Error("Invalid workspace authority");
  }
  // Keep the validated identities stable while other discovery reads settle.
  return { project: { ...project }, workspace: { ...workspace } };
}

/** Read-only discovery. Neither stored paths nor catalog entries are authority to read a definition. */
export async function discoverAutomations(service: Pick<AutomationService, "definitionScopes" | "list">, workspaces: PiWebHostWorkspacesV1,
  catalog: PluginCatalogV1, input: Record<string, unknown>, current: Selection | undefined, hint: unknown, signal: AbortSignal, deadline: number) {
  signal.throwIfAborted();
  const scope = input["scope"] === undefined ? "all" : input["scope"];
  if (scope !== "all" && scope !== "saved" && scope !== "current") throw new Error("Invalid discovery scope");
  const hinted = scope === "current" && !current;
  const finishBy = deadline - 500;
  const resolveBy = finishBy - 300;
  const catalogBy = resolveBy - DEPENDENCY_MS;
  const failures = new Set<StopReason>();
  let unavailableProjects = 0;
  let unavailableWorkspaces = 0;
  let timedOutReads = 0;
  let inFlight = 0;

  async function admitted<T>(work: () => Promise<T>): Promise<T> {
    inFlight++;
    outstanding++;
    try { return await work(); }
    finally { inFlight--; outstanding--; }
  }

  function freeSlots() { return Math.min(PARALLEL_READS - inFlight, MAX_OUTSTANDING - outstanding); }

  async function parallel<T, U>(items: readonly T[], readItem: (item: T) => Promise<U>): Promise<U[]> {
    const results: U[] = [];
    let next = 0;
    const running = new Map<number, Promise<number>>();
    // Refill every available slot after each wait. Timed-out provider calls keep
    // their slots until they really settle, but do not permanently retire a worker.
    do {
      while (next < items.length && running.size < PARALLEL_READS && freeSlots() > 0) {
        const index = next++;
        const item = items[index];
        if (item !== undefined) running.set(index, readItem(item).then((value) => {
          results[index] = value;
          return index;
        }));
      }
      if (!running.size) break;
      running.delete(await Promise.race(running.values()));
    } while (running.size > 0 || next < items.length);
    if (next < items.length) failures.add("capacity");
    return results;
  }

  function available(until: number) {
    signal.throwIfAborted();
    if (Date.now() < until) return true;
    failures.add("budget");
    return false;
  }
  async function read<T>(kind: "catalog" | "workspace", work: (dependency: AbortSignal) => Promise<T>): Promise<T | undefined> {
    const until = kind === "catalog" ? catalogBy : resolveBy;
    if (!available(until)) return;
    if (freeSlots() <= 0) { failures.add("capacity"); return; }
    const timeout = new AbortController();
    const dependency = AbortSignal.any([signal, timeout.signal]);
    const expires = Math.min(until, Date.now() + DEPENDENCY_MS);
    const timer = setTimeout(() => { timeout.abort(); }, expires - Date.now());
    let abort: () => void = () => undefined;
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => { reject(new Error("Discovery read stopped")); };
      dependency.addEventListener("abort", abort, { once: true });
    });
    try {
      const result = await Promise.race([admitted(() => work(dependency)), cancelled]);
      dependency.throwIfAborted();
      if (Date.now() >= expires) throw new Error("Discovery read expired");
      return result;
    } catch {
      signal.throwIfAborted();
      if (timeout.signal.aborted || Date.now() >= expires) {
        timedOutReads++;
        failures.add(expires === until ? "budget" : "timeout");
      } else failures.add("unavailable");
      if (kind === "catalog") unavailableProjects++;
      else unavailableWorkspaces++;
      return;
    } finally {
      clearTimeout(timer);
      dependency.removeEventListener("abort", abort);
    }
  }

  function bounded<T>(items: readonly T[]): T[] {
    const page = items.slice(0, MAX_TARGETS);
    const inventory: unknown = page;
    if (!Array.isArray(inventory) || inventory.includes(undefined)) throw new Error("Invalid inventory");
    if (items.length > MAX_TARGETS) failures.add("limit");
    return page;
  }
  const targets = new Map<string, Target>();
  function add(target: Target) {
    if (!validId(target.projectId) || !validId(target.workspaceId)) { failures.add("unavailable"); return; }
    const key = targetKey(target);
    if (targets.has(key)) { failures.add("unavailable"); return; }
    if (targets.size >= MAX_TARGETS && !(current && same(target, current))) { failures.add("limit"); return; }
    targets.set(key, target);
  }
  let preferred = current;
  if (scope === "all") {
    const projects = await read("catalog", async (dependency) => {
      const page = await catalog.projects.list({ signal: dependency });
      dependency.throwIfAborted();
      return bounded(page);
    });
    const pages = await parallel(projects ?? [], (project) => read("catalog", async (dependency) => {
      if (!validId(project.id)) throw new Error("Invalid project");
      const page = await catalog.workspaces.list(project.id, { signal: dependency });
      dependency.throwIfAborted();
      return bounded(page).map((workspace) => {
        if (workspace.projectId !== project.id || !text(workspace.path)) throw new Error("Invalid catalog workspace");
        return { projectId: project.id, workspaceId: workspace.id, path: workspace.path };
      });
    }));
    for (const page of pages) for (const target of page ?? []) add(target);
    // A degraded provider can return a successful but incomplete catalog. Saved routes are
    // only a coverage check here, never additional targets or a source of public counts.
    if (available(resolveBy)) {
      try {
        if (service.definitionScopes().some((target) => !targets.has(targetKey(target)))) failures.add("unavailable");
      } catch { failures.add("unavailable"); }
    }
    if (current && !targets.has(targetKey(current))) add(current);
    if (!current && text(hint) && failures.size === 0) {
      const matches = Array.from(targets.values()).filter((target) => target.path === hint);
      if (matches.length === 1) preferred = matches[0];
    }
  } else if (scope === "current" && current) add(current);
  else {
    if (hinted && !text(hint)) throw new Error(CURRENT_ERROR);
    if (available(resolveBy)) {
      try {
        const saved = hinted && text(hint) ? service.definitionScopes(hint) : service.definitionScopes();
        for (const target of bounded(saved)) add(target);
      } catch { failures.add("unavailable"); }
    }
  }
  const ordered = Array.from(targets.values());
  // Resolve the likely current workspace early, but restore catalog order on any fresh path conflict.
  const preferredIndex = ordered.findIndex((target) => preferred !== undefined && same(target, preferred));
  if (preferredIndex > 0) ordered.unshift(...ordered.splice(preferredIndex, 1));
  const authorities = await parallel(bounded(ordered), ({ projectId, workspaceId }) => read("workspace", async (dependency) => {
    const authority = await workspaces.resolve({ projectId, workspaceId });
    dependency.throwIfAborted();
    return validateAuthority({ projectId, workspaceId }, authority);
  }));
  signal.throwIfAborted();
  if (scope === "current" && failures.size > 0) throw new Error(CURRENT_ERROR);
  if (preferred && !current && (authorities[0]?.workspace.path !== hint || authorities.filter((item) => item?.workspace.path === hint).length !== 1)) {
    preferred = undefined;
    authorities.splice(preferredIndex, 0, authorities.shift());
  }
  const groups = [];
  let currentWorkspace;
  let remaining = MAX_DEFINITIONS;
  let bytes = MAX_RESULT_BYTES - jsonBytes([]);
  for (const authority of authorities) {
    if (!authority || (hinted && authority.workspace.path !== hint)) continue;
    if (!available(finishBy)) break;
    const { project, workspace } = authority;
    const selection = { projectId: project.id, workspaceId: workspace.id };
    try {
      const overhead = jsonBytes({ project, workspace, definitions: [] }) + (groups.length ? 1 : 0);
      if (overhead > bytes) { failures.add("limit"); break; }
      const limit = Math.min(remaining, WORKSPACE_PAGE_SIZE);
      const rows = service.list({ ...selection, workspacePath: workspace.path }, { limit: limit + 1 });
      if ((scope === "saved" || hinted) && !rows.length) continue;
      const page = definitionPrefix(rows, limit, bytes - overhead, false);
      if (rows.length && !page.definitions.length) { failures.add("limit"); break; }
      groups.push({ project, workspace, definitions: page.definitions });
      if (preferred && same(selection, preferred)) currentWorkspace = workspace;
      bytes = page.bytes;
      remaining -= page.definitions.length;
      if (page.definitions.length < rows.length) {
        failures.add("limit");
        if (page.definitions.length < limit || !remaining) break;
      }
    } catch {
      signal.throwIfAborted();
      unavailableWorkspaces++;
      failures.add("unavailable");
    }
  }
  signal.throwIfAborted();
  if (scope === "current" && (failures.size > 0 || !groups.length)) throw new Error(CURRENT_ERROR);
  const priority: StopReason[] = ["budget", "capacity", "limit", "timeout", "unavailable"];
  const stopReason = priority.find((reason) => failures.has(reason));
  return { generatedAt: new Date().toISOString(), workspaces: groups, ...(currentWorkspace ? { currentWorkspace } : {}),
    complete: stopReason === undefined, ...(stopReason !== undefined ? { stopReason } : {}),
    // Saved routing records are private until authorized; do not report counts of hidden scopes.
    unavailableWorkspaces: scope === "all" ? unavailableWorkspaces : 0,
    ...(scope === "all" ? { unavailableProjects, timedOutReads } : {}),
    ...(scope === "all" && stopReason !== undefined ? { message: "Discovery incomplete. Try scope 'saved' or supply BOTH exact projectId/workspaceId." } : {}),
    ...(hinted ? { readOnlyCandidates: true, ambiguous: groups.length > 1,
      message: `${groups.length > 1 ? "Ambiguous workspace. " : ""}Read-only saved candidates, not proof of a unique current workspace. Supply BOTH exact projectId/workspaceId.` } : {}) };
}
