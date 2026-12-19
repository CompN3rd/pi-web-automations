import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { validateToolArguments, type Tool } from "@earendil-works/pi-ai";
import { renderToolSignature } from "@earendil-works/pi-codemode/declarations";
import type { JsonValue } from "@jmfederico/pi-web/plugin-api";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { chatRecord, validateAutomationAction } from "./browser/chat-protocol.js";
import { parseWatch, type WatchState, type WatchTrigger } from "./browser/watch.js";
import { registerAutomationChatTool } from "./chat-tool.js";
import { parseDraft, parsePatch } from "./server/automation-backend.js";
import { validateAutomationTrigger } from "./server/automation-schedule.js";
import { evaluateWatch, observeWatch } from "./server/watch.js";

const network = vi.hoisted(() => ({ lookup: vi.fn(), get: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: network.lookup }));
vi.mock("node:https", () => ({ get: network.get }));
beforeEach(() => { network.lookup.mockReset(); network.get.mockReset(); });

const checked = "2026-07-24T00:00:00.000Z";
const base = { type: "watch", intervalMs: 60_000, match: "changes", source: { command: process.execPath, args: [] } };
const draft = { name: "Synthetic", prompt: "No action", model: { mode: "default" }, thinking: { mode: "default" } };
const create = (trigger: unknown) => ({ action: "create", activate: true, draft: { ...draft, trigger } });
function registeredTool() {
  let tool: Tool | undefined;
  registerAutomationChatTool({ on: vi.fn(), events: { emit: vi.fn(), on: vi.fn() }, registerTool: (registration) => {
    tool = { name: registration.name, description: registration.description, parameters: registration.parameters };
  } });
  if (!tool) throw new Error("Missing tool");
  return tool;
}
const tool = registeredTool();
function jsonValue(value: unknown): value is JsonValue {
  return value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean" ||
    (typeof value === "object" && Object.values(value).every(jsonValue));
}
function validate(input: Record<string, unknown>) {
  if (!jsonValue(input)) throw new Error("Non-JSON fixture");
  const args: unknown = validateToolArguments(tool, { type: "toolCall", name: tool.name, id: "local", arguments: input });
  return validateAutomationAction(args);
}
function run(trigger: WatchTrigger, state?: WatchState, signal = AbortSignal.timeout(3000)) {
  return observeWatch(trigger, process.cwd(), state, signal).then((observation) => evaluateWatch(trigger, state, observation, checked));
}
function script(js: string, args: string[] = []) {
  return parseWatch({ ...base, source: { command: process.execPath, args: ["-e", js, ...args] } });
}

