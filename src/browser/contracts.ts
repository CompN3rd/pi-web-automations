import { parseWatch, type WatchTrigger, type WatchState } from "./watch.js";

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export const AUTOMATIONS_CONTRACT_VERSION = 1;
export const AUTOMATIONS_OPERATIONS = Object.freeze({
  snapshot: "snapshot",
  history: "history",
} as const);

export type AutomationTrigger =
  | WatchTrigger
  | { type: "manual" }
  | { type: "once"; at: string }
  | { type: "interval"; intervalMs: number }
  | { type: "cron"; expression: string; timeZone: string };
export type AutomationModelPolicy =
  | { mode: "default" }
  | { mode: "fixed"; provider: string; id: string; name?: string };
export type AutomationThinkingPolicy =
  | { mode: "default" }
  | { mode: "fixed"; level: string };
export type AutomationRunSource = "manual" | "scheduled";
export type AutomationRunStatus = "queued" | "starting" | "running" | "cancelling" | "completed" | "failed" | "cancelled" | "timed_out" | "skipped" | "unknown";
export type AutomationAttemptStatus = "starting" | "running" | "aborting" | "completed" | "failed" | "cancelled" | "timed_out" | "unknown";
export type AutomationUsageQuality = "estimated" | "partial" | "provider_reported" | "unknown";

export interface AutomationModel {
  provider: string;
  id: string;
  name: string;
  thinkingLevels: readonly string[];
}
export interface AutomationUsageSnapshot {
  scope: "root_session" | "assistant_messages";
  quality: AutomationUsageQuality;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  estimatedCostMicros?: number;
  capturedAt: string;
}
export interface AutomationEvent {
  at: string;
  reason: string;
  source: string;
  runId?: string;
  revision: number;
}
export interface AutomationDiagnostics {
  history: AutomationEvent[];
  blocker?: { runId: string; sessionId?: string; ambiguousSession?: boolean; reason?: string; at: string };
  activeRunId?: string;
}
export interface AutomationDefinition {
  diagnostics?: AutomationDiagnostics;
  id: string;
  projectId: string;
  workspaceId: string;
  workspacePath: string;
  name: string;
  description?: string;
  prompt: string;
  enabled: boolean;
  archivedAt?: string;
  revision: number;
  testedRevision?: number;
  watchState?: WatchState;
  trigger: AutomationTrigger;
  model: AutomationModelPolicy;
  thinking: AutomationThinkingPolicy;
  timeoutMs: number;
  abortGraceMs: number;
  nextRunAt?: string;
  createdAt: string;
  updatedAt: string;
}
export interface AutomationAttempt {
  id: string;
  runId: string;
  attemptNumber: number;
  status: AutomationAttemptStatus;
  sessionId?: string;
  startedAt?: string;
  completedAt?: string;
  error?: string;
  forceStopped: boolean;
  usage?: AutomationUsageSnapshot;
}
export interface AutomationRun {
  id: string;
  automationId: string;
  automationRevision: number;
  automationName: string;
  projectId: string;
  workspaceId: string;
  workspacePath: string;
  source: AutomationRunSource;
  scheduledFor: string;
  status: AutomationRunStatus;
  prompt: string;
  trigger: AutomationTrigger;
  configuredModel: AutomationModelPolicy;
  configuredThinking: AutomationThinkingPolicy;
  actualModel?: AutomationModel;
  actualThinkingLevel?: string;
  timeoutMs: number;
  queuedAt: string;
  startedAt?: string;
  completedAt?: string;
  deadlineAt?: string;
  cancelRequestedAt?: string;
  cancellationKind?: "user" | "timeout";
  sessionId?: string;
  reason?: string;
  error?: string;
  usage?: AutomationUsageSnapshot;
  attempt?: AutomationAttempt;
}
export interface AutomationDraft {
  name: string;
  description?: string;
  prompt: string;
  trigger: AutomationTrigger;
  model: AutomationModelPolicy;
  thinking: AutomationThinkingPolicy;
  timeoutMs?: number;
}
export interface AutomationPatch {
  name?: string;
  description?: string;
  prompt?: string;
  trigger?: AutomationTrigger;
  model?: AutomationModelPolicy;
  thinking?: AutomationThinkingPolicy;
  timeoutMs?: number;
  enabled?: boolean;
}
// Historical input snapshots stay in the store, not in every panel refresh.
export type AutomationRunSummary = Omit<AutomationRun, "prompt" | "trigger">;
export interface AutomationHistory { runs: AutomationRunSummary[]; nextBeforeRunId?: string }
export interface AutomationSnapshot {
  definitions: AutomationDefinition[];
  runs: AutomationRunSummary[];
  historyTruncated?: boolean;
  nextAfterId?: string;
  costStatistics?: { automationId: string; count: number; priced: number; totalMicros: number }[];
  models: AutomationModel[];
  thinkingLevels: string[];
  defaultTimeoutMs: number;
  minTimeoutMs: number;
  maxTimeoutMs: number;
  generatedAt: string;
}

