import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { observeWatch } from "./server/watch.js";
import type { WatchTrigger } from "./browser/watch.js";

const network = vi.hoisted(() => ({ lookup: vi.fn(), get: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: network.lookup }));
vi.mock("node:https", () => ({ get: network.get }));

const trigger: WatchTrigger = { type: "watch", intervalMs: 60_000, match: "changes", source: { url: "https://example.com/releases", path: ["items", "0", "id"] } };
const check = () => observeWatch(trigger, "/", undefined, AbortSignal.timeout(1000));

function respond(statusCode: number, body: string) {
  network.lookup.mockResolvedValue({ address: "93.184.216.34" });
  network.get.mockImplementationOnce((url: URL, options: { lookup: (name: string, opts: object, callback: (err: null, ip: string, family: number) => void) => void }, handle: (response: Readable) => void) => {
    expect(url.hostname).toBe("example.com");
    const callback = vi.fn();
    options.lookup(url.hostname, {}, callback);
    expect(callback).toHaveBeenCalledWith(null, "93.184.216.34", 4);
    handle(Object.assign(Readable.from([Buffer.from(body)]), { statusCode }));
    return new EventEmitter();
  });
}

describe("HTTPS watches", () => {
  it("pins the public DNS result and selects a nested JSON field", async () => {
    respond(200, '{"items":[{"id":42}]}');
    await expect(check()).resolves.toEqual({ value: 42 });
  });
  it("rejects redirects, unexpected shapes and oversized responses", async () => {
    respond(302, "");
    await expect(check()).rejects.toThrow("Unexpected response");
    respond(200, "{}");
    await expect(check()).rejects.toThrow("Missing JSON field");
    respond(200, "x".repeat(65537));
    await expect(check()).rejects.toThrow("too large");
  });
  it.each(["127.0.0.1", "192.168.10.1", "169.254.169.254", "10.0.0.1", "172.31.0.1", "100.100.100.200"])("does not request %s", async (address) => {
    network.get.mockClear();
    network.lookup.mockResolvedValue({ address });
    await expect(check()).rejects.toThrow("Non-public");
    expect(network.get).not.toHaveBeenCalled();
  });
});
