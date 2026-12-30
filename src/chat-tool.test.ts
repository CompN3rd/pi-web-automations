import { validateToolArguments, type Tool } from "@earendil-works/pi-ai";
import { renderToolSignature } from "@earendil-works/pi-codemode/declarations";
import type { JsonValue } from "@jmfederico/pi-web/plugin-api";
import { describe, expect, it, vi } from "vitest";
import { chatRecord } from "./browser/chat-protocol.js";
import { registerAutomationChatTool } from "./chat-tool.js";

function fixture() {
  let tool: Tool | undefined;
  let exposure: string | undefined;
  let prepare: ((input: unknown) => unknown) | undefined;
  let execute: ((args: unknown[]) => Promise<unknown>) | undefined;
  const request = vi.fn(() => Promise.resolve({ workspaces: [] }));
  const forScope = vi.fn(() => ({ request }));
  const emit = vi.fn((_channel: string, raw: unknown) => {
    const accept = chatRecord(raw)["accept"];
    if (typeof accept !== "function") throw new Error("Missing host discovery callback");
    Reflect.apply(accept, undefined, [() => ({ machineId: "local", forScope })]);
  });
  registerAutomationChatTool({
    on: vi.fn(), events: { emit, on: vi.fn() }, registerTool: (value) => {
      tool = { name: value.name, description: value.description, parameters: value.parameters };
      exposure = value.exposure;
      prepare = value.prepareArguments;
      execute = async (args) => { const result: unknown = await Reflect.apply(value.execute.bind(value), value, args); return result; };
    },
  });
  if (!tool) throw new Error("Tool not registered");
  const registered = tool;
  const signal = new AbortController().signal;
  const invoke = async (input: Record<string, JsonValue>, validate = true) => {
    if (!execute) throw new Error("Missing tool execute");
    if (validate) prepare?.(input);
    const params: unknown = validate ? validateToolArguments(registered, { type: "toolCall", id: "test", name: registered.name, arguments: input }) : input;
    const result: unknown = await execute(["test", params, signal, undefined, { cwd: "/repo" }]);
    return result;
  };
  return { tool, exposure, invoke, request, forScope, emit, signal };
}

const draft = { name: "Draft", prompt: "Work", trigger: { type: "manual" }, model: { mode: "default" }, thinking: { mode: "default" } };

