import type { JsonValue, ServerPluginPeerRequestContext } from "@jmfederico/pi-web/server-plugin-api";
import {
  AUTOMATIONS_CONTRACT_VERSION,
  AUTOMATIONS_OPERATIONS,
  type AutomationDraft,
  type AutomationPatch,
  type AutomationRun,
  type AutomationRunSummary,
  type AutomationHistory,
} from "../browser/contracts.js";
import { AutomationService, AutomationServiceError } from "./automation-service.js";
import { parseWatch } from "../browser/watch.js";
import type { AutomationScope } from "./contracts.js";

export class AutomationBackend {
  constructor(private readonly service: () => AutomationService | undefined) {}

  request(context: ServerPluginPeerRequestContext): Promise<JsonValue> {
    const service = this.service();
    if (service === undefined) throw new Error("Automations service is not ready");
    try {
      const value = toJsonValue(dispatch(service, context));
      return Promise.resolve({ contractVersion: AUTOMATIONS_CONTRACT_VERSION, ok: true, value });
    } catch (error) {
      if (!(error instanceof AutomationInputError || error instanceof AutomationServiceError)) throw error;
      return Promise.resolve({
        contractVersion: AUTOMATIONS_CONTRACT_VERSION,
        ok: false,
        error: { code: error instanceof AutomationInputError ? error.code : serviceErrorCode(error), message: error.message },
      });
    }
  }
}

function dispatch(service: AutomationService, context: ServerPluginPeerRequestContext): unknown {
  const scope = scopeFromContext(context);
  switch (context.operation) {
    case AUTOMATIONS_OPERATIONS.snapshot: {
      const input = recordWithKeys(context.input, ["contractVersion", "limit", "compact", "afterId"]);
      requireVersion(input);
      const limit = input["limit"] === undefined ? 200 : integer(input["limit"], "limit", 1, 200);
      const compact = input["compact"] !== undefined && booleanValue(input["compact"], "compact");
      const afterId = input["afterId"] === undefined ? undefined : identity(input["afterId"], "afterId");
      if (!compact && afterId !== undefined) throw new AutomationInputError("invalid-input", "afterId requires compact snapshots");
      const models = service.models();
      const base = {
        ...models, models: afterId === undefined ? models.models : [],
        costStatistics: afterId === undefined ? service.costStatistics(scope) : [],
        generatedAt: new Date().toISOString(),
      };
      // Leave room inside the host's 8 MiB envelope. Old v1 panels require full run inputs;
      // only an explicit compact request opts into summaries and paginated definitions.
      let remaining = 7 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(base));
      const page = compact ? service.list(scope, { limit: 101, ...(afterId !== undefined ? { afterId } : {}) }) : service.list(scope);
      const definitions = [];
      for (const definition of page) {
        const bytes = Buffer.byteLength(JSON.stringify(definition)) + 1;
        if (compact && definitions.length && (definitions.length >= 100 || remaining - bytes < 2 * 1024 * 1024)) break;
        if (bytes > remaining) throw new AutomationInputError("response-too-large", "Definitions exceed snapshot budget; refresh the Automations panel or inspect by exact ID");
        remaining -= bytes;
        definitions.push(definition);
      }
      const last = definitions.at(-1);
      const recent = afterId === undefined ? service.listRuns(scope, { limit: limit + 1 }) : [];
      const runs = [];
      for (const run of recent.slice(0, limit)) {
        const row = compact ? summarizeRun(run) : run;
        remaining -= Buffer.byteLength(JSON.stringify(row)) + 1;
        if (remaining < 0) break;
        runs.push(row);
      }
      return { ...base, definitions, runs, historyTruncated: recent.length > runs.length,
        ...(last && definitions.length < page.length ? { nextAfterId: last.id } : {}) };
    }
    case AUTOMATIONS_OPERATIONS.history: {
      const input = recordWithKeys(context.input, ["contractVersion", "automationId", "beforeRunId"]);
      requireVersion(input);
      const automationId = identity(input["automationId"], "automationId");
      const cursor = input["beforeRunId"] === undefined ? undefined : identity(input["beforeRunId"], "beforeRunId");
      return historyPage(service, scope, automationId, 50, cursor);
    }
    default:
      throw new AutomationInputError("unknown-operation", `Unknown Automations operation: ${context.operation}`);
  }
}

