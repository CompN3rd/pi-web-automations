import { createCompanionBackend } from "@jmfederico/pi-web/server-plugin-api";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { chatRecord, validateAutomationAction } from "./browser/chat-protocol.js";

// Plain JSON Schema keeps the compiled companion free of host runtime dependencies.
const textSchema = { type: "string" };
const defaultPolicy = { type: "object", properties: { mode: { const: "default" } }, required: ["mode"], additionalProperties: false };
const requirements = {
  name: { type: "string", minLength: 1, maxLength: 120 },
  description: { type: "string", maxLength: 500, description: "Empty string clears the description" },
  prompt: { type: "string", minLength: 1, maxLength: 100000 },
  trigger: { oneOf: [
    { type: "object", properties: { type: { const: "manual" } }, required: ["type"], additionalProperties: false },
    { type: "object", properties: { type: { const: "once" }, at: textSchema }, required: ["type", "at"], additionalProperties: false },
    { type: "object", properties: { type: { const: "interval" }, intervalMs: { type: "integer", minimum: 60000 } }, required: ["type", "intervalMs"], additionalProperties: false },
    { type: "object", properties: { type: { const: "cron" }, expression: textSchema, timeZone: textSchema }, required: ["type", "expression", "timeZone"], additionalProperties: false },
    { type: "object", properties: {
      type: { const: "watch" }, intervalMs: { type: "integer", minimum: 60000, maximum: 86400000 },
      source: { oneOf: [
        { type: "object", properties: { command: { type: "string", pattern: "^(?:/|[A-Za-z]:[\\\\/])", maxLength: 4096, description: "Absolute trusted executable; no shell. cwd=workspace, 15s, 64KiB stdout JSON {value:scalar}. Never embed secrets or interpolate external content." }, args: { type: "array", maxItems: 128, items: textSchema } }, required: ["command"], additionalProperties: false },
        { type: "object", properties: { url: { type: "string", pattern: "^https://[^#]+$", maxLength: 4096, description: "Public HTTPS JSON GET, no secrets/redirects" }, path: { type: "array", maxItems: 128, items: textSchema, description: "JSON object keys or array indices to scalar" } }, required: ["url"], additionalProperties: false },
      ] },
      match: { type: "string", enum: ["equals", "becomes", "changes", "event"], description: "equals includes first check; becomes requires transition; changes compares scalar. event command reads {cursor:string|null} on stdin, emits {cursor:string,value:boolean} with advancing cursor per occurrence." },
      equals: { type: ["string", "number", "boolean", "null"] }, recurring: { type: "boolean", description: "Default false. Re-arm on change, not repeated true." }, expiresAt: textSchema,
    }, required: ["type", "intervalMs", "source", "match"], additionalProperties: false,
      if: { properties: { match: { enum: ["equals", "becomes"] } } }, then: { required: ["equals"] },
      else: { not: { required: ["equals"] }, if: { properties: { match: { const: "event" } } }, then: { properties: { source: { required: ["command"] } } } },
    },
  ], description: "watch for arbitrary events without model polling, manual, future ISO once, interval >=60000ms, or six-field cron with IANA timeZone" },
  model: { oneOf: [defaultPolicy, { type: "object", properties: { mode: { const: "fixed" }, provider: textSchema, id: textSchema, name: textSchema }, required: ["mode", "provider", "id"], additionalProperties: false }] },
  thinking: { oneOf: [defaultPolicy, { type: "object", properties: { mode: { const: "fixed" }, level: { type: "string", enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] } }, required: ["mode", "level"], additionalProperties: false }] },
  timeoutMs: { type: "integer", minimum: 60000, maximum: 86400000, description: "Default 3600000ms" },
};

