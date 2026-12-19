import { randomUUID } from "node:crypto";
import type { AutomationScope } from "./contracts.js";
import type { PluginSessionLifecycleV1, PluginSessionStateV1, PiWebHostPiSessionConnection, PiWebHostPiSessionsV1, PiWebHostPiSessionEventsV1, PiWebHostWorkspacesV1 } from "@jmfederico/pi-web/server-plugin-api";
import { AUTOMATION_REQUEST, AUTOMATION_REPLY, isRecord, type AutomationPreparation } from "../companion-protocol.js";
import { parseUsage, parseModel, type AutomationModel, type AutomationUsageSnapshot } from "../browser/contracts.js";

export interface CreatedAutomationSession {
  sessionId: string;
  requestId: string;
  connection?: PiWebHostPiSessionConnection;
  actualModel?: AutomationModel;
  actualThinkingLevel?: string;
  cancelled?: boolean;
  running?: boolean;
  completion?: Promise<AutomationUsageSnapshot>;
  usage?: AutomationUsageSnapshot;
}
export class AutomationExecutionUnknownError extends Error {}
/** A companion-confirmed terminal failure, unlike a lost delivery/connection. */
export class AutomationPromptError extends Error {}

export class AutomationSessionRunner {
  constructor(
    private readonly sessions: PiWebHostPiSessionsV1,
    private readonly events: PiWebHostPiSessionEventsV1,
    private readonly workspaces: PiWebHostWorkspacesV1,
    private readonly lifetime: AbortSignal,
    private readonly origin?: { lifecycle: PluginSessionLifecycleV1; state: PluginSessionStateV1 },
  ) {}

  async authorizeWatch(scope: AutomationScope): Promise<void> {
    this.lifetime.throwIfAborted();
    const authority = await this.workspaces.resolve({ projectId: scope.projectId, workspaceId: scope.workspaceId });
    this.lifetime.throwIfAborted();
    if (authority.workspace.path !== scope.workspacePath) throw new Error("Watch workspace moved");
  }

  async proveOrigin(scope: AutomationScope, sessionId: string, token: string): Promise<void> {
    const connection = await this.events.connect({ projectId: scope.projectId, workspaceId: scope.workspaceId, sessionId });
    try {
      const reply = await this.exchange({ sessionId, requestId: randomUUID(), connection }, "prove", {}, 5000);
      if (reply["token"] !== token) throw new Error("Origin session proof failed");
    } finally { connection.close(); }
  }

