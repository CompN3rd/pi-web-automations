import type { PiWebHostWorkspaceSelection, PiWebHostWorkspacesV1, PluginCatalogV1 } from "@jmfederico/pi-web/server-plugin-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AutomationService } from "./server/automation-service.js";
import type { AutomationDefinition } from "./server/contracts.js";
import { discoverAutomations, exactDefinitions, summarizeDefinition } from "./server/discovery.js";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function selection(id: string) { return { projectId: `p-${id}`, workspaceId: id }; }
function authority(id: string, path = `/${id}`) {
  return { project: { id: `p-${id}`, name: id, path }, workspace: { id, projectId: `p-${id}`, label: id, isMain: true, path } };
}
function definition(id: string): AutomationDefinition {
  return { ...selection(id), workspacePath: `/old/${id}`, id, name: id, description: "Scheduled", prompt: "hidden prompt", enabled: true,
    revision: 3, testedRevision: 2, nextRunAt: "soon", trigger: { type: "interval", intervalMs: 60000 },
    model: { mode: "default" }, thinking: { mode: "default" }, timeoutMs: 60000, abortGraceMs: 2000, createdAt: "then", updatedAt: "now",
    diagnostics: { history: [{ at: "now", reason: "enabled", source: "operator", revision: 3 }] } };
}
function inventory(count: number, large = false) {
  const saved = definition("a");
  if (large) saved.diagnostics = { history: Array.from({ length: 10 }, () => ({ at: "now", reason: "動".repeat(220), source: "scheduler", revision: 3 })) };
  return Array.from({ length: count }, (_, index) => ({ ...saved, id: String(index).padStart(3, "0") }));
}
function fixture(ids = ["a", "b", "empty"]) {
  const projects = vi.fn<PluginCatalogV1["projects"]["list"]>(() => Promise.resolve(ids.map((id) => authority(id).project)));
  const pages = vi.fn<PluginCatalogV1["workspaces"]["list"]>((projectId) => Promise.resolve([authority(projectId.slice(2)).workspace]));
  const catalog: PluginCatalogV1 = { version: 1, projects: { list: projects, get: vi.fn() }, workspaces: { list: pages, get: vi.fn() },
    sessions: { list: vi.fn(), get: vi.fn() } };
  const resolve = vi.fn<PiWebHostWorkspacesV1["resolve"]>(({ workspaceId }) => Promise.resolve(authority(workspaceId)));
  const definitionScopes = vi.fn((path?: string) => ids.filter((id) => id !== "empty" && (path === undefined || path === `/${id}`)).map(selection));
  const list = vi.fn<AutomationService["list"]>(({ workspaceId }) => workspaceId === "empty" ? [] : [definition(workspaceId)]);
  const cancel = new AbortController();
  const discover = (scope?: string, current?: PiWebHostWorkspaceSelection, hint?: unknown) => discoverAutomations({ definitionScopes, list },
    { version: 1, resolve }, catalog, { scope }, current, hint, cancel.signal, Date.now() + 8000);
  return { projects, pages, resolve, definitionScopes, list, discover, cancel };
}
function gate() {
  let release = () => { /* assigned synchronously */ };
  const wait = new Promise<void>((done) => { release = done; });
  return { release, wait };
}

