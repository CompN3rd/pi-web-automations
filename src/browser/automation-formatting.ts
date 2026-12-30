import type { LocalizationReader } from "@jmfederico/pi-web/plugin-api";
import type { AutomationRunSummary as AutomationRun, AutomationTrigger, AutomationUsageSnapshot } from "./contracts.js";
import { formatCost } from "./run-visualization.js";

/** Read preferences at render time so changing host settings never leaves stale formatters. */
export class AutomationFormatting {
  constructor(readonly localization?: LocalizationReader) {}

  number(value: number): string {
    return this.localization?.number(value) ?? value.toLocaleString();
  }

  date(value: string): string {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return this.localization === undefined ? date.toLocaleString() : this.localization.date(date, {
      year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit",
    });
  }

  cost(micros: number | undefined): string {
    return formatCost(micros, this.localization);
  }

  duration(run: AutomationRun): string {
    if (run.startedAt === undefined) return "not started";
    const end = run.completedAt === undefined ? Date.now() : new Date(run.completedAt).getTime();
    const seconds = Math.max(0, Math.round((end - new Date(run.startedAt).getTime()) / 1000));
    return seconds < 60 ? `${this.number(seconds)}s` : `${this.number(Math.floor(seconds / 60))}m ${this.number(seconds % 60)}s`;
  }

  usage(usage: AutomationUsageSnapshot | undefined): string {
    if (usage === undefined) return "—";
    const cost = usage.estimatedCostMicros === undefined ? "" : ` · ${this.cost(usage.estimatedCostMicros)}`;
    return `${this.number(usage.tokens.total)} tokens${cost} (${usage.quality}${usage.scope === "assistant_messages" ? ", assistant messages; estimated cost" : ""})`;
  }

  trigger(trigger: AutomationTrigger): string {
    if (trigger.type === "watch") return `${trigger.recurring === true ? "Recurring" : "One-shot"} watch · ${trigger.match} · every ${this.number(trigger.intervalMs / 1000)}s · ${trigger.originSessionId !== undefined ? "origin" : "new session"}`;
    if (trigger.type === "manual") return "Manual only";
    if (trigger.type === "once") return `Once at ${this.date(trigger.at)}`;
    if (trigger.type === "interval") return `Every ${this.number(Math.max(1, Math.round(trigger.intervalMs / 60_000)))} minutes`;
    return `${trigger.expression} (${trigger.timeZone})`;
  }
}
