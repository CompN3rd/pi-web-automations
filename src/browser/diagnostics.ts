import type { AutomationDefinition } from "./contracts.js";

const labels = new Map([
  ["draft", "Saved as a paused draft"], ["activated", "Saved and enabled"],
  ["edited_paused", "Requirements edited; schedule paused"], ["edited_enabled", "Requirements edited and schedule enabled"],
  ["paused", "Paused by operator"], ["enabled", "Enabled by operator"],
  ["archived", "Archived and paused"], ["restored", "Restored; still paused"],
  ["once_consumed", "One-time schedule consumed"], ["schedule_ended", "Schedule ended"],
  ["watch_triggered", "Watch matched and disarmed"], ["watch_expired", "Watch expired"],
  ["execution_unconfirmed", "Execution could not be confirmed"], ["daemon_restart", "Session daemon restarted before settlement was confirmed"],
  ["session_identified", "Blocking session identified; verify this session before recovery"],
  ["reconciled", "Operator confirmed work stopped; schedule remains paused"],
]);

export function eventLabel(reason: string): string {
  return labels.get(reason) ?? reason;
}

/** Report recorded transitions, not a guess based on a failed or missing recent run. */
export function diagnosticSummary(definition: AutomationDefinition): string {
  const { blocker, history } = definition.diagnostics ?? {};
  if (blocker) return `Blocked: ${eventLabel(blocker.reason ?? "execution_unconfirmed")} (run ${blocker.runId}). Work may still be running. Verify settlement before reconciliation.`;
  const latest = history?.[0];
  const state = definition.archivedAt !== undefined ? "Archived" : definition.enabled ? "Enabled" : "Paused";
  return latest ? `${state}. Last change: ${eventLabel(latest.reason)} (${latest.at}).` : `${state}. No scheduling change recorded.`;
}