describe("summarizeDefinition", () => {
  it.each([{ command: "/bin/check", args: ["hidden arg"] }, { url: "https://hidden.example/", path: ["hidden key"] }])("keeps compact watch status without source or observed data", (source) => {
    const saved = definition("w");
    const summary = summarizeDefinition({ ...saved, archivedAt: "today", trigger: { type: "watch", source, match: "equals", equals: "hidden expected value", intervalMs: 60000 },
      watchState: { checkedAt: "today", triggeredAt: "then", failures: 2, error: "hidden probe result", cursor: "hidden cursor", fingerprint: "hidden hash" } });
    expect(summary).toMatchObject({ id: "w", name: "w", description: "Scheduled", enabled: true, archivedAt: "today", revision: 3, testedRevision: 2,
      nextRunAt: "soon", diagnostics: saved.diagnostics, trigger: { type: "watch", match: "equals", intervalMs: 60000 },
      watchState: { checkedAt: "today", triggeredAt: "then", failures: 2, errored: true } });
    expect(summary.summary).toContain("Archived");
    expect(JSON.stringify(summary)).not.toContain("hidden");
    expect(summary.trigger).not.toHaveProperty("source");
    expect(summary).not.toHaveProperty("workspacePath");
  });

  it("bounds legacy display text and cron expressions without changing the saved definition", () => {
    const long = "x".repeat(530000);
    const saved = { ...definition("a"), name: long, description: long };
    const summary = summarizeDefinition({ ...saved, trigger: { type: "cron", expression: long, timeZone: "UTC" } });
    expect(summary.name).toHaveLength(120);
    expect(summary.description).toHaveLength(500);
    expect(JSON.stringify(summary.trigger).length).toBeLessThan(600);
    expect(saved.description).toBe(long);
  });
});

describe("exactDefinitions", () => {
  const scope = { ...selection("a"), workspacePath: "/a" };

  it("limits hydration to one lookahead, and resumes after the last returned id without duplicates", () => {
    const rows = inventory(101);
    const list = vi.fn<AutomationService["list"]>().mockReturnValueOnce(rows).mockReturnValueOnce(rows.slice(100));
    const first = exactDefinitions({ list }, scope);
    expect(list).toHaveBeenNthCalledWith(1, scope, { limit: 101 });
    expect(first.definitions).toHaveLength(100);
    expect(first.nextAfterId).toBe("099");
    const last = exactDefinitions({ list }, scope, first.nextAfterId);
    expect(list).toHaveBeenNthCalledWith(2, scope, { limit: 101, afterId: "099" });
    expect(last).not.toHaveProperty("nextAfterId");
    expect([...first.definitions, ...last.definitions].map(({ id }) => id)).toEqual(rows.map(({ id }) => id));
  });

  it("keeps a UTF-8 byte-limited prefix and resumes without losing the first overflow row", () => {
    const rows = inventory(100, true);
    const list = vi.fn(() => rows);
    const page = exactDefinitions({ list }, scope);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(512 * 1024);
    expect(page.definitions.length).toBeGreaterThan(0);
    expect(page.definitions.length).toBeLessThan(100);
    expect(page.nextAfterId).toBe(rows[page.definitions.length - 1]?.id);
    list.mockReturnValue(rows.slice(page.definitions.length));
    const rest = exactDefinitions({ list }, scope, page.nextAfterId);
    expect(rest.definitions[0]?.id).toBe(rows[page.definitions.length]?.id);
    expect(rest).not.toHaveProperty("nextAfterId");
  });

  it("distinguishes an empty final page from an unreturnable row or a stuck continuation", () => {
    expect(exactDefinitions({ list: () => [] }, scope)).toEqual({ definitions: [] });
    const oversized = { ...definition("a"), id: "x".repeat(530000) };
    expect(() => exactDefinitions({ list: () => [oversized] }, scope)).toThrow("Cannot make progress");
    expect(() => exactDefinitions({ list: () => inventory(101) }, scope, "099")).toThrow("Cannot make progress");
  });
});