describe("automations chat-tool schema and action validation", () => {
  it("renders every input through Pi codemode's actual declaration renderer", () => {
    const { tool, exposure } = fixture();
    const declaration = renderToolSignature({ name: tool.name, inputSchema: chatRecord(tool.parameters) });
    expect(exposure).toBe("deferred");
    expect(declaration).not.toContain("args: unknown");
    expect(declaration).toContain('action: "list" | "inspect" | "create" | "update" | "run" | "enable" | "pause" | "archive" | "restore" | "delete" | "cancel" | "reconcile"');
    for (const field of ["automationId", "expectedRevision", "draft", "patch", "runId", "projectId", "workspaceId", "archiveSessions", "archiveSessionAfter", "scope", "afterId", "beforeRunId", "confirmStopped"]) expect(declaration).toContain(`${field}?:`);
    for (const field of ["name", "prompt", "trigger", "model", "thinking"]) expect(declaration).toContain(`${field}:`);
    expect(declaration).toContain("required for update/run/enable/pause/archive/restore/delete");
    expect(declaration).toContain("Required for create only");
    expect(declaration).toContain("Required for update only");
    expect(declaration).toContain("required for cancel together with automationId");
    expect(declaration).toContain("List/create target");
    expect(declaration).toContain("Scoped list never enumerates unrelated workspaces");
  });

  it.each([
    { action: "list" },
    ...["current", "saved", "all"].map((scope) => ({ action: "list", scope })),
    { action: "inspect", automationId: "id", beforeRunId: "cursor" },
    { action: "reconcile", automationId: "id", expectedRevision: 4, runId: "blocker", confirmStopped: true },
    { action: "list", projectId: "project", workspaceId: "workspace" },
    { action: "list", projectId: "project", workspaceId: "workspace", afterId: "cursor" },
    { action: "inspect", automationId: "id" },
    { action: "create", draft },
    { action: "create", draft, projectId: "project", workspaceId: "workspace" },
    { action: "update", automationId: "id", expectedRevision: 1, patch: { prompt: "Edited" } },
    ...["run", "enable", "pause", "archive", "restore", "delete"].map((action) => ({ action, automationId: "id", expectedRevision: 1 })),
    { action: "cancel", automationId: "id", runId: "run" },
    { action: "archive", automationId: "id", expectedRevision: 1, archiveSessions: true, archiveSessionAfter: "full-session-id" },
    { action: "archive", automationId: "id", expectedRevision: 1, archiveSessions: false },
  ])("validates and forwards $action with exact fields to the hosted machine", async (input) => {
    const f = fixture();
    await f.invoke(input);
    expect(f.forScope).toHaveBeenCalledWith({ kind: "machine" });
    expect(f.request).toHaveBeenCalledWith("manage", { ...input, currentWorkspacePath: "/repo" }, { signal: f.signal });
    await f.invoke(input);
    expect(f.emit).toHaveBeenCalledTimes(2); // Never retain a host facade across invocations.
  });

  it.each<[Record<string, JsonValue>, string]>([
    ...["restore", "delete", "inspect", "run", "pause", "enable", "create", "list", "update", "cancel"].map((action): [Record<string, JsonValue>, string] => [{ action, automationId: "id", expectedRevision: 1, archiveSessions: true }, "Unexpected"]),
    [{ action: "archive", automationId: "id", expectedRevision: 1, archiveSessionAfter: "id" }, "archiveSessionAfter requires"],
    [{ action: "inspect" }, "inspect requires automationId"],
    [{ action: "inspect", automationId: "id", beforeRunId: " " }, "exact beforeRunId"],
    [{ action: "list", scope: "guess" }, "scope"],
    [{ action: "list", afterId: "cursor" }, "BOTH exact"],
    [{ action: "list", scope: "saved", projectId: "p", workspaceId: "w" }, "not both"],
    [{ action: "enable", automationId: "id", expectedRevision: 1, confirmStopped: true }, "Unexpected"],
    [{ action: "reconcile", automationId: "id", expectedRevision: 1, runId: "r" }, "confirmStopped"],
    ...[false, "true", 1].map((confirmStopped): [Record<string, JsonValue>, string] => [{ action: "reconcile", automationId: "id", runId: "r", expectedRevision: 1, confirmStopped }, "confirmStopped"]),
    [{ action: "create" }, "create requires draft"],
    [{ action: "update", automationId: "id" }, "update requires expectedRevision"],
    [{ action: "update", automationId: "id", expectedRevision: 1 }, "update requires patch"],
    ...["run", "enable", "pause", "archive", "restore", "delete"].map((action): [Record<string, JsonValue>, string] => [{ action, automationId: "id" }, `${action} requires expectedRevision`]),
    [{ action: "cancel", automationId: "id" }, "cancel requires runId"],
    [{ action: "create", draft, projectId: "project" }, "BOTH exact projectId/workspaceId"],
    [{ action: "inspect", automationId: " " }, "exact automationId"],
    [{ action: "list", automationId: "id" }, "Unexpected automation list field"],
    [{ action: "list", projectId: "project" }, "BOTH exact projectId/workspaceId"],
    [{ action: "list", workspaceId: "workspace" }, "BOTH exact projectId/workspaceId"],
    [{ action: "list", projectId: " ", workspaceId: "workspace" }, "exact projectId"],
    [{ action: "list", projectId: "project", workspaceId: "" }, "exact workspaceId"],
  ])("rejects action-specific input %j before backend discovery", async (input, message) => {
    const f = fixture();
    await expect(f.invoke(input)).rejects.toThrow(message);
    expect(f.emit).not.toHaveBeenCalled();
  });

  it.each([
    { action: "list", workspacePath: "/repo" },
    { action: "create", draft: { ...draft, enabled: true } },
    { action: "update", automationId: "id", expectedRevision: 0, patch: { name: "Edit" } },
    { action: "update", automationId: "id", expectedRevision: 1, patch: {} },
  ])("keeps nested schema validation for %j", async (input) => {
    const f = fixture();
    await expect(f.invoke(input)).rejects.toThrow("Validation failed");
    expect(f.emit).not.toHaveBeenCalled();
  });

  it("checks revisions and objects even when a caller bypasses schema validation", async () => {
    const f = fixture();
    await expect(f.invoke({ action: "archive", automationId: "id", expectedRevision: 1, archiveSessions: "yes" }, false)).rejects.toThrow("archiveSessions must be boolean");
    await expect(f.invoke({ action: "archive", automationId: "id", expectedRevision: 1, archiveSessions: true, archiveSessionAfter: 3 }, false)).rejects.toThrow("archiveSessionAfter requires");
    for (const expectedRevision of [0, 1.5, Number.MAX_SAFE_INTEGER + 1, "1"]) {
      await expect(f.invoke({ action: "run", automationId: "id", expectedRevision }, false)).rejects.toThrow("positive safe integer");
    }
    for (const draft of [null, [], {}, "draft"]) await expect(f.invoke({ action: "create", draft }, false)).rejects.toThrow("nonempty draft");
    await expect(f.invoke({ action: "list", workspacePath: "/repo" }, false)).rejects.toThrow("Unexpected automation list field");
    expect(f.emit).not.toHaveBeenCalled();
  });
});
