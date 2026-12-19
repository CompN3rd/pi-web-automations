import { join } from "node:path";
import { PI_WEB_HOST_SESSION_STATE_CAPABILITY, PI_WEB_HOST_SESSION_LIFECYCLE_CAPABILITY, PI_WEB_HOST_CATALOG_CAPABILITY, PI_WEB_HOST_PI_SESSIONS_CAPABILITY, PI_WEB_HOST_PI_SESSION_EVENTS_CAPABILITY, PI_WEB_HOST_WORKSPACES_CAPABILITY } from "@jmfederico/pi-web/server-plugin-api";
import type { PiWebServerPluginV5, ServerPluginActivationV5, ServerPluginActivationContextV5 } from "@jmfederico/pi-web/server-plugin-api";
import { chatRecord } from "./browser/chat-protocol.js";
import { AutomationChat } from "./server/automation-chat.js";
import { AutomationBackend, toJsonValue } from "./server/automation-backend.js";
import { AutomationService, type AutomationServiceLogger } from "./server/automation-service.js";
import { AutomationSessionRunner } from "./server/automation-session-runner.js";
import { AutomationStore } from "./server/automation-store.js";

const plugin: PiWebServerPluginV5 = {
  apiVersion: 5,
  name: "Automations",
  requires: [PI_WEB_HOST_PI_SESSIONS_CAPABILITY, PI_WEB_HOST_PI_SESSION_EVENTS_CAPABILITY, PI_WEB_HOST_WORKSPACES_CAPABILITY, PI_WEB_HOST_CATALOG_CAPABILITY, PI_WEB_HOST_SESSION_LIFECYCLE_CAPABILITY, PI_WEB_HOST_SESSION_STATE_CAPABILITY],
  activate: createAutomationActivation,
};
export default plugin;

export function createAutomationActivation(context: ServerPluginActivationContextV5): ServerPluginActivationV5 {
  let store: AutomationStore | undefined;
  let service: AutomationService | undefined;
  let chat: AutomationChat | undefined;
  let phase = "inactive";
  let failure: string | undefined;
  const backend = new AutomationBackend(() => phase === "ready" && !context.lifetimeSignal.aborted ? service : undefined);
  const quiesce = () => {
    phase = "stopping";
    // Host transport owns management connection cleanup.
    // Synchronously stop ingress, scheduling and deadlines before host disposal disconnects dependencies.
    void service?.stop().catch((error: unknown) => { context.logger.error(`Automations shutdown failed: ${String(error)}`); });
  };
  context.lifetimeSignal.addEventListener("abort", quiesce, { once: true });
  return {
    peer: {
      request(request) {
        request.signal.throwIfAborted(); context.lifetimeSignal.throwIfAborted();
        if (request.operation === "manage") {
          if (!chat || phase !== "ready") throw new Error("Automation management is not ready");
          const management = chat;
          return (async () => {
            const input = chatRecord(request.input);
            const hint = input["currentWorkspacePath"];
            delete input["currentWorkspacePath"];
            const proof = input["originProof"];
            delete input["originProof"];
            // A cwd is only a discovery hint, never authority. Aliases are ambiguous.
            const current = request.scope.kind === "workspace"
              ? { projectId: request.scope.project.id, workspaceId: request.scope.workspace.id }
              : undefined;
            return toJsonValue(await management.query(current, input, request.signal, hint, proof));
          })();
        }
        if (request.scope.kind !== "workspace") throw new Error("This operation requires workspace scope");
        return backend.request({ ...request, project: request.scope.project, workspace: request.scope.workspace });
      },
    },
    start({ capabilities }) {
      try {
        context.lifetimeSignal.throwIfAborted();
        const sessions = capabilities.resolve(PI_WEB_HOST_PI_SESSIONS_CAPABILITY);
        const events = capabilities.resolve(PI_WEB_HOST_PI_SESSION_EVENTS_CAPABILITY);
        const workspaces = capabilities.resolve(PI_WEB_HOST_WORKSPACES_CAPABILITY);
        const catalog = capabilities.resolve(PI_WEB_HOST_CATALOG_CAPABILITY);
        const lifecycle = capabilities.resolve(PI_WEB_HOST_SESSION_LIFECYCLE_CAPABILITY);
        const state = capabilities.resolve(PI_WEB_HOST_SESSION_STATE_CAPABILITY);
        store = new AutomationStore(join(context.dataDirectory, "automations.sqlite"));
        service = new AutomationService(store, new AutomationSessionRunner(sessions, events, workspaces, context.lifetimeSignal, { lifecycle, state }), pluginLogger(context));
        service.start();
        chat = new AutomationChat(service, workspaces, catalog, context.lifetimeSignal, lifecycle);
        phase = "ready";
      } catch (error) {
        phase = "failed";
        failure = error instanceof Error ? error.message : String(error);
        throw error;
      }
    },
    async dispose() {
      if (phase === "stopped") return;
      context.lifetimeSignal.removeEventListener("abort", quiesce);
      // Host transport owns management connection cleanup.
      try { await service?.stop(); }
      finally {
        if (service) service.dispose(); else store?.close();
        phase = "stopped";
      }
    },
    health() {
      if (phase === "ready") return { status: "healthy" };
      if (phase === "failed") return { status: "unhealthy", message: failure ?? "Automations failed" };
      return { status: "degraded", message: `Automations service is ${phase}` };
    },
  };
}
function pluginLogger(context: ServerPluginActivationContextV5): AutomationServiceLogger {
  return {
    info: (details, message) => { context.logger.info(message, jsonDetails(details)); },
    warn: (details, message) => { context.logger.warn(message, jsonDetails(details)); },
    error: (details, message) => { context.logger.error(message, jsonDetails(details)); },
  };
}
function jsonDetails(details: Record<string, unknown>): Record<string, string | number | boolean | null> {
  return Object.fromEntries(Object.entries(details).map(([key, value]) => [key, jsonScalar(value)]));
}
function jsonScalar(value: unknown): string | number | boolean | null {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Error) return value.message;
  try { return JSON.stringify(value); } catch { return Object.prototype.toString.call(value); }
}