describe("discoverAutomations scopes", () => {
  it("includes empty targets, resolves once each, and prioritizes an unambiguous freshly matching cwd on a full catalog", async () => {
    const f = fixture();
    const result = await f.discover(undefined, undefined, "/b");
    expect(result).toMatchObject({ complete: true, currentWorkspace: { id: "b" }, unavailableWorkspaces: 0, workspaces: [
      { project: { id: "p-b" }, workspace: { id: "b" }, definitions: [{ id: "b", trigger: { type: "interval", intervalMs: 60000 } }] },
      { workspace: { id: "a" } }, { workspace: { id: "empty" }, definitions: [] },
    ] });
    expect(f.definitionScopes).toHaveBeenCalledExactlyOnceWith();
    expect(f.resolve.mock.calls.map(([target]) => target)).toEqual([selection("b"), selection("a"), selection("empty")]);
    expect(f.list).toHaveBeenCalledWith({ ...selection("b"), workspacePath: "/b" }, { limit: 101 });
  });

  it("does not infer current from catalog aliases, fresh aliases, changed paths or incomplete pages", async () => {
    const f = fixture();
    f.pages.mockResolvedValueOnce([authority("a", "/b").workspace]);
    expect(await f.discover("all", undefined, "/b")).not.toHaveProperty("currentWorkspace");
    f.resolve.mockImplementation(({ workspaceId }) => Promise.resolve(authority(workspaceId, "/b")));
    expect(await f.discover("all", undefined, "/b")).not.toHaveProperty("currentWorkspace");
    f.resolve.mockImplementation(({ workspaceId }) => Promise.resolve(authority(workspaceId, "/moved")));
    expect(await f.discover("all", undefined, "/b")).not.toHaveProperty("currentWorkspace");
    f.resolve.mockImplementation(({ workspaceId }) => Promise.resolve(authority(workspaceId)));
    f.pages.mockRejectedValueOnce(new Error("private provider error"));
    const partial = await f.discover("all", undefined, "/b");
    expect(partial).not.toHaveProperty("currentWorkspace");
    expect(partial).toMatchObject({ complete: false, unavailableProjects: 1, stopReason: "unavailable" });
    expect(JSON.stringify(partial)).not.toContain("private");
  });

  it("detects silent catalog omissions without exposing, counting or resolving missing saved routes", async () => {
    const f = fixture(["a"]);
    f.definitionScopes.mockReturnValue([selection("a"), selection("hidden")]);
    const result = await f.discover("all", undefined, "/a");
    expect(result).toMatchObject({ complete: false, stopReason: "unavailable", unavailableProjects: 0, unavailableWorkspaces: 0,
      workspaces: [{ workspace: { id: "a" } }] });
    expect(result.message).toContain("saved");
    expect(result).not.toHaveProperty("currentWorkspace");
    expect(JSON.stringify(result)).not.toContain("hidden");
    expect(f.resolve).toHaveBeenCalledExactlyOnceWith(selection("a"));
  });

  it("saved uses no catalog, does not infer cwd, and never reports unauthorized routes, counts or provider errors", async () => {
    const f = fixture(["a", "secret-1", "secret-2", "b"]);
    f.resolve.mockImplementation(({ workspaceId }) => {
      if (workspaceId.startsWith("secret")) throw new Error(workspaceId);
      return Promise.resolve(authority(workspaceId));
    });
    const result = await f.discover("saved", undefined, "/b");
    expect(result).toMatchObject({ complete: false, stopReason: "unavailable", unavailableWorkspaces: 0,
      workspaces: [{ workspace: { id: "a" } }, { workspace: { id: "b" } }] });
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(result).not.toHaveProperty("currentWorkspace");
    expect(result).not.toHaveProperty("timedOutReads");
    expect(f.definitionScopes).toHaveBeenCalledExactlyOnceWith();
    expect(f.list).toHaveBeenCalledTimes(2);
    expect(f.projects).not.toHaveBeenCalled();
    expect((await f.discover("saved", selection("b"))).workspaces[0]?.workspace.id).toBe("b");
  });

  it("trusted current ignores cwd and saved routing and rechecks access even for empty workspaces", async () => {
    const f = fixture();
    expect(await f.discover("current", selection("empty"), "/a")).toMatchObject({ complete: true, currentWorkspace: { id: "empty" },
      workspaces: [{ workspace: { id: "empty" }, definitions: [] }] });
    f.resolve.mockRejectedValueOnce(new Error("secret"));
    await expect(f.discover("current", selection("empty"), "/a")).rejects.toThrow("BOTH exact projectId/workspaceId");
    expect(f.resolve).toHaveBeenCalledTimes(2);
    expect(f.list).toHaveBeenCalledOnce();
    expect(f.projects).not.toHaveBeenCalled();
    expect(f.definitionScopes).not.toHaveBeenCalled();
  });

  it("treats a matching saved path only as a read-only candidate; detects ambiguity and discards stale paths before listing", async () => {
    const f = fixture();
    const one = await f.discover("current", undefined, "/b");
    expect(one).toMatchObject({ readOnlyCandidates: true, ambiguous: false, workspaces: [{ workspace: { id: "b" } }] });
    expect(one).not.toHaveProperty("currentWorkspace");
    expect(f.definitionScopes).toHaveBeenCalledExactlyOnceWith("/b");
    expect(f.resolve).toHaveBeenCalledExactlyOnceWith(selection("b"));
    f.definitionScopes.mockReturnValue([selection("a"), selection("b"), selection("moved")]);
    f.resolve.mockImplementation(({ workspaceId }) => Promise.resolve(authority(workspaceId, workspaceId === "moved" ? "/new" : "/b")));
    const several = await f.discover("current", undefined, "/b");
    expect(several.message).toContain("BOTH exact projectId/workspaceId");
    expect(several).toMatchObject({ readOnlyCandidates: true, ambiguous: true,
      workspaces: [{ workspace: { id: "a" } }, { workspace: { id: "b" } }] });
    expect(several).not.toHaveProperty("currentWorkspace");
    expect(f.list.mock.calls.map(([s]) => s.workspaceId)).toEqual(["b", "a", "b"]);
    expect(f.projects).not.toHaveBeenCalled();
  });

  it("fails closed on absent, unmatched, inaccessible or incomplete saved path candidates", async () => {
    const f = fixture();
    for (const hint of [undefined, "", "/missing"]) await expect(f.discover("current", undefined, hint)).rejects.toThrow("BOTH exact projectId/workspaceId");
    f.definitionScopes.mockReturnValue([selection("a"), selection("secret")]);
    f.resolve.mockImplementationOnce(() => Promise.resolve(authority("a"))).mockRejectedValueOnce(new Error("secret"));
    await expect(f.discover("current", undefined, "/a")).rejects.toThrow("BOTH exact projectId/workspaceId");
    expect(f.projects).not.toHaveBeenCalled();
    expect(f.list).not.toHaveBeenCalled();
  });

  it("rejects malformed or mismatched host authority before any definition read", async () => {
    const f = fixture(["a"]);
    const { project, workspace } = authority("a");
    for (const malformed of [{ project: { ...project, id: "x" }, workspace }, { project, workspace: { ...workspace, projectId: "x" } },
      { project, workspace: { ...workspace, id: "x" } }, { project, workspace: { ...workspace, path: "" } }, { project, workspace: { ...workspace, path: "relative" } }]) {
      f.resolve.mockResolvedValueOnce(malformed);
      expect(await f.discover()).toMatchObject({ workspaces: [], complete: false, unavailableWorkspaces: 1 });
    }
    expect(f.list).not.toHaveBeenCalled();
  });
});