export interface AutomationError { code: string; message: string }
export type AutomationEnvelope<T extends JsonValue = JsonValue> =
  | { contractVersion: 1; ok: true; value: T }
  | { contractVersion: 1; ok: false; error: AutomationError };

export function parseAutomationEnvelope(value: unknown): AutomationEnvelope {
  if (!isRecord(value) || value["contractVersion"] !== AUTOMATIONS_CONTRACT_VERSION || typeof value["ok"] !== "boolean") {
    throw new Error("Invalid Automations backend response");
  }
  if (value["ok"]) {
    if (!("value" in value) || !isJsonValue(value["value"])) throw new Error("Invalid Automations success response");
    return { contractVersion: 1, ok: true, value: value["value"] };
  }
  const error = value["error"];
  if (!isRecord(error) || typeof error["code"] !== "string" || typeof error["message"] !== "string") {
    throw new Error("Invalid Automations error response");
  }
  return { contractVersion: 1, ok: false, error: { code: error["code"], message: error["message"] } };
}

export function parseAutomationSnapshot(value: unknown): AutomationSnapshot {
  const record = expectRecord(value, "snapshot");
  return {
    definitions: expectArray(record["definitions"], "definitions").map(parseDefinition),
    runs: expectArray(record["runs"], "runs").map(parseRunSummary),
    ...(record["nextAfterId"] === undefined ? {} : { nextAfterId: expectString(record["nextAfterId"], "nextAfterId") }),
    ...(record["historyTruncated"] === undefined ? {} : { historyTruncated: expectBoolean(record["historyTruncated"], "historyTruncated") }),
    ...(record["costStatistics"] === undefined ? {} : { costStatistics: expectArray(record["costStatistics"], "costStatistics").map((value) => {
      const stats = expectRecord(value, "cost statistics");
      return { automationId: expectString(stats["automationId"], "automationId"), count: expectNumber(stats["count"], "count"), priced: expectNumber(stats["priced"], "priced"), totalMicros: expectNumber(stats["totalMicros"], "totalMicros") };
    }) }),
    models: expectArray(record["models"], "models").map(parseModel),
    thinkingLevels: expectArray(record["thinkingLevels"], "thinkingLevels").map((level) => expectString(level, "thinking level")),
    defaultTimeoutMs: expectNumber(record["defaultTimeoutMs"], "defaultTimeoutMs"),
    minTimeoutMs: expectNumber(record["minTimeoutMs"], "minTimeoutMs"),
    maxTimeoutMs: expectNumber(record["maxTimeoutMs"], "maxTimeoutMs"),
    generatedAt: expectString(record["generatedAt"], "generatedAt"),
  };
}

export function parseAutomationDefinition(value: unknown): AutomationDefinition {
  return parseDefinition(value);
}

export function parseAutomationRun(value: unknown): AutomationRun {
  const record = expectRecord(value, "automation run");
  return { ...parseRunSummary(record), prompt: expectString(record["prompt"], "run.prompt"), trigger: parseTrigger(record["trigger"]) };
}

