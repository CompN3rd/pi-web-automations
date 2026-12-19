export interface WatchTrigger {
  type: "watch";
  intervalMs: number;
  source: { command: string; args: string[] } | { url: string; path: string[] };
  match: "equals" | "becomes" | "changes" | "event";
  equals?: string | number | boolean | null;
  recurring?: boolean;
  expiresAt?: string;
  originSessionId?: string;
}

export interface WatchState {
  checkedAt: string;
  triggeredAt?: string;
  fingerprint?: string;
  matched?: boolean;
  cursor?: string;
  error?: string;
  failures: number;
}

function object(input: unknown, fields: string[]): Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some((key) => !fields.includes(key))) throw new Error("Invalid watch fields");
  return Object.fromEntries(Object.entries(input));
}
function strings(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 128 || !value.every((item) => typeof item === "string" && !item.includes("\0")) || JSON.stringify(value).length > 32_768) throw new Error("Invalid watch args/path");
  return value.map((part: unknown) => String(part));
}

// Only a stored definition can contain a destination. Chat binds it separately.
export function parseWatch(input: unknown, stored = false): WatchTrigger {
  const data = object(input, ["type", "intervalMs", "source", "match", "equals", "recurring", "expiresAt", ...(stored ? ["originSessionId"] : [])]);
  const { intervalMs, match, equals, recurring, expiresAt, originSessionId } = data;
  if (typeof intervalMs !== "number" || !Number.isSafeInteger(intervalMs) || intervalMs < 60_000 || intervalMs > 86_400_000) throw new Error("Watch interval must be 1 minute to 24 hours");
  if (match !== "equals" && match !== "becomes" && match !== "changes" && match !== "event") throw new Error("Invalid watch match");
  const source = object(data["source"], ["command", "args", "url", "path"]);
  const { command, url } = source;
  let parsed: WatchTrigger["source"];
  if (typeof command === "string" && (command.startsWith("/") || /^[a-z]:[\\/]/iu.test(command)) && command.length <= 4096 && !command.includes("\0")) {
    object(source, ["command", "args"]);
    parsed = { command, args: strings(source["args"]) };
  } else if (typeof url === "string" && url.length <= 4096) {
    object(source, ["url", "path"]);
    const endpoint = new URL(url);
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.hash || match === "event") throw new Error("Use credential-free HTTPS JSON for state watches");
    parsed = { url: endpoint.href, path: strings(source["path"]) };
  } else throw new Error("Specify an absolute watch executable or HTTPS URL");
  const trigger: WatchTrigger = { type: "watch", source: parsed, intervalMs, match };
  if (match === "equals" || match === "becomes") {
    if (typeof equals !== "boolean" && typeof equals !== "string" && typeof equals !== "number" && equals !== null) throw new Error("Watch requires a scalar equals value");
    if (typeof equals === "number" && !Number.isFinite(equals)) throw new Error("Watch requires a finite number");
    trigger.equals = equals;
  } else if (equals !== undefined) throw new Error("Unexpected watch equals value");
  if (recurring !== undefined) {
    if (typeof recurring !== "boolean") throw new Error("Invalid recurring flag");
    trigger.recurring = recurring;
  }
  if (expiresAt !== undefined) {
    if (typeof expiresAt !== "string" || !Number.isFinite(Date.parse(expiresAt))) throw new Error("Invalid watch expiry");
    const day = expiresAt.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/u.test(expiresAt)
      || new Date(day).toISOString().slice(0, 10) !== day) throw new Error("Watch expiry must be an ISO timestamp with time zone");
    trigger.expiresAt = new Date(expiresAt).toISOString();
  }
  if (originSessionId !== undefined) {
    if (typeof originSessionId !== "string" || !originSessionId) throw new Error("Invalid origin");
    trigger.originSessionId = originSessionId;
  }
  return trigger;
}