describe("discovery budgets", () => {
  it("keeps successful groups in catalog order despite slow reads, aborts timed-out catalog calls and ignores late resolutions", async () => {
    const f = fixture(["a", "b", "c", "d"]);
    const { wait, release } = gate();
    f.pages.mockImplementationOnce(async () => { await wait; return [authority("a").workspace]; });
    f.resolve.mockImplementationOnce(async () => { await wait; return authority("b"); });
    const pending = f.discover();
    await vi.advanceTimersByTimeAsync(4000);
    expect(await pending).toMatchObject({ complete: false, unavailableProjects: 1, unavailableWorkspaces: 1, timedOutReads: 2, stopReason: "timeout",
      workspaces: [{ workspace: { id: "c" } }, { workspace: { id: "d" } }] });
    expect(f.pages.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.list).toHaveBeenCalledTimes(2);
  });

  it("never returns a single candidate as a match when another candidate times out", async () => {
    const f = fixture();
    const { wait, release } = gate();
    f.definitionScopes.mockReturnValue([selection("a"), selection("b")]);
    f.resolve.mockImplementationOnce(async () => { await wait; return authority("a", "/b"); });
    const pending = expect(f.discover("current", undefined, "/b")).rejects.toThrow("BOTH exact projectId/workspaceId");
    await vi.advanceTimersByTimeAsync(1600);
    await pending;
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.list).not.toHaveBeenCalled();
  });

  it("enforces bounded concurrency and returns useful partial results before the outer management timeout", async () => {
    const f = fixture(Array.from({ length: 60 }, (_, index) => String(index)));
    let active = 0;
    let peak = 0;
    f.resolve.mockImplementation(async ({ workspaceId }) => {
      peak = Math.max(peak, ++active);
      await new Promise((done) => setTimeout(done, 1000));
      active--;
      return authority(workspaceId);
    });
    const pending = f.discover();
    await vi.advanceTimersByTimeAsync(7500);
    const result = await pending;
    expect(result).toMatchObject({ complete: false, stopReason: "budget" });
    expect(result.workspaces.length).toBeGreaterThan(0);
    expect(result.workspaces.length).toBeLessThan(60);
    expect(peak).toBe(4);
    await vi.runAllTimersAsync();
  });

  it.each(["saved", "all"])("keeps queued healthy %s targets when a stalled worker still occupies a slot", async (scope) => {
    const ids = ["a", "b", "c", "d", "e", "f", "g", "h"];
    const f = fixture(ids);
    const { wait, release } = gate();
    let active = 0;
    let peak = 0;
    async function dependency(id: string) {
      peak = Math.max(peak, ++active);
      if (id === "a") await wait;
      else await new Promise((done) => setTimeout(done, 1000));
      active--;
      return authority(id);
    }
    if (scope === "all") f.pages.mockImplementation(async (projectId) => [(await dependency(projectId.slice(2))).workspace]);
    f.resolve.mockImplementation(({ workspaceId }) => dependency(workspaceId));
    const pending = f.discover(scope);
    await vi.advanceTimersByTimeAsync(6500);
    const result = await pending;
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(result).toMatchObject({ complete: false, stopReason: "timeout" });
    expect(result.workspaces.map(({ workspace }) => workspace.id)).toEqual(ids.slice(1));
    expect(peak).toBe(4);
    expect(active).toBe(0);
    expect(f.list).toHaveBeenCalledTimes(7);
  });

  it("reclaims slots when slow providers finish after their individual deadlines", async () => {
    const ids = Array.from({ length: 12 }, (_, i) => String(i));
    const f = fixture(ids);
    let active = 0;
    let peak = 0;
    f.resolve.mockImplementation(async ({ workspaceId }) => {
      peak = Math.max(peak, ++active);
      await new Promise((done) => setTimeout(done, Number(workspaceId) < 3 ? 1600 : 1000));
      active--;
      return authority(workspaceId);
    });
    const pending = f.discover("saved");
    await vi.advanceTimersByTimeAsync(7500);
    const result = await pending;
    expect(result.workspaces.map(({ workspace }) => workspace.id)).toEqual(ids.slice(3));
    expect(result.stopReason).toBe("timeout");
    expect(peak).toBe(4);
  });

  it("never admits more than four unresolved dependencies per request even after timeouts", async () => {
    const f = fixture(Array.from({ length: 16 }, (_, i) => String(i)));
    const { wait, release } = gate();
    f.resolve.mockImplementation(async ({ workspaceId }) => { await wait; return authority(workspaceId); });
    const pending = f.discover("saved");
    await vi.advanceTimersByTimeAsync(7500);
    expect(await pending).toMatchObject({ complete: false, stopReason: "capacity" });
    expect(f.resolve).toHaveBeenCalledTimes(4);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.list).not.toHaveBeenCalled();
  });

  it("retains a global cap across repeated requests until the underlying uncancellable calls actually settle", async () => {
    const f = fixture(["a", "b", "c", "d"]);
    const { wait, release } = gate();
    f.resolve.mockImplementation(async () => { await wait; throw new Error("late rejection"); });
    for (let attempt = 0; attempt < 4; attempt++) {
      const pending = f.discover("saved");
      await vi.advanceTimersByTimeAsync(1600);
      expect(await pending).toMatchObject({ complete: false, unavailableWorkspaces: 0, stopReason: "timeout" });
    }
    expect(await f.discover("saved")).toMatchObject({ complete: false, stopReason: "capacity" });
    expect(f.resolve).toHaveBeenCalledTimes(16);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.list).not.toHaveBeenCalled();
    expect(await fixture().discover()).toMatchObject({ complete: true });
  });

  it.each(["catalog", "authority"])("propagates cancellation immediately during %s without processing late results", async (stage) => {
    const f = fixture();
    const { wait, release } = gate();
    if (stage === "catalog") f.projects.mockImplementation(async () => { await wait; return [authority("a").project]; });
    else f.resolve.mockImplementation(async () => { await wait; return authority("a"); });
    const pending = f.discover();
    await vi.advanceTimersByTimeAsync(0);
    f.cancel.abort(new Error("lifetime ended"));
    await expect(pending).rejects.toThrow("lifetime ended");
    expect(vi.getTimerCount()).toBe(0);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.list).not.toHaveBeenCalled();
  });

  it("retains a byte-limited group prefix in broad results but fails closed on incomplete current candidates", async () => {
    const f = fixture(["a"]);
    const rows = inventory(100, true);
    f.list.mockReturnValue(rows);
    const page = await f.discover("saved");
    expect(page).toMatchObject({ complete: false, stopReason: "limit" });
    expect(Buffer.byteLength(JSON.stringify(page.workspaces))).toBeLessThanOrEqual(512 * 1024);
    const ids = page.workspaces[0]?.definitions.map(({ id }) => id) ?? [];
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.length).toBeLessThan(rows.length);
    expect(ids).toEqual(rows.slice(0, ids.length).map(({ id }) => id));
    expect(f.list).toHaveBeenCalledExactlyOnceWith({ ...selection("a"), workspacePath: "/a" }, { limit: 101 });
    await expect(f.discover("current", undefined, "/a")).rejects.toThrow("BOTH exact projectId/workspaceId");
  });

  it("requests only the remaining global allowance plus one lookahead before hydrating the last group", async () => {
    const f = fixture(["a", "b", "c", "d", "e", "f"]);
    f.list.mockReturnValue(inventory(100)).mockReturnValueOnce(inventory(80));
    const page = await f.discover();
    expect(page).toMatchObject({ complete: false, stopReason: "limit" });
    expect(page.workspaces.map((group) => group.definitions.length)).toEqual([80, 100, 100, 100, 100, 20]);
    expect(f.list).toHaveBeenLastCalledWith({ ...selection("f"), workspacePath: "/f" }, { limit: 21 });
  });

  it("marks inventory limits explicitly instead of returning a misleading complete list", async () => {
    const f = fixture(Array.from({ length: 300 }, (_, index) => String(index)));
    expect(await f.discover("saved")).toMatchObject({ complete: false, stopReason: "limit" });
    expect(f.resolve).toHaveBeenCalledTimes(256);
    f.list.mockReturnValue(inventory(101));
    const result = await f.discover("all");
    expect(result).toMatchObject({ complete: false, stopReason: "limit" });
    expect(result.workspaces[0]?.definitions).toHaveLength(100);
    expect(result.workspaces.flatMap((group) => group.definitions)).toHaveLength(500);
  });
});