export function parseAutomationHistory(value: unknown): AutomationHistory {
  const record = expectRecord(value, "automation history");
  const runs = expectArray(record["runs"], "runs").map(parseRunSummary);
  const nextBeforeRunId = optionalString(record["nextBeforeRunId"], "history cursor");
  if (nextBeforeRunId !== undefined && (!nextBeforeRunId || nextBeforeRunId !== runs.at(-1)?.id)) throw invalid("history cursor");
  return { runs, ...(nextBeforeRunId === undefined ? {} : { nextBeforeRunId }) };
}

function parseDiagnostics(value: unknown): AutomationDiagnostics {
  const record = expectRecord(value, "diagnostics");
  const history = expectArray(record["history"], "history").map((item) => {
    const event = expectRecord(item, "event");
    const runId = optionalString(event["runId"], "event.runId");
    return {
      at: expectString(event["at"], "event.at"), reason: expectString(event["reason"], "event.reason"),
      source: expectString(event["source"], "event.source"), revision: expectNumber(event["revision"], "event.revision"),
      ...(runId === undefined ? {} : { runId }),
    };
  });
  const diagnostics: AutomationDiagnostics = { history };
  if (record["activeRunId"] !== undefined) diagnostics.activeRunId = expectString(record["activeRunId"], "activeRunId");
  if (record["blocker"] !== undefined) {
    const blocker = expectRecord(record["blocker"], "blocker");
    const reason = optionalString(blocker["reason"], "blocker.reason");
    const sessionId = optionalString(blocker["sessionId"], "blocker.sessionId");
    diagnostics.blocker = {
      at: expectString(blocker["at"], "blocker.at"), runId: expectString(blocker["runId"], "blocker.runId"),
      ...(blocker["ambiguousSession"] === undefined ? {} : { ambiguousSession: expectBoolean(blocker["ambiguousSession"], "ambiguousSession") }),
      ...(reason === undefined ? {} : { reason }), ...(sessionId === undefined ? {} : { sessionId }),
    };
  }
  return diagnostics;
}

function parseDefinition(value: unknown): AutomationDefinition {
  const record = expectRecord(value, "automation definition");
  const trigger = parseTrigger(record["trigger"]);
  const model = parseModelPolicy(record["model"]);
  const thinking = parseThinkingPolicy(record["thinking"]);
  const description = optionalString(record["description"], "definition.description");
  const testedRevision = optionalNumber(record["testedRevision"], "definition.testedRevision");
  const nextRunAt = optionalString(record["nextRunAt"], "definition.nextRunAt");
  const archivedAt = optionalString(record["archivedAt"], "definition.archivedAt");
  return {
    ...(record["diagnostics"] === undefined ? {} : { diagnostics: parseDiagnostics(record["diagnostics"]) }),
    id: expectString(record["id"], "definition.id"),
    projectId: expectString(record["projectId"], "definition.projectId"),
    workspaceId: expectString(record["workspaceId"], "definition.workspaceId"),
    workspacePath: expectString(record["workspacePath"], "definition.workspacePath"),
    name: expectString(record["name"], "definition.name"),
    ...(description === undefined ? {} : { description }),
    prompt: expectString(record["prompt"], "definition.prompt"),
    enabled: expectBoolean(record["enabled"], "definition.enabled"),
    ...(archivedAt === undefined ? {} : { archivedAt }),
    revision: expectNumber(record["revision"], "definition.revision"),
    ...(testedRevision === undefined ? {} : { testedRevision }),
    ...(record["watchState"] === undefined ? {} : { watchState: parseWatchStatus(record["watchState"]) }),
    trigger,
    model,
    thinking,
    timeoutMs: expectNumber(record["timeoutMs"], "definition.timeoutMs"),
    abortGraceMs: expectNumber(record["abortGraceMs"], "definition.abortGraceMs"),
    ...(nextRunAt === undefined ? {} : { nextRunAt }),
    createdAt: expectString(record["createdAt"], "definition.createdAt"),
    updatedAt: expectString(record["updatedAt"], "definition.updatedAt"),
  };
}