describe("registered input, documentation, backend parser", () => {
  it("routes both docs JSON snippets through the real Pi schema and backend without invoking a host", () => {
    const examples = Array.from(readFileSync("docs/watches.md", "utf8").matchAll(/```json\r?\n([\s\S]*?)\r?\n```/gu), (match) => chatRecord(JSON.parse(match[1] ?? "")));
    expect(examples).toHaveLength(2);
    const command = validate(examples[0] ?? {});
    expect(command).toMatchObject({ activate: true, notifyOrigin: true });
    expect(parseDraft(command["draft"]).trigger).toMatchObject({ match: "equals", equals: true });
    expect(parseDraft(validate(create(examples[1]))["draft"]).trigger).toMatchObject({ match: "changes", recurring: true, source: { path: ["tag_name"] } });
    expect(network.lookup).not.toHaveBeenCalled();
  });
  it("renders watch inputs for codemode", () => {
    const declaration = renderToolSignature({ name: tool.name, inputSchema: chatRecord(tool.parameters) });
    for (const field of ["activate?:", "notifyOrigin?:", "command:", "args?:", "url:", "path?:", "match:", "equals?:", "recurring?:", "expiresAt?:", '"event"']) expect(declaration).toContain(field);
    expect(/equals\?: [^;\n]+/u.exec(declaration)?.[0]).toMatch(/string.*number.*boolean.*null/u);
  });
  it.each([null, false, 0, "0", "false", ""])('preserves equals=%j on create and patch', (equals) => {
    const trigger = { ...base, match: "equals", equals };
    const update = { action: "update", automationId: "id", expectedRevision: 1, patch: { trigger }, activate: true };
    expect(parseDraft(validate(create(trigger))["draft"]).trigger).toEqual(trigger);
    expect(parsePatch(validate(update)["patch"]).trigger).toEqual(trigger);
  });
  it("rejects invalid watch combinations in both schema and backend", () => {
    for (const fields of [{ match: "invalid" }, { intervalMs: 59999 }, { intervalMs: 86400001 }, { source: {} }, { source: { ...base.source, url: "https://example.test/" } }, { originSessionId: "id" }]) {
      expect(() => validate(create({ ...base, ...fields }))).toThrow("Validation failed");
    }
    for (const fields of [{ match: "equals" }, { match: "becomes" }, { equals: true }, { match: "event", source: { url: "https://example.test/" } }, { source: { command: "relative" } }, { source: { url: "http://example.test/" } }, { source: { url: "https://example.test/#field" } }, { source: { ...base.source, args: Array<string>(129).fill("a") } }]) {
      const invalid = create({ ...base, ...fields });
      expect(() => validate(invalid)).toThrow("Validation failed");
      expect(() => parseDraft(invalid.draft)).toThrow();
    }
  });
  it("checks inclusive interval, array length, aggregate size, expiry and null-byte boundaries", () => {
    const parse = (args: string[]) => parseWatch({ ...base, intervalMs: 86_400_000, source: { ...base.source, args } });
    expect(parse(Array<string>(128).fill("a")).intervalMs).toBe(86_400_000);
    expect(() => parse(["x".repeat(32764)])).not.toThrow();
    expect(() => parse(["x".repeat(32765)])).toThrow();
    expect(() => parse(["a\0b"])).toThrow();
    expect(() => validateAutomationTrigger(parseWatch({ ...base, expiresAt: checked }), new Date(checked))).toThrow("future");
    expect(validateAutomationTrigger(parseWatch({ ...base, expiresAt: "2026-07-25T02:00:00+02:00" }), new Date(checked))).toMatchObject({ expiresAt: "2026-07-25T00:00:00.000Z" });
  });
  it("rejects an impossible date instead of silently shifting watch expiry", () => {
    expect(() => validateAutomationTrigger(parseWatch({ ...base, expiresAt: "2027-02-29T00:00:00Z" }), new Date(checked))).toThrow();
  });
});