function identity(value: unknown, field: string) {
  const id = stringValue(value, field);
  if (!id.trim() || id.length > 512) throw new AutomationInputError("invalid-input", `Invalid ${field}`);
  return id;
}

function excerpt(text: string): string {
  return text.length <= 1024 ? text : `${text.slice(0, 1024)}… [truncated]`;
}

function summarizeRun(run: AutomationRun): AutomationRunSummary {
  const summary: AutomationRunSummary & Partial<Pick<AutomationRun, "prompt" | "trigger">> = { ...run };
  delete summary.prompt;
  delete summary.trigger;
  if (summary.error !== undefined) summary.error = excerpt(summary.error);
  if (summary.attempt?.error !== undefined) summary.attempt = { ...summary.attempt, error: excerpt(summary.attempt.error) };
  return summary;
}

export function historyPage(service: AutomationService, scope: AutomationScope, automationId: string, limit: number, beforeRunId?: string): AutomationHistory {
  const page = service.listRuns(scope, { automationId, limit: limit + 1, ...(beforeRunId === undefined ? {} : { beforeRunId }) });
  const runs = page.slice(0, limit).map(summarizeRun);
  const last = runs.at(-1);
  return { runs, ...(page.length > limit && last ? { nextBeforeRunId: last.id } : {}) };
}

function scopeFromContext(context: ServerPluginPeerRequestContext): AutomationScope {
  return {
    projectId: context.project.id,
    workspaceId: context.workspace.id,
    workspacePath: context.workspace.path,
  };
}

export function parseDraft(value: unknown): AutomationDraft {
  const record = recordWithKeys(value, ["name", "description", "prompt", "trigger", "model", "thinking", "timeoutMs"]);
  return {
    name: stringValue(record["name"], "name"),
    ...(record["description"] === undefined ? {} : { description: stringValue(record["description"], "description") }),
    prompt: stringValue(record["prompt"], "prompt"),
    trigger: parseTrigger(record["trigger"]),
    model: parseModel(record["model"]),
    thinking: parseThinking(record["thinking"]),
    ...(record["timeoutMs"] === undefined ? {} : { timeoutMs: integer(record["timeoutMs"], "timeoutMs", 1) }),
  };
}

export function parsePatch(value: unknown): AutomationPatch {
  const record = recordWithKeys(value, ["name", "description", "prompt", "trigger", "model", "thinking", "timeoutMs", "enabled"]);
  return {
    ...(record["name"] === undefined ? {} : { name: stringValue(record["name"], "name") }),
    ...(record["description"] === undefined ? {} : { description: stringValue(record["description"], "description") }),
    ...(record["prompt"] === undefined ? {} : { prompt: stringValue(record["prompt"], "prompt") }),
    ...(record["trigger"] === undefined ? {} : { trigger: parseTrigger(record["trigger"]) }),
    ...(record["model"] === undefined ? {} : { model: parseModel(record["model"]) }),
    ...(record["thinking"] === undefined ? {} : { thinking: parseThinking(record["thinking"]) }),
    ...(record["timeoutMs"] === undefined ? {} : { timeoutMs: integer(record["timeoutMs"], "timeoutMs", 1) }),
    ...(record["enabled"] === undefined ? {} : { enabled: booleanValue(record["enabled"], "enabled") }),
  };
}

