import { isUtf8 } from "node:buffer";
import { isAbsolute } from "node:path";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { get } from "node:https";
import { BlockList, isIP } from "node:net";
import type { WatchState, WatchTrigger } from "../browser/watch.js";

const MAX_BYTES = 64 * 1024;

function commandProbe(source: { command: string; args: string[] }, cwd: string, cursor: string | undefined, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  if (!isAbsolute(source.command)) return Promise.reject(new Error("Probe must be absolute on this host"));
  return new Promise((resolve, reject) => {
    const child = spawn(source.command, source.args, {
      cwd, shell: false, stdio: ["pipe", "pipe", "ignore"],
      // Only POSIX needs a separate process group for timeout cleanup.
      detached: process.platform !== "win32", windowsHide: true,
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: process.env["HOME"], XDG_CONFIG_HOME: process.env["XDG_CONFIG_HOME"] },
    });
    const kill = () => {
      if (child.pid !== undefined) {
        if (process.platform === "win32") child.kill("SIGKILL");
        else try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      }
      reject(new Error("Probe timed out or exceeded output limit"));
    };
    signal.addEventListener("abort", kill, { once: true });
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BYTES) kill(); else chunks.push(chunk);
    });
    child.on("error", () => { reject(new Error("Probe launch failed")); });
    child.stdin.on("error", () => { /* A stateless probe may close stdin. */ });
    child.stdin.end(JSON.stringify({ cursor: cursor ?? null }) + "\n");
    child.on("close", (code) => {
      signal.removeEventListener("abort", kill);
      if (code !== 0) reject(new Error("Probe exited unsuccessfully"));
      else finishText(chunks, resolve, reject);
    });
  });
}

function finishText(chunks: Buffer[], resolve: (value: string) => void, reject: (error: Error) => void) {
  const bytes = Buffer.concat(chunks);
  if (!isUtf8(bytes)) reject(new Error("Invalid UTF-8 in watch output"));
  else resolve(bytes.toString());
}

const nonPublic = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) nonPublic.addSubnet(network, prefix);

// Resolve once, force that public IPv4 address, retain TLS hostname verification.
async function httpProbe(url: string, signal: AbortSignal): Promise<string> {
  const endpoint = new URL(url);
  if (isIP(endpoint.hostname) || endpoint.hostname.includes(":")) throw new Error("Use a public HTTPS hostname");
  const { address } = await lookup(endpoint.hostname, { family: 4 });
  if (isIP(address) !== 4 || nonPublic.check(address)) throw new Error("Non-public address");
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    get(endpoint, { signal, family: 4, agent: false, lookup: (_name, _options, callback) => { callback(null, address, 4); }, headers: { Accept: "application/json", "User-Agent": "pi-web-automations" } }, (response) => {
      response.on("error", reject);
      if (response.statusCode !== 200) { response.destroy(); reject(new Error("Unexpected response")); return; }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BYTES) response.destroy(new Error("Response too large")); else chunks.push(chunk);
      });
      response.on("end", () => { finishText(chunks, resolve, reject); });
    }).on("error", reject);
  });
}

export async function observeWatch(trigger: WatchTrigger, cwd: string, previous: WatchState | undefined, signal: AbortSignal): Promise<unknown> {
  const source = trigger.source;
  if ("command" in source) {
    const observation: unknown = JSON.parse(await commandProbe(source, cwd, previous?.cursor, signal));
    return observation;
  }
  let value: unknown = JSON.parse(await httpProbe(source.url, signal));
  for (const key of source.path) {
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, key) || (Array.isArray(value) && key === "length")) throw new Error("Missing JSON field");
    value = Reflect.get(value, key);
  }
  return { value };
}

export function evaluateWatch(trigger: WatchTrigger, previous: WatchState | undefined, observation: unknown, checkedAt: string) {
  if (observation === null || typeof observation !== "object" || Array.isArray(observation)) throw new Error("Expected object");
  const state: WatchState = { checkedAt, failures: 0 };
  const { value, cursor }: Record<string, unknown> = Object.fromEntries(Object.entries(observation));
  if (trigger.match === "event") {
    // Ordered feed: the probe returns the next unseen occurrence, never an entire backlog.
    if (typeof cursor !== "string" || !cursor || cursor.length > 4096 || typeof value !== "boolean") throw new Error("Expected cursor and boolean value");
    state.cursor = cursor;
    return { state, fire: value && cursor !== previous?.cursor };
  }
  if (value !== null && typeof value !== "string" && typeof value !== "boolean" && typeof value !== "number") throw new Error("Expected scalar value");
  if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Expected finite number");
  state.fingerprint = createHash("sha256").update(JSON.stringify(value)).digest("hex");
  state.matched = value === trigger.equals;
  const fire = trigger.match === "changes" ? previous?.fingerprint !== undefined && previous.fingerprint !== state.fingerprint
    : state.matched && (previous?.matched === false || (trigger.match === "equals" && previous?.matched === undefined));
  return { state, fire };
}