  async notifyOrigin(scope: AutomationScope, sessionId: string, prompt: string, canSend: () => boolean): Promise<void> {
    if (!this.origin) throw new Error("Missing session capabilities");
    const target = { projectId: scope.projectId, workspaceId: scope.workspaceId, sessionId };
    const signal = AbortSignal.any([this.lifetime, AbortSignal.timeout(15_000)]);
    const { state, lifecycle } = this.origin;
    const prepare = async () => {
      await this.authorizeWatch(scope);
      if ((await lifecycle.get(target, { signal })).archived) throw new Error("Origin archived");
      // A state read hosts an evicted session without starting a turn.
      await state.read(target, "automations", { signal });
      return this.events.connect(target);
    };
    signal.throwIfAborted();
    const connection = await new Promise<PiWebHostPiSessionConnection>((resolve, reject) => {
      const abort = () => { reject(new Error("Origin connection timed out")); };
      signal.addEventListener("abort", abort, { once: true });
      void prepare().then((connected) => {
        signal.removeEventListener("abort", abort);
        if (signal.aborted) connected.close();
        else resolve(connected);
      }, (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error instanceof Error ? error : new Error("Origin unavailable"));
      });
    });
    try {
      // Hosting a saved session can take time. Recheck immediately before emitting.
      if ((await lifecycle.get(target, { signal })).archived) throw new Error("Origin archived");
      signal.throwIfAborted();
      if (!canSend()) throw new AutomationPromptError("Delivery cancelled");
      const reply = await this.exchange({ sessionId, requestId: randomUUID(), connection }, "notice", { prompt }, 5000);
      if (reply["status"] !== "completed") throw new AutomationPromptError(errorText(reply));
    } finally { connection.close(); }
  }

  models(): AutomationModel[] { return []; } // No pre-session catalog capability exists.

  async create(input: AutomationPreparation & { projectId: string; workspaceId: string }, onCreated: (session: CreatedAutomationSession) => void): Promise<CreatedAutomationSession> {
    this.lifetime.throwIfAborted();
    const selection = { projectId: input.projectId, workspaceId: input.workspaceId };
    await this.workspaces.resolve(selection);
    this.lifetime.throwIfAborted();
    const { sessionId } = await this.sessions.create(selection);
    const session: CreatedAutomationSession = { sessionId, requestId: randomUUID() };
    onCreated(session); // Persist identity even if connection/handshake subsequently fails.
    this.lifetime.throwIfAborted();
    session.connection = await this.events.connect({ ...selection, sessionId });
    const reply = await this.exchange(session, "prepare", { model: input.model, thinking: input.thinking }, 5_000);
    if (reply["status"] !== "ready") throw new AutomationPromptError(errorText(reply));
    session.actualModel = parseModel(reply["model"]);
    if (typeof reply["thinkingLevel"] !== "string") throw new Error("Invalid companion thinking level");
    session.actualThinkingLevel = reply["thinkingLevel"];
    return session;
  }

  async run(session: CreatedAutomationSession, prompt: string, capturedAt: () => string): Promise<AutomationUsageSnapshot> {
    if (session.cancelled === true) throw new AutomationPromptError("Automation cancelled before prompt");
    session.running = true;
    session.completion = this.exchange(session, "run", { prompt }).then((reply) => {
      if (reply["usage"] !== undefined) session.usage = { ...parseUsage(reply["usage"]), capturedAt: capturedAt() };
      if (reply["status"] !== "completed") throw new AutomationPromptError(errorText(reply));
      if (!session.usage) throw new AutomationExecutionUnknownError("Companion completion omitted usage");
      return session.usage;
    }).finally(() => { session.running = false; });
    return session.completion;
  }

  snapshot(session: CreatedAutomationSession, capturedAt: string): Promise<AutomationUsageSnapshot | undefined> {
    return Promise.resolve(session.usage ? { ...session.usage, capturedAt } : undefined);
  }

  async abort(session: CreatedAutomationSession): Promise<void> {
    session.cancelled = true;
    if (session.running !== true) return; // No prompt was sent, or our task already settled. Never abort later user work.
    if (!session.connection || session.connection.signal.aborted || this.lifetime.aborted) throw new AutomationExecutionUnknownError("Cancellation connection lost");
    session.connection.emit(AUTOMATION_REQUEST, { requestId: session.requestId, operation: "cancel" });
    try { await session.completion; }
    catch (error) { if (!(error instanceof AutomationPromptError)) throw error; }
  }

  release(session: CreatedAutomationSession): Promise<void> {
    session.connection?.close(); // Closing detaches only; it does not stop a user-owned conversation.
    return Promise.resolve();
  }

  private async exchange(session: CreatedAutomationSession, operation: "prepare" | "run" | "prove" | "notice", input: object, timeoutMs?: number): Promise<Record<string, unknown>> {
    const connection = session.connection;
    if (!connection) throw new Error("Automation companion connection missing");
    const signal = AbortSignal.any([this.lifetime, connection.signal]);
    let unsubscribe: (() => void) | undefined;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<Record<string, unknown>>((resolve, reject) => {
        const fail = (message: string) => { reject(operation === "run" || operation === "notice" ? new AutomationExecutionUnknownError(message) : new Error(message)); };
        onAbort = () => { fail("Automation connection interrupted; inspect the conversation. Work may continue."); };
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener("abort", onAbort, { once: true });
        if (timeoutMs !== undefined) timer = setTimeout(() => { fail("No Automations companion handshake within 5 seconds. Enable/trust this package's Pi extension and inspect Sessions."); }, timeoutMs);
        unsubscribe = connection.on(AUTOMATION_REPLY, (data) => {
          if (!isRecord(data) || data["requestId"] !== session.requestId || data["operation"] !== operation) return;
          if (data["status"] === "unknown") { reject(new AutomationExecutionUnknownError(errorText(data))); return; }
          if (["ready", "completed", "cancelled", "failed"].includes(String(data["status"]))) resolve(data);
        });
        try { connection.emit(AUTOMATION_REQUEST, { requestId: session.requestId, operation, ...input }); }
        catch (error) { fail(`Automation delivery uncertain: ${String(error)}`); }
      });
    } finally {
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener("abort", onAbort);
      unsubscribe?.();
    }
  }
}
function errorText(reply: Record<string, unknown>): string {
  return typeof reply["error"] === "string" ? reply["error"].slice(0, 2000) : `Automation ${String(reply["status"])}`;
}
