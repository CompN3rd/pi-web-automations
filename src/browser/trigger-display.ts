import type { HtmlTemplateTag } from "@jmfederico/pi-web/plugin-api";
import type { AutomationFormatting } from "./automation-formatting.js";
import { triggerKind } from "./automations-controller.js";
import type { AutomationDefinition } from "./contracts.js";
import type { WatchTrigger } from "./watch.js";

export function automationStatus(definition: AutomationDefinition): string {
  const { archivedAt, trigger, enabled, watchState } = definition;
  if (definition.diagnostics?.blocker !== undefined) return "Blocked";
  if (definition.diagnostics?.activeRunId !== undefined) return "Active";
  if (archivedAt !== undefined) return "Archived";
  if (trigger.type !== "watch") return enabled ? "Enabled" : "Paused";
  if (enabled) return watchState?.error === undefined ? "Watching" : "Check failed";
  if (watchState?.triggeredAt !== undefined && trigger.recurring !== true) return "Triggered";
  return watchState?.error === "Expired" ? "Expired" : "Paused";
}

export function triggerBadge(html: HtmlTemplateTag, definition: AutomationDefinition) {
  const kind = triggerKind(definition);
  const label = { watch: "Watch", scheduled: "Scheduled", manual: "Manual" }[kind];
  const path = {
    watch: "M2 12Q12 -3 22 12Q12 27 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
    scheduled: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 6v6l4 2",
    manual: "M6 4l13 8-13 8Z",
  }[kind];
  return html`<span class=${`trigger-badge ${kind}`}><svg aria-hidden="true" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"><path d=${path}></path></svg>${label}</span>`;
}

function condition(trigger: WatchTrigger): string {
  switch (trigger.match) {
    case "event": return "A new matching event arrives";
    case "changes": return "The observed value changes";
    case "equals": return `The value equals ${JSON.stringify(trigger.equals)} (including the first check)`;
    case "becomes": return `The value changes to ${JSON.stringify(trigger.equals)}`;
  }
}

function cadence(trigger: WatchTrigger, format: AutomationFormatting): string {
  const ms = trigger.intervalMs;
  const [amount, unit] = ms % 3600000 === 0 ? [ms / 3600000, "hour"] as const
    : ms % 60000 === 0 ? [ms / 60000, "minute"] as const : [ms / 1000, "second"] as const;
  return amount === 1 ? `Every ${unit}` : `Every ${format.number(amount)} ${unit}s`;
}

function destination(trigger: WatchTrigger): string {
  return trigger.originSessionId === undefined ? "Start a new session" : "Notify originating session";
}

export function triggerSummary(definition: AutomationDefinition, format: AutomationFormatting): string {
  const { trigger } = definition;
  if (trigger.type !== "watch") return format.trigger(trigger);
  return `${trigger.recurring === true ? "Recurring" : "One-shot"} · ${cadence(trigger, format)} · ${trigger.originSessionId === undefined ? "New session" : "Origin"}`;
}

export function watchOverview(html: HtmlTemplateTag, definition: AutomationDefinition, format: AutomationFormatting) {
  const { trigger, watchState, nextRunAt, archivedAt } = definition;
  if (trigger.type !== "watch") return null;
  return html`<section class="schedule-summary watch-summary">
    <h4>Watch condition</h4><p>${condition(trigger)}</p>
    <dl>
      <div><dt>Checks</dt><dd>${cadence(trigger, format)} · ${trigger.recurring === true ? "Recurring" : "One-shot"}</dd></div>
      <div><dt>On match</dt><dd>${destination(trigger)}</dd></div>
      <div><dt>Last check</dt><dd>${watchState === undefined ? "Not checked yet" : format.date(watchState.checkedAt)}${watchState?.error !== undefined || !watchState ? "" : " · OK"}</dd></div>
      ${archivedAt !== undefined ? html`<div><dt>Archived</dt><dd>${format.date(archivedAt)}</dd></div>`
        : watchState?.triggeredAt !== undefined ? html`<div><dt>Action queued</dt><dd>${format.date(watchState.triggeredAt)}</dd></div>`
        : html`<div><dt>Next check</dt><dd>${nextRunAt === undefined ? "Not scheduled" : format.date(nextRunAt)}</dd></div>`}
    </dl>
    ${watchState?.error === undefined ? null : html`<p class=${watchState.error === "Expired" ? "watch-expiry" : "check-warning"}>${watchState.error === "Expired" ? "Watch expired" : `Check failed · ${watchState.error}`}</p>`}
  </section>`;
}

export function watchSettings(html: HtmlTemplateTag, trigger: WatchTrigger, format: AutomationFormatting) {
  const { source } = trigger;
  return html`<h4>Watch condition</h4><dl class="watch-settings">
    <div><dt>Match when</dt><dd>${condition(trigger)}</dd></div>
    <div><dt>Check interval</dt><dd>${cadence(trigger, format)}</dd></div>
    <div><dt>Lifetime</dt><dd>${trigger.recurring === true ? "Recurring" : "One-shot"} · ${trigger.expiresAt === undefined ? "No expiry" : `Expires ${format.date(trigger.expiresAt)}`}</dd></div>
    <div><dt>On match</dt><dd>${destination(trigger)}${trigger.originSessionId === undefined ? null : html`<br><code>${trigger.originSessionId}</code>`}</dd></div>
    ${"url" in source ? html`<div><dt>HTTPS endpoint</dt><dd>${source.url}</dd></div><div><dt>JSON field</dt><dd>${source.path.length ? source.path.join(" → ") : "Root value"}</dd></div>`
      : html`<div><dt>Executable</dt><dd><code>${source.command}</code></dd></div><div><dt>Arguments</dt><dd>${source.args.length ? source.args.map((arg) => html`<code class="watch-arg">${arg || "(empty)"}</code>`) : "None"}</dd></div>`}
  </dl><small>Configure watches in chat. Checks do not start a model turn.</small>`;
}