export function registerAutomationChatTool(pi: Pick<ExtensionAPI, "on" | "events" | "registerTool">): () => string | undefined {
  let pendingToken: string | undefined;
  // Deferred tool definitions are not initially model-visible. Keep only discovery
  // guidance in the prompt; the full operation schema is loaded on demand.
  const automationHint = "For durable scheduled jobs or event watches, discover the deferred automations tool with tool_search. It lists exact registered workspace targets, saves drafts, and activates schedules or watches without mandatory tests on this session's hosting machine. Do not inspect databases or load skills as a fallback.";
  pi.on("before_agent_start", (event) => {
    // Returning systemPrompt flattens Pi's provider request and drops structured cwd.
    event.systemPromptOptions.sections["pi_web_automations"] = automationHint;
  });
  pi.registerTool({
    name: "automations",
    label: "Automations",
    exposure: "deferred",
    promptSnippet: "Manage durable Automations: discover the deferred automations tool to list registered workspace targets (including empty ones), save drafts, activate schedules and watch arbitrary events.",
    description: "List, inspect, create watches and schedules, update saved requirements, run/test, enable/pause, archive/restore, delete, or cancel Automations on this PI WEB session's hosting machine, across registered workspaces, including empty targets (unambiguous current workspace first). Use list/inspect to get exact automationId and expectedRevision; never substitute a duplicate name or retry a revision conflict blindly. Prefer list scope:saved for existing automations or scope:current for read-only local candidates (never authority). Default list without IDs discovers targets machine-wide, including empty targets; check coverage, never treat partial discovery as absence; list with BOTH exact projectId/workspaceId reads only that workspace, without enumerating unrelated targets. Prefer exact-scope list when IDs are known (for example from the workspace panel URL). Requested-scope authority failure is an error, not an empty list. Never guess IDs from paths. Create uses current workspace only when unambiguous, unless BOTH exact projectId/workspaceId are supplied; never infer another workspace from a path. Use draft for create, nonempty patch for update. Explicit unambiguous user requests authorize execution immediately; ask only when target/change is ambiguous. Set activate:true for explicit scheduling/watch requests unless the user asks for a draft. Omission saves paused. Tests optional; unconfirmed work stays blocked. Reports saved definition and machine/project/workspace. Run queues a test, not completion; inspect for status/sessionId. Watch checks run without a model. Run bypasses checks and executes the saved action. Never put secrets in watch definitions. Pause does not cancel runs. Archive pauses scheduling and hides the definition in the Archived view; restore leaves it paused. Delete removes the definition from management but retains run history. Sessions are retained by default. Only archive accepts optional archiveSessions (default false): automatically archive all exact recorded sessions within a bounded request (up to 50 sessions and the management time budget), skipping pinned/busy sessions, never descendants. Sessions remain saved. Results report partial failures/uncertain outcomes separately from the archived definition. Normal fast multi-session requests need no continuation. Only exceptionally large/slow traversals return partial results: report the actual limit/stopReason, then continue with archiveSessionAfter from sessionArchive.continuationAfter and the returned definition revision when safe; never retry timeout/cancelled/blocked outcomes automatically. traversalComplete is not all-success. Explicitly retry from the start (omit cursor) to reconcile failed/uncertain/skipped sessions, including already archived automations. Inspect after lost replies before retrying with the current revision. Restore never restores sessions. Session deletion is outside this plugin’s scope. Neither action stops work. Cancel requires exact automationId AND runId from inspect; cancellation intent is not confirmed settlement or force-stop. Reconcile only after a human explicitly confirms they independently verified this exact blocking run and its effects have stopped. Never infer confirmation from idle, timeout or restart. Reconciliation may risk duplicate work, records the attestation, does NOT stop work or resume scheduling. Inspect for other blockers before any separate enable/run. If unavailable, report error; no SQL, database hunting, local fallback, or skill loading. On timeout/cancellation/lost reply inspect before retrying: the action may already have been accepted, including a run or deletion.",
    // Keep the root flat: Pi's codemode renderer ignores sibling properties/required
    // when anyOf/oneOf/allOf is present. Action requirements are checked in execute
    // and again by the backend, rather than reporting unrelated union failures.
    parameters: {
      type: "object", properties: {
        action: { type: "string", enum: ["list", "inspect", "create", "update", "run", "enable", "pause", "archive", "restore", "delete", "cancel", "reconcile"] },
        scope: { type: "string", enum: ["saved", "current", "all"], description: "List only, instead of IDs: saved definitions, current workspace candidates, or all creation targets (default)." },
        afterId: { type: "string", description: "Exact paired-ID list only: pass nextAfterId to read more definitions in that workspace" },
        beforeRunId: { type: "string", description: "Inspect only: exact nextBeforeRunId for older runs" },
        confirmStopped: { const: true, description: "Reconcile only: requires true after explicit operator confirmation for this exact run" },
        activate: { type: "boolean", description: "Create/update: true to arm immediately, otherwise paused" },
        notifyOrigin: { type: "boolean", description: "Create watch only. Submit the saved prompt to THIS session on match instead of launching a new session. Cannot be retargeted." },
        automationId: { type: "string", description: "Exact id from list; required except list/create" },
        expectedRevision: { type: "integer", minimum: 1, description: "Revision observed in list/inspect; required for update/run/enable/pause/archive/restore/delete/reconcile" },
        archiveSessions: { type: "boolean", description: "Archive only; default false. Automatically archive recorded sessions in bounded multi-session batches; skip pinned/busy, no descendants or deletion" },
        archiveSessionAfter: { type: "string", maxLength: 512, description: "Archive with archiveSessions true only: exact continuationAfter from last batch; omit to restart/reconcile retries" },
        runId: { type: "string", description: "Exact run id from inspect; required for cancel together with automationId; reconcile requires exact blocking runId" },
        projectId: { type: "string", description: "List/create target; supply BOTH exact projectId/workspaceId. List without IDs is machine-wide; create without IDs uses current workspace" },
        workspaceId: { type: "string", description: "List/create target; supply together with exact projectId. Scoped list never enumerates unrelated workspaces" },
        draft: { type: "object", description: "Required for create only: saved requirements", properties: requirements, required: ["name", "prompt", "trigger", "model", "thinking"], additionalProperties: false },
        patch: { type: "object", description: "Required for update only: nonempty saved requirements to change", properties: requirements, minProperties: 1, additionalProperties: false },
      }, required: ["action"], additionalProperties: false,
    },
    prepareArguments(args) {
      // Pi coerces strings and numbers to booleans, even with const:true.
      const raw = chatRecord(args);
      if (Object.hasOwn(raw, "confirmStopped") && raw["confirmStopped"] !== true) throw new Error("confirmStopped must be literal true");
      return raw;
    },
    async execute(_id, params, signal, _update, ctx) {
      const input = validateAutomationAction(params);
      const changing = !["list", "inspect"].includes(String(input["action"]));
      const uncertain = changing ? " Saving may already have occurred or another action may have been accepted; inspect/list before retrying." : "";
      let value: unknown;
      if (pendingToken !== undefined && input["notifyOrigin"] === true) throw new Error("Another origin watch is being registered");
      const proof = input["notifyOrigin"] === true ? { sessionId: ctx.sessionManager.getSessionId(), token: crypto.randomUUID() } : undefined;
      if (proof) pendingToken = proof.token;
      try {
        // Resolve per invocation: host revokes facades when the session/backend changes.
        const peer = createCompanionBackend(pi.events, "automations").forScope({ kind: "machine" });
        if (!peer.request) throw new Error("Automations backend has no request handler");
        value = await peer.request("manage", { ...input, currentWorkspacePath: ctx.cwd, ...(proof ? { originProof: proof } : {}) }, signal ? { signal } : {});
      } catch (error) {
        throw new Error("Automations on this hosted session's machine: " + (error instanceof Error ? error.message : String(error)) + ". No local fallback was used." + uncertain, { cause: error });
      } finally { if (proof) pendingToken = undefined; }
      return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], details: value };
    },
  });
  return () => pendingToken;
}