describe("local benign command contract", () => {
  it("passes one JSON line, workspace, restricted environment and literal arguments", async () => {
    const cursor = "one\ntwo\"'\\";
    const arg = "literal * $HOME";
    const js = `const line = require('node:fs').readFileSync(0,'utf8');
      console.error('discard');console.log(JSON.stringify({cursor:JSON.parse(line).cursor,value:
      line===JSON.stringify({cursor:JSON.parse(line).cursor})+'\\n' && process.argv[1]===${JSON.stringify(arg)} &&
      process.cwd()===${JSON.stringify(process.cwd())} && process.env.PATH==='/usr/local/bin:/usr/bin:/bin' &&
      !('QA_SYNTHETIC' in process.env)}));`;
    vi.stubEnv("QA_SYNTHETIC", "discard");
    try {
      const trigger = script(js, [arg]);
      await expect(observeWatch(trigger, process.cwd(), { cursor, checkedAt: checked, failures: 0 }, AbortSignal.timeout(3000))).resolves.toEqual({ cursor, value: true });
    } finally { vi.unstubAllEnvs(); }
  });
  it("accepts exactly 64 KiB stdout but rejects one extra byte", async () => {
    const bytes = (size: number) => script(`process.stdout.write('{"value":true}'.padEnd(${String(size)},' '))`);
    await expect(run(bytes(65536))).resolves.toMatchObject({ fire: false });
    await expect(run(bytes(65537))).rejects.toThrow("output limit");
  });
  it("rejects a missing executable, failed exit, bad JSON, multiple observations and abort", async () => {
    await expect(run(parseWatch({ ...base, source: { command: process.cwd() + "/no-such-executable" } }))).rejects.toThrow("launch failed");
    await expect(run(script(`console.log('{"value":true}');process.exitCode=2`))).rejects.toThrow("exited unsuccessfully");
    for (const output of ["not-json", '{"value":false}\n{"value":true}', "[]", '{"value":{}}']) await expect(run(script(`console.log(${JSON.stringify(output)})`))).rejects.toThrow();
    await expect(run(script("setTimeout(()=>{},5000)"), undefined, AbortSignal.timeout(100))).rejects.toThrow("timed out");
  });
  it("rejects invalid UTF-8 rather than firing and advancing to a corrupted event cursor", async () => {
    const trigger = script(`process.stdout.write(Buffer.concat([Buffer.from('{"value":true,"cursor":"'), Buffer.of(255), Buffer.from('"}')]))`);
    await expect(run({ ...trigger, match: "event" })).rejects.toThrow();
  });
});

const httpsTrigger = (path: string[] = []) => parseWatch({ ...base, source: { url: "https://feed.example.test/v1", path } });
function reply(chunks: Buffer[], statusCode = 200) {
  network.lookup.mockResolvedValueOnce({ address: "93.184.216.34" });
  network.get.mockImplementationOnce((url: URL, options: { lookup: (name: string, opts: object, callback: (err: null, ip: string, family: number) => void) => void }, handle: (response: Readable) => void) => {
    expect(url.hostname).toBe("feed.example.test");
    expect(options).toMatchObject({ family: 4, agent: false, headers: { Accept: "application/json" } });
    const callback = vi.fn();
    options.lookup(url.hostname, {}, callback);
    expect(callback).toHaveBeenCalledWith(null, "93.184.216.34", 4);
    handle(Object.assign(Readable.from(chunks), { statusCode }));
    return new EventEmitter();
  });
}
describe("fully mocked HTTPS", () => {
  it("pins DNS, accepts multibyte content at 64 KiB and rejects one additional byte across chunks", async () => {
    const chunks = [Buffer.from('"é"'), Buffer.alloc(65532, 32)];
    reply(chunks);
    await expect(run({ ...httpsTrigger(), match: "equals", equals: "é" })).resolves.toMatchObject({ fire: true });
    expect(network.lookup).toHaveBeenCalledExactlyOnceWith("feed.example.test", { family: 4 });
    reply([...chunks, Buffer.from(" ")]);
    await expect(run(httpsTrigger())).rejects.toThrow("too large");
  });
  it("rejects reserved addresses, DNS errors, transport errors, midstream failure and non-200s", async () => {
    for (const address of ["0.0.0.0", "192.0.2.1", "198.18.0.12", "203.0.113.1", "224.0.0.1", "255.255.255.255", "::1"]) {
      network.lookup.mockResolvedValueOnce({ address });
      await expect(run(httpsTrigger())).rejects.toThrow("Non-public");
    }
    network.lookup.mockRejectedValueOnce(new Error("synthetic DNS error"));
    await expect(run(httpsTrigger())).rejects.toThrow("synthetic DNS error");
    expect(network.get).not.toHaveBeenCalled();
    network.lookup.mockResolvedValue({ address: "93.184.216.34" });
    network.get.mockImplementationOnce(() => {
      const request = new EventEmitter();
      queueMicrotask(() => { request.emit("error", new Error("synthetic transport error")); });
      return request;
    });
    await expect(run(httpsTrigger())).rejects.toThrow("synthetic transport error");
    network.get.mockImplementationOnce((_url: URL, _options: object, handle: (response: Readable) => void) => {
      const stream = Object.assign(new Readable({ read() { this.destroy(new Error("synthetic stream error")); } }), { statusCode: 200 });
      handle(stream);
      return new EventEmitter();
    });
    await expect(run(httpsTrigger())).rejects.toThrow("synthetic stream error");
    for (const status of [204, 301, 307, 401, 429, 500]) {
      reply([Buffer.from("true")], status);
      await expect(run(httpsTrigger())).rejects.toThrow("Unexpected response");
    }
    expect(network.get).toHaveBeenCalledTimes(8);
  });
  it("rejects malformed, inherited, missing and non-scalar fields and selects a nested null", async () => {
    for (const [body, key] of [["{", "k"], ["{}", "toString"], ["{}", "k"], ['{"k":[]}', "k"], ['{"k":{}}', "k"]] as const) {
      reply([Buffer.from(body)]);
      await expect(run(httpsTrigger([key]))).rejects.toThrow();
    }
    reply([Buffer.from('{"items":[{"k":null}]}')]);
    await expect(run({ ...httpsTrigger(["items", "0", "k"]), match: "equals", equals: null })).resolves.toMatchObject({ fire: true });
  });
  it("requires a JSON field or array index, not the JavaScript array length property", async () => {
    reply([Buffer.from('{"items":[]}')]);
    await expect(run({ ...httpsTrigger(["items", "length"]), match: "equals", equals: 0 })).rejects.toThrow("Missing JSON field");
  });
  it("rejects invalid UTF-8 rather than firing changes on a corrupted string", async () => {
    const trigger = httpsTrigger();
    const previous = evaluateWatch(trigger, undefined, { value: "stable" }, checked).state;
    reply([Buffer.of(34, 255, 34)]);
    await expect(run(trigger, previous)).rejects.toThrow();
  });
  it("does not silently collapse numeric overflow to a null changes baseline", async () => {
    const trigger = httpsTrigger();
    const previous = evaluateWatch(trigger, undefined, { value: null }, checked).state;
    reply([Buffer.from("1e400")]);
    await expect(run(trigger, previous)).rejects.toThrow("finite number");
  });
});