function parseRunSummary(value: unknown): AutomationRunSummary {
  const record = expectRecord(value, "automation run");
  const actualThinkingLevel = optionalString(record["actualThinkingLevel"], "run.actualThinkingLevel");
  return {
    id: expectString(record["id"], "run.id"), automationId: expectString(record["automationId"], "run.automationId"),
    automationRevision: expectNumber(record["automationRevision"], "run.automationRevision"), automationName: expectString(record["automationName"], "run.automationName"),
    projectId: expectString(record["projectId"], "run.projectId"), workspaceId: expectString(record["workspaceId"], "run.workspaceId"), workspacePath: expectString(record["workspacePath"], "run.workspacePath"),
    source: expectEnum(record["source"], ["manual", "scheduled"], "run.source"), scheduledFor: expectString(record["scheduledFor"], "run.scheduledFor"),
    status: expectEnum(record["status"], ["queued", "starting", "running", "cancelling", "completed", "failed", "cancelled", "timed_out", "skipped", "unknown"], "run.status"),
    configuredModel: parseModelPolicy(record["configuredModel"]), configuredThinking: parseThinkingPolicy(record["configuredThinking"]),
    ...(record["actualModel"] === undefined ? {} : { actualModel: parseModel(record["actualModel"]) }),
    ...(actualThinkingLevel === undefined ? {} : { actualThinkingLevel }),
    timeoutMs: expectNumber(record["timeoutMs"], "run.timeoutMs"), queuedAt: expectString(record["queuedAt"], "run.queuedAt"),
    ...optionalRunFields(record),
    ...(record["usage"] === undefined ? {} : { usage: parseUsage(record["usage"]) }),
    ...(record["attempt"] === undefined ? {} : { attempt: parseAttempt(record["attempt"]) }),
  };
}

function optionalRunFields(record: Record<string, unknown>): Partial<AutomationRun> {
  const result: Partial<AutomationRun> = {};
  for (const key of ["startedAt", "completedAt", "deadlineAt", "cancelRequestedAt", "sessionId", "reason", "error"] as const) {
    const value = optionalString(record[key], `run.${key}`); if (value !== undefined) result[key] = value;
  }
  const kind = record["cancellationKind"];
  if (kind !== undefined) result.cancellationKind = expectEnum(kind, ["user", "timeout"], "run.cancellationKind");
  return result;
}

function parseAttempt(value: unknown): AutomationAttempt {
  const record = expectRecord(value, "run attempt");
  return {
    id: expectString(record["id"], "attempt.id"), runId: expectString(record["runId"], "attempt.runId"), attemptNumber: expectNumber(record["attemptNumber"], "attempt.attemptNumber"),
    status: expectEnum(record["status"], ["starting", "running", "aborting", "completed", "failed", "cancelled", "timed_out", "unknown"], "attempt.status"),
    forceStopped: expectBoolean(record["forceStopped"], "attempt.forceStopped"),
    ...optionalAttemptFields(record), ...(record["usage"] === undefined ? {} : { usage: parseUsage(record["usage"]) }),
  };
}

function optionalAttemptFields(record: Record<string, unknown>): Partial<AutomationAttempt> {
  const result: Partial<AutomationAttempt> = {};
  for (const key of ["sessionId", "startedAt", "completedAt", "error"] as const) {
    const value = optionalString(record[key], `attempt.${key}`); if (value !== undefined) result[key] = value;
  }
  return result;
}

export function parseUsage(value: unknown): AutomationUsageSnapshot {
  const record = expectRecord(value, "usage"); const tokens = expectRecord(record["tokens"], "usage.tokens");
  const estimatedCostMicros = optionalNumber(record["estimatedCostMicros"], "usage.estimatedCostMicros");
  return {
    scope: expectEnum(record["scope"], ["root_session", "assistant_messages"], "usage.scope"), quality: expectEnum(record["quality"], ["estimated", "partial", "provider_reported", "unknown"], "usage.quality"),
    tokens: { input: expectNumber(tokens["input"], "tokens.input"), output: expectNumber(tokens["output"], "tokens.output"), cacheRead: expectNumber(tokens["cacheRead"], "tokens.cacheRead"), cacheWrite: expectNumber(tokens["cacheWrite"], "tokens.cacheWrite"), total: expectNumber(tokens["total"], "tokens.total") },
    ...(estimatedCostMicros === undefined ? {} : { estimatedCostMicros }),
    capturedAt: expectString(record["capturedAt"], "usage.capturedAt"),
  };
}