function parseTrigger(value: unknown): AutomationDraft["trigger"] {
  const record = requireRecord(value, "trigger");
  const type = stringValue(record["type"], "trigger.type");
  if (type === "watch") return parseWatch(record);
  if (type === "manual") { requireKeys(record, ["type"]); return { type }; }
  if (type === "once") { requireKeys(record, ["type", "at"]); return { type, at: stringValue(record["at"], "trigger.at") }; }
  if (type === "interval") { requireKeys(record, ["type", "intervalMs"]); return { type, intervalMs: integer(record["intervalMs"], "trigger.intervalMs", 1) }; }
  if (type === "cron") {
    requireKeys(record, ["type", "expression", "timeZone"]);
    return { type, expression: stringValue(record["expression"], "trigger.expression"), timeZone: stringValue(record["timeZone"], "trigger.timeZone") };
  }
  throw new AutomationInputError("invalid-input", "trigger.type must be manual, once, interval, cron, or watch");
}

function parseModel(value: unknown): AutomationDraft["model"] {
  const record = requireRecord(value, "model");
  const mode = stringValue(record["mode"], "model.mode");
  if (mode === "default") { requireKeys(record, ["mode"]); return { mode }; }
  if (mode === "fixed") {
    requireKeys(record, ["mode", "provider", "id", "name"]);
    return {
      mode,
      provider: stringValue(record["provider"], "model.provider"),
      id: stringValue(record["id"], "model.id"),
      ...(record["name"] === undefined ? {} : { name: stringValue(record["name"], "model.name") }),
    };
  }
  throw new AutomationInputError("invalid-input", "model.mode must be default or fixed");
}

function parseThinking(value: unknown): AutomationDraft["thinking"] {
  const record = requireRecord(value, "thinking");
  const mode = stringValue(record["mode"], "thinking.mode");
  if (mode === "default") { requireKeys(record, ["mode"]); return { mode }; }
  if (mode === "fixed") { requireKeys(record, ["mode", "level"]); return { mode, level: stringValue(record["level"], "thinking.level") }; }
  throw new AutomationInputError("invalid-input", "thinking.mode must be default or fixed");
}

function requireVersion(record: Record<string, unknown>): void {
  if (record["contractVersion"] !== AUTOMATIONS_CONTRACT_VERSION) throw new AutomationInputError("incompatible-contract", "Unsupported Automations contract version");
}
function recordWithKeys(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const record = requireRecord(value, "input");
  requireKeys(record, keys);
  return record;
}
function requireRecord(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new AutomationInputError("invalid-input", `${field} must be an object`);
  return Object.fromEntries(Object.entries(value));
}
function requireKeys(record: Record<string, unknown>, allowed: readonly string[]): void {
  const unexpected = Object.keys(record).find((key) => !allowed.includes(key));
  if (unexpected !== undefined) throw new AutomationInputError("invalid-input", `Unexpected input field: ${unexpected}`);
}
function stringValue(value: unknown, field: string): string {
  if (typeof value !== "string") throw new AutomationInputError("invalid-input", `${field} must be a string`);
  return value;
}
function integer(value: unknown, field: string, minimum: number, maximum = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum) throw new AutomationInputError("invalid-input", `${field} must be an integer between ${String(minimum)} and ${String(maximum)}`);
  return value;
}
function booleanValue(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new AutomationInputError("invalid-input", `${field} must be a boolean`);
  return value;
}
function serviceErrorCode(error: AutomationServiceError): string {
  if (error.statusCode === 404) return "not-found";
  if (error.statusCode === 409) return "conflict";
  return error.statusCode === 500 ? "internal-error" : "invalid-input";
}

export function toJsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Automations result contains a non-finite number");
    return value;
  }
  if (Array.isArray(value)) return value.map(toJsonValue);
  if (typeof value === "object") {
    const result: Record<string, JsonValue> = {};
    for (const [key, child] of Object.entries(value)) {
      if (child !== undefined) result[key] = toJsonValue(child);
    }
    return result;
  }
  throw new Error("Automations result is not JSON-compatible");
}

export class AutomationInputError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
