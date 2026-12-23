import { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { parseWatch, type WatchTrigger } from "./browser/watch.js";
import { evaluateWatch, observeWatch } from "./server/watch.js";
import { validateAutomationTrigger } from "./server/automation-schedule.js";

vi.mock("node:child_process", { spy: true });

const base: WatchTrigger = { type: "watch", intervalMs: 60_000, match: "equals", equals: true, source: { command: "/bin/echo", args: [] } };
const now = "2026-07-24T12:00:00.000Z";

describe("Watch conditions", () => {
  it.each(["equals", "becomes", "changes"] as const)("persists edge semantics for %s", (match) => {
    const trigger = parseWatch({ ...base, match, equals: match === "changes" ? undefined : true });
    const first = evaluateWatch(trigger, undefined, { value: true }, now);
    expect(first.fire).toBe(match === "equals");
    const same = evaluateWatch(trigger, first.state, { value: true }, now);
    expect(same.fire).toBe(false);
    const reset = evaluateWatch(trigger, same.state, { value: false }, now);
    expect(reset.fire).toBe(match === "changes");
    expect(evaluateWatch(trigger, reset.state, { value: true }, now).fire).toBe(true);
    expect(() => evaluateWatch(trigger, reset.state, {}, now)).toThrow();
  });

  it("passes the last cursor as JSON, not shell text, and ignores repeated event IDs", async () => {
    const trigger = parseWatch({ ...base, match: "event", equals: undefined, source: { command: process.execPath, args: ["-e", 'const {cursor}=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(JSON.stringify({cursor:cursor??"initial",value:true}))'] } });
    const signal = AbortSignal.timeout(5000);
    const event = await observeWatch(trigger, process.cwd(), undefined, signal);
    const first = evaluateWatch(trigger, undefined, event, now);
    expect(first.fire).toBe(true);
    const repeat = await observeWatch(trigger, process.cwd(), first.state, signal);
    expect(evaluateWatch(trigger, first.state, repeat, now).fire).toBe(false);
    expect(evaluateWatch(trigger, first.state, { cursor: "second", value: true }, now).fire).toBe(true);
    expect(() => evaluateWatch(trigger, first.state, { cursor: "" }, now)).toThrow();
  });

  it("rejects unsafe configuration, expired watches and local HTTPS addresses", async () => {
    expect(() => parseWatch({ ...base, originSessionId: "spoof" })).toThrow();
    expect(() => parseWatch({ ...base, source: { command: "relative" } })).toThrow();
    expect(() => parseWatch({ ...base, source: { url: "https://user:secret@example.com" } })).toThrow();
    expect(() => validateAutomationTrigger({ ...base, expiresAt: now }, new Date(now))).toThrow();
    const local = parseWatch({ ...base, source: { url: "https://127.0.0.1/" } });
    await expect(observeWatch(local, process.cwd(), undefined, AbortSignal.timeout(1000))).rejects.toThrow("public HTTPS");
  });

  it("hides probe windows and creates a separate process group only on POSIX", async () => {
    const source = { command: process.execPath, args: ["-e", 'console.log(JSON.stringify({ value: true }))'] };
    await observeWatch({ ...base, source }, process.cwd(), undefined, AbortSignal.timeout(5000));
    expect(spawn).toHaveBeenCalledWith(source.command, source.args, expect.objectContaining({
      windowsHide: true,
      detached: process.platform !== "win32",
    }));
  });

  it("bounds executable output and aborts a blocked probe", async () => {
    const run = (script: string, timeout: number) => observeWatch({ ...base, source: { command: process.execPath, args: ["-e", script] } }, process.cwd(), undefined, AbortSignal.timeout(timeout));
    await expect(run('console.log("x".repeat(80000))', 3000)).rejects.toThrow("output limit");
    await expect(run("setInterval(() => {}, 1000)", 100)).rejects.toThrow("timed out");
  });
});