export function parseModel(value: unknown): AutomationModel {
  const record = expectRecord(value, "model");
  return { provider: expectString(record["provider"], "model.provider"), id: expectString(record["id"], "model.id"), name: expectString(record["name"], "model.name"), thinkingLevels: expectArray(record["thinkingLevels"], "model.thinkingLevels").map((level) => expectString(level, "thinking level")) };
}
function parseWatchStatus(input: unknown): WatchState {
  const data = expectRecord(input, "watchState");
  const error = optionalString(data["error"], "watchState.error");
  const triggeredAt = optionalString(data["triggeredAt"], "watchState.triggeredAt");
  return { checkedAt: expectString(data["checkedAt"], "checkedAt"), failures: expectNumber(data["failures"], "failures"),
    ...(triggeredAt !== undefined ? { triggeredAt } : {}), ...(error !== undefined ? { error } : {}) };
}
function parseTrigger(value: unknown): AutomationTrigger {
  const record = expectRecord(value, "trigger"); const type = expectString(record["type"], "trigger.type");
  if (type === "manual") return { type };
  if (type === "once") return { type, at: expectString(record["at"], "trigger.at") };
  if (type === "watch") return parseWatch(record, true);
  if (type === "interval") return { type, intervalMs: expectNumber(record["intervalMs"], "trigger.intervalMs") };
  if (type === "cron") return { type, expression: expectString(record["expression"], "trigger.expression"), timeZone: expectString(record["timeZone"], "trigger.timeZone") };
  throw invalid("trigger.type");
}
function parseModelPolicy(value: unknown): AutomationModelPolicy {
  const record = expectRecord(value, "model policy"); const mode = expectString(record["mode"], "model.mode");
  if (mode === "default") return { mode };
  if (mode === "fixed") {
    const name = optionalString(record["name"], "model.name");
    return { mode, provider: expectString(record["provider"], "model.provider"), id: expectString(record["id"], "model.id"), ...(name === undefined ? {} : { name }) };
  }
  throw invalid("model.mode");
}
function parseThinkingPolicy(value: unknown): AutomationThinkingPolicy {
  const record = expectRecord(value, "thinking policy"); const mode = expectString(record["mode"], "thinking.mode");
  if (mode === "default") return { mode };
  if (mode === "fixed") return { mode, level: expectString(record["level"], "thinking.level") };
  throw invalid("thinking.mode");
}
function expectRecord(value: unknown, field: string): Record<string, unknown> { if (!isRecord(value)) throw invalid(field); return value; }
function expectArray(value: unknown, field: string): unknown[] { if (!Array.isArray(value)) throw invalid(field); return value; }
function expectString(value: unknown, field: string): string { if (typeof value !== "string") throw invalid(field); return value; }
function optionalString(value: unknown, field: string): string | undefined { return value === undefined ? undefined : expectString(value, field); }
function expectNumber(value: unknown, field: string): number { if (typeof value !== "number" || !Number.isFinite(value)) throw invalid(field); return value; }
function optionalNumber(value: unknown, field: string): number | undefined { return value === undefined ? undefined : expectNumber(value, field); }
function expectBoolean(value: unknown, field: string): boolean { if (typeof value !== "boolean") throw invalid(field); return value; }
function expectEnum<T extends string>(value: unknown, values: readonly T[], field: string): T { const text = expectString(value, field); const match = values.find((candidate) => candidate === text); if (match === undefined) throw invalid(field); return match; }
function invalid(field: string): Error { return new Error(`Invalid Automations ${field}`); }

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  return isRecord(value) && Object.values(value).every(isJsonValue);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
