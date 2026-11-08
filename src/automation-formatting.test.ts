import type { LocalizationReader } from "@jmfederico/pi-web/plugin-api";
import { describe, expect, it, vi } from "vitest";
import { AutomationFormatting } from "./browser/automation-formatting.js";

function localization() {
  const preferences = { language: "en", formatLocale: "de-DE", timeZone: "America/New_York", hourCycle: "h23" } as const;
  return {
    preferences, language: "en", direction: "ltr", ready: Promise.resolve(), subscribe: () => () => undefined,
    number: vi.fn<LocalizationReader["number"]>((value, options) => new Intl.NumberFormat(preferences.formatLocale, options).format(value)),
    date: vi.fn<LocalizationReader["date"]>((value, options) => new Intl.DateTimeFormat(preferences.formatLocale, { timeZone: preferences.timeZone, hourCycle: preferences.hourCycle, ...options }).format(value)),
    time: () => "unused", relativeTime: () => "unused", list: () => "unused",
  } satisfies LocalizationReader;
}

describe("Automation regional presentation", () => {
  it("delegates dates and USD costs to the host, independently of interface language", () => {
    const host = localization();
    const format = new AutomationFormatting(host);
    expect(format.date("2026-01-01T00:00:00Z")).toBe("31.12.2025, 19:00:00");
    expect(format.cost(1234567890)).toBe("1.234,5679 $");
    expect(host.number).toHaveBeenCalledWith(1234.56789, expect.objectContaining({ currency: "USD", minimumFractionDigits: 4, maximumFractionDigits: 4 }));
    expect(format.trigger({ type: "once", at: "2026-01-01T00:00:00Z" })).toBe("Once at 31.12.2025, 19:00:00");
    expect(format.usage({ scope: "assistant_messages", quality: "partial", tokens: { total: 12345, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, capturedAt: "", estimatedCostMicros: 0 })).toContain("12.345 tokens · 0,0000 $");
  });

  it("reads changed preferences without retaining an old formatter", () => {
    const host = localization();
    const format = new AutomationFormatting(host);
    expect(format.number(1234)).toBe("1.234");
    vi.mocked(host.number).mockImplementation((value, options) => new Intl.NumberFormat("en-US", options).format(value));
    expect(format.number(1234)).toBe("1,234");
    expect(format.cost(1000000)).toBe("$1.0000");
  });

  it("retains older-host fallback and missing/invalid-value behavior", () => {
    const format = new AutomationFormatting();
    expect(format.cost(0)).toBe("$0.0000");
    expect(format.cost(undefined)).toBe("—");
    expect(format.date("invalid")).toBe("invalid");
    expect(format.usage(undefined)).toBe("—");
    expect(format.date("2026-01-01T00:00:00Z")).toBe(new Date("2026-01-01T00:00:00Z").toLocaleString());
  });
});