describe("event and condition transitions", () => {
  it("advances false watermarks, deduplicates the current cursor and checks cursor limits/types", () => {
    const trigger = parseWatch({ ...base, match: "event" });
    const event = (cursor: unknown, value: unknown, state?: WatchState) => evaluateWatch(trigger, state, { cursor, value }, checked);
    const mark = event("a", false);
    expect(mark).toMatchObject({ fire: false, state: { cursor: "a" } });
    expect(event("a", true, mark.state).fire).toBe(false);
    const next = event("b".repeat(4096), true, mark.state);
    expect(next.fire).toBe(true);
    expect(event(next.state.cursor, true, next.state).fire).toBe(false);
    for (const cursor of ["x".repeat(4097), "", 1, null, undefined]) expect(() => event(cursor, false)).toThrow();
    for (const value of ["true", 1, null, undefined]) expect(() => event("a", value)).toThrow();
  });
  it("resets failure metadata while preserving typed transitions across a failed poll", () => {
    for (const match of ["equals", "becomes", "changes"]) {
      const trigger = parseWatch({ ...base, match, ...(match === "changes" ? {} : { equals: 0 }) });
      let previous: WatchState | undefined;
      const fires = [0, 0, "0", false, null, 0, 0].map((value) => {
        const result = evaluateWatch(trigger, previous ? { ...previous, failures: 3, error: "synthetic failure" } : undefined, { value }, checked);
        expect(result.state.failures).toBe(0);
        expect(result.state.error).toBeUndefined();
        previous = result.state;
        return result.fire;
      });
      expect(fires).toEqual([match === "equals", false, match === "changes", match === "changes", match === "changes", true, false]);
    }
  });
});
