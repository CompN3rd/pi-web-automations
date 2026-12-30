// @vitest-environment happy-dom

const signalMatcher: unknown = expect.any(AbortSignal);

import type { JsonValue, PluginLocalization, WorkspacePanelContextV5 } from "@jmfederico/pi-web/plugin-api";
import { html, render, svg } from "lit";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "./browser/pi-web-plugin.js";
import { chatRecord } from "./browser/chat-protocol.js";
import { catalogFixture, managementSuccess } from "./browser-test-fixtures.js";

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("standalone Automations browser plugin", () => {
  it("follows regional changes while mounted and releases its subscription on disconnect", async () => {
    let changed: (() => void | Promise<void>) | undefined;
    let region = "initial";
    const release = vi.fn();
    const subscribe = vi.fn<PluginLocalization["subscribe"]>((listener) => { changed = listener; return release; });
    const localization: PluginLocalization = {
      preferences: { language: "en", formatLocale: "de-DE", timeZone: "America/New_York" }, language: "en", direction: "ltr", ready: Promise.resolve(),
      message: (message, description) => ({ message, description }),
      registerMessages: () => { throw new Error("unused"); }, registerCatalog: () => () => undefined, controller: () => ({}),
      subscribe,
      number: (value) => `${region}:${String(value)}`, date: () => `${region}:date`,
      time: () => "unused", relativeTime: () => "unused", list: () => "unused",
    };
    const activation = plugin.activate({ apiVersion: 5, pluginId: "automations", runtimePluginId: "automations", html, svg, localization, signal: new AbortController().signal, lifetimeSignal: new AbortController().signal });
    const panel = activation.contributions.workspacePanels?.[0];
    if (!panel) throw new Error("Expected Automations panel");
    const backend = vi.fn<(operation: string, input: JsonValue) => Promise<JsonValue>>().mockImplementation((operation) => Promise.resolve(operation === "manage" ? managementSuccess : successSnapshot([fixedDefinition({ trigger: { type: "once", at: "2026-01-01T00:00:00Z" } })])));
    const requestRender = vi.fn();
    const context = panelContext(backend, requestRender);
    const container = document.createElement("div"); document.body.append(container);
    try {
      render(panel.render(context), container); await settle(); render(panel.render(context), container);
      expect(container.querySelector(".schedule-summary")?.textContent).toContain("initial:date");
      expect(subscribe).toHaveBeenCalledTimes(1);
      requestRender.mockClear();
      region = "changed";
      await changed?.();
      expect(requestRender).toHaveBeenCalledOnce();
      render(panel.render(context), container);
      expect(container.querySelector(".schedule-summary")?.textContent).toContain("changed:date");
      const edit = [...container.querySelectorAll("button")].find((button) => button.textContent === "Edit");
      edit?.click(); render(panel.render(context), container);
      const input = container.querySelector<HTMLInputElement>('input[type="datetime-local"]');
      expect(input?.closest("label")?.textContent).toContain(`browser time zone: ${Intl.DateTimeFormat().resolvedOptions().timeZone}`);
      // Round-trip the editor's displayed local value after a host-region change.
      input?.dispatchEvent(new Event("input", { bubbles: true }));
      render(panel.render(context), container);
      container.querySelector<HTMLButtonElement>('.automation-editor button[type="submit"]')?.click();
      await settle();
      const savedPatch: unknown = expect.objectContaining({ trigger: { type: "once", at: "2026-01-01T00:00:00.000Z" } });
      expect(backend).toHaveBeenCalledWith("manage", expect.objectContaining({ action: "update", patch: savedPatch }));
    } finally { render(null, container); }
    expect(release).toHaveBeenCalledOnce();
    // Reconnection creates one new subscription, not a retained detached observer.
    render(panel.render(context), container);
    expect(subscribe).toHaveBeenCalledTimes(2);
    render(null, container);
    expect(release).toHaveBeenCalledTimes(2);
  });
  it("renders session links, colored timeline blocks and all-history cost statistics", async () => {
    const activation = plugin.activate({ apiVersion: 5, pluginId: "automations", runtimePluginId: "automations", html, svg, signal: new AbortController().signal, lifetimeSignal: new AbortController().signal });
    const panel = activation.contributions.workspacePanels?.[0];
    if (!panel) throw new Error("Expected Automations panel");
    const backend = vi.fn<(operation: string, input: JsonValue) => Promise<JsonValue>>().mockResolvedValue({
      contractVersion: 1, ok: true, value: {
        definitions: [fixedDefinition()], models: [], thinkingLevels: ["off"],
        defaultTimeoutMs: 600000, minTimeoutMs: 60000, maxTimeoutMs: 86400000, generatedAt: "2026-01-01T00:02:00Z",
        costStatistics: [{ automationId: "created", count: 300, priced: 250, totalMicros: 500000000 }],
        runs: [{ id: "run-1", automationId: "created", automationRevision: 1, automationName: "Fixed job",
          projectId: "project-1", workspaceId: "workspace-1", workspacePath: "/repo", source: "manual",
          scheduledFor: "2026-01-01T00:00:00Z", queuedAt: "2026-01-01T00:00:00Z", startedAt: "2026-01-01T00:00:00Z", completedAt: "2026-01-01T00:01:00Z",
          status: "completed", prompt: "Review", trigger: { type: "manual" }, configuredModel: { mode: "default" }, configuredThinking: { mode: "default" }, timeoutMs: 600000, sessionId: "session & 1",
        }],
      },
    });
    const context = panelContext(backend);
    const container = document.createElement("div"); document.body.append(container);
    try {
      render(panel.render(context), container); await settle(); render(panel.render(context), container);
      const latest = container.querySelector<HTMLAnchorElement>(".definition-card a");
      expect(latest?.textContent).toBe("Open latest session");
      expect(new URL(latest?.href ?? "").searchParams.get("session")).toBe("session & 1");
      expect(container.querySelector(".overview-metrics")?.textContent).toContain("All retained history");
      expect(container.querySelector(".overview-metrics")?.textContent).toContain("$500.0000");
      expect(container.querySelector(".overview-metrics")?.textContent).toContain("$2.0000");
      expect(container.querySelector(".overview-metrics")?.textContent).toContain("250 of 300");
      container.querySelector<HTMLButtonElement>(".activity-link")?.click(); render(panel.render(context), container);
      expect(container.querySelector(".timeline-block")?.getAttribute("aria-label")).toContain("Fixed job · completed");
      expect(container.querySelector(".timeline-block")?.getAttribute("style")).toContain("height:100%");
      expect(container.querySelectorAll(".timeline-lane")).toHaveLength(1);
      expect(container.querySelectorAll(".timeline-tick")).toHaveLength(5);
      expect(container.querySelector(".timeline-heading strong")?.textContent).toBe("Fixed job");
      expect(new URL(container.querySelector<HTMLAnchorElement>("a.timeline-block")?.href ?? "").searchParams.get("session")).toBe("session & 1");
      expect(container.querySelector("tbody a")?.textContent).toBe("Open session");
    } finally { render(null, container); }
  });

  it("prioritizes the exact blocker over recent activity, requires explicit attestation and ignores reconciled unknown history", async () => {
    const at = "2026-01-03T00:01:00Z";
    const blocker = { runId: "outside-preview", sessionId: "session & 2", reason: "execution_unconfirmed", at };
    const history = [{ at, reason: "paused", source: "chat", revision: 1 }];
    let current = fixedDefinition({ diagnostics: { history, blocker } });
    const backend = vi.fn<(operation: string, input: JsonValue) => Promise<JsonValue>>((operation) => {
      if (operation === "manage") {
        current = fixedDefinition({ diagnostics: { history: [{ ...history[0], reason: "reconciled" }] } });
        return Promise.resolve(managementSuccess);
      }
      return Promise.resolve(successSnapshot([current], [{ ...runSummary("old"), status: "unknown", sessionId: "unrelated" }], true));
    });
    const { container, redraw, button } = await mountPanel(backend);
    try {
      expect(container.querySelector(".definition-card .exact-id")?.textContent).toBe("created");
      expect(container.querySelector(".trigger-line .check-warning")?.textContent).toBe("Blocked");
      expect(container.querySelector(".definition-card .status")?.textContent).toBe("Blocked");
      const diagnostics = container.querySelector(".diagnostics");
      expect(diagnostics?.textContent).toContain("outside-preview");
      expect(diagnostics?.textContent).toContain("does not stop work or resume scheduling");
      expect(diagnostics?.textContent).toContain("duplicate");
      expect(diagnostics?.querySelector("li")?.textContent).toContain("Paused by operator · chat");
      expect(diagnostics?.querySelector("time")?.getAttribute("datetime")).toBe(at);
      const link = diagnostics?.querySelector<HTMLAnchorElement>("a");
      expect(Object.fromEntries(new URL(link?.href ?? "").searchParams)).toEqual({ machine: "local", project: "project-1", workspace: "workspace-1", session: blocker.sessionId });
      for (const action of ["Run now / test", "Enable", "Archive", "Delete", "Reconcile"]) expect(button(action).disabled).toBe(true);
      expect(button("Edit").disabled).toBe(false);
      const checkbox = diagnostics?.querySelector<HTMLInputElement>('input[type="checkbox"]');
      if (!checkbox) throw new Error("Missing attestation");
      expect(checkbox.checked).toBe(false);
      checkbox.checked = true; checkbox.dispatchEvent(new Event("change", { bubbles: true })); await redraw();
      expect(backend.mock.calls.some(([op]) => op === "manage")).toBe(false);
      expect(button("Reconcile").disabled).toBe(false);
      button("Reconcile").focus(); button("Reconcile").click(); await redraw(); await redraw();
      expect(document.activeElement).toBe(container.querySelector('[data-detail-tab="overview"]'));
      expect(backend).toHaveBeenCalledWith("manage", { action: "reconcile", automationId: "created", expectedRevision: 1, runId: blocker.runId, confirmStopped: true });
      expect(container.querySelector(".definition-card .status")?.textContent).toBe("Paused");
      expect(container.querySelector(".diagnostics")?.textContent).toContain("Operator confirmed work stopped");
      expect(container.querySelector(".diagnostics input")).toBeNull();
      expect(button("Delete").disabled).toBe(false);
      expect(button("Enable").disabled).toBe(false);
      current = fixedDefinition({ enabled: true, diagnostics: { history, blocker: { at, runId: "other" } } });
      button("Refresh").click(); await redraw();
      expect(button("Pause").disabled).toBe(false);
      expect(container.querySelector(".diagnostics a")).toBeNull();
      expect(container.querySelector<HTMLInputElement>(".diagnostics input")?.disabled).toBe(true);
      expect(container.textContent).toContain("Pause scheduling before reconciling");
      current = fixedDefinition({ diagnostics: { history, blocker: { ...blocker, ambiguousSession: true } } });
      button("Refresh").click(); await redraw();
      expect(container.querySelector(".diagnostics a")).toBeNull();
      expect(container.textContent).toContain("Conflicting session identities");
      expect(container.querySelector<HTMLInputElement>(".diagnostics input")?.disabled).toBe(true);
      expect(button("Reconcile").disabled).toBe(true);
      current = fixedDefinition({ diagnostics: { history, blocker, activeRunId: "active-outside-preview" } });
      button("Refresh").click(); await redraw();
      expect(container.querySelector(".definition-card .status")?.textContent).toBe("Blocked");
      expect(container.querySelector<HTMLInputElement>(".diagnostics input")?.disabled).toBe(true);
      expect(button("Cancel").disabled).toBe(false);
      button("Cancel").click(); await redraw();
      expect(backend).toHaveBeenCalledWith("manage", { action: "cancel", automationId: "created", runId: "active-outside-preview" });
    } finally { render(null, container); }
  });

  it("keeps one Cancel control when the active run falls below the five Overview rows", async () => {
    const active = { ...runSummary("running-6th"), status: "running" };
    const skipped = Array.from({ length: 5 }, (_, i) => ({ ...runSummary(`skip-${String(i)}`), status: "skipped", queuedAt: "2026-01-02T00:00:00Z" }));
    const current = fixedDefinition({ diagnostics: { history: [], activeRunId: active.id } });
    const backend = vi.fn((operation: string) => Promise.resolve(operation === "manage" ? managementSuccess : successSnapshot([current], [active, ...skipped])));
    const { container, redraw, button } = await mountPanel(backend);
    try {
      expect(container.querySelectorAll(".recent-run")).toHaveLength(5);
      expect(container.querySelector(".diagnostics")?.textContent).toContain(active.id);
      expect(container.querySelector(".recent-run button")).toBeNull();
      button("Cancel").click(); await redraw();
      expect(backend).toHaveBeenCalledWith("manage", { action: "cancel", automationId: "created", runId: active.id });
      skipped.pop();
      button("Refresh").click(); await redraw();
      expect(container.querySelector(".diagnostics button")).toBeNull();
      expect(container.querySelector(".recent-run button")?.textContent).toBe("Cancel");
    } finally { render(null, container); }
  });

  it("clears the off-preview status refresh error after successful polling", async () => {
    let reads = 0;
    const backend = vi.fn<(operation: string, input: JsonValue) => Promise<JsonValue>>((operation) => {
      if (operation === "snapshot") return Promise.resolve(successSnapshot([fixedDefinition()], [], true));
      if (++reads === 2) return Promise.reject(new Error("Status unavailable"));
      return Promise.resolve({ contractVersion: 1, ok: true, value: { runs: [{ ...runSummary("older"), status: reads === 1 ? "running" : "completed" }] } });
    });
    const { container, redraw, button } = await mountPanel(backend);
    try {
      button("Runs").click(); await redraw();
      button("Load older history").click(); await redraw();
      button("Refresh").click(); await redraw();
      expect(container.querySelector(".runs [role=alert]")?.textContent).toContain("Status unavailable");
      expect(container.querySelector(".runs")?.textContent).not.toContain("All retained history loaded");
      button("Refresh").click(); await redraw();
      expect(container.querySelector(".runs [role=alert]")).toBeNull();
      expect(container.querySelector(".runs .run-status")?.textContent).toBe("completed");
      expect(container.querySelector(".runs")?.textContent).toContain("All retained history loaded");
    } finally { render(null, container); }
  });

  it("pages a selected automation absent from the workspace preview, without polluting workspace activity", async () => {
    const backend = vi.fn<(operation: string, input: JsonValue) => Promise<JsonValue>>((operation, input) => {
      if (operation !== "history") return Promise.resolve(successSnapshot([fixedDefinition()], [], true));
      const page = chatRecord(input)["beforeRunId"] === undefined ? { runs: [runSummary("first")], nextBeforeRunId: "first" } : { runs: [runSummary("older")] };
      return Promise.resolve({ contractVersion: 1, ok: true, value: page });
    });
    const { container, redraw, button } = await mountPanel(backend);
    try {
      expect(container.textContent).not.toContain("No runs yet");
      button("Runs").click(); await redraw();
      expect(container.querySelector(".runs")?.textContent).toContain("workspace preview");
      button("Load older history").click(); await redraw();
      expect(backend).toHaveBeenCalledWith("history", { contractVersion: 1, automationId: "created" }, { signal: signalMatcher });
      expect(container.querySelectorAll("tbody tr")).toHaveLength(1);
      button("Load older history").focus(); button("Load older history").click(); await redraw();
      expect(document.activeElement).toBe(container.querySelector('[data-detail-tab="runs"]'));
      expect(backend).toHaveBeenCalledWith("history", { contractVersion: 1, automationId: "created", beforeRunId: "first" }, { signal: signalMatcher });
      expect(container.querySelectorAll("tbody tr")).toHaveLength(2);
      expect(container.textContent).not.toContain("Load older history");
      button("Workspace activity").click(); await redraw();
      expect(container.querySelectorAll("tbody tr")).toHaveLength(0);
      expect(container.textContent).not.toContain("Load older history");
    } finally { render(null, container); }
  });

  it("keeps target IDs visible on errors and allows returning to the current workspace after partial discovery", async () => {
    const backend = vi.fn((operation: string) => operation === "manage" ? Promise.resolve(managementSuccess) : Promise.reject(new Error("Offline")));
    const { container, redraw, button } = await mountPanel(backend, (context) => {
      vi.spyOn(context.catalog.workspaces, "list").mockRejectedValueOnce(new Error("Denied"));
    });
    try {
      expect(container.textContent).toContain("Offline");
      expect([...container.querySelectorAll(".automations-toolbar .exact-id")].map((node) => node.textContent)).toEqual(["project-1", "workspace-1"]);
      button("New automation").click(); await redraw(); await redraw();
      expect(container.textContent).toContain("Partial target list");
      const select = container.querySelector<HTMLSelectElement>(".automation-editor select");
      if (!select) throw new Error("Missing workspace selector");
      expect(select.options.length).toBe(2);
      for (const pair of [["project-empty", "workspace-empty"], ["project-1", "workspace-1"]]) {
        select.value = JSON.stringify(pair);
        select.dispatchEvent(new Event("change", { bubbles: true })); await redraw();
        expect(select.value).toBe(JSON.stringify(pair));
      }
    } finally { render(null, container); }
  });

  it("preserves the live workspace selection when a retry inserts an earlier target and refuses a mismatched submission", async () => {
    const backend = vi.fn<(operation: string, input: JsonValue) => Promise<JsonValue>>((operation) => Promise.resolve(operation === "manage" ? managementSuccess : successSnapshot()));
    const { container, redraw, button } = await mountPanel(backend, (context) => {
      vi.spyOn(context.catalog.projects, "list").mockResolvedValue(["A", "B", "C"].map((id) => ({ id, name: id, path: "/repo" })));
      vi.spyOn(context.catalog.workspaces, "list").mockRejectedValueOnce(new Error("A unavailable")).mockImplementation((id) =>
        Promise.resolve([{ id: `workspace-${id}`, projectId: id, path: "/repo", label: id, isMain: true }]));
    });
    try {
      button("New automation").click(); await redraw(); await redraw();
      const select = container.querySelector<HTMLSelectElement>('select[name="target"]');
      const form = container.querySelector<HTMLFormElement>("form");
      if (!select || !form) throw new Error("Missing editor");
      expect(select.value).toBe(JSON.stringify(["project-1", "workspace-1"]));
      for (const field of form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input[maxlength='120'], textarea")) {
        field.value = "Draft"; field.dispatchEvent(new Event("input", { bubbles: true }));
      }
      for (const id of ["C", "B"]) {
        select.value = JSON.stringify([id, `workspace-${id}`]);
        select.dispatchEvent(new Event("change", { bubbles: true })); await redraw();
      }
      button("Retry discovery").click(); await redraw(); await redraw();
      const chosen = JSON.stringify(["B", "workspace-B"]);
      expect(select.options[1]?.value).toBe(JSON.stringify(["A", "workspace-A"]));
      expect(select.value).toBe(chosen);
      select.value = JSON.stringify(["A", "workspace-A"]);
      form.requestSubmit(); await redraw();
      expect(container.textContent).toContain("Target workspace changed");
      expect(backend.mock.calls.some(([operation]) => operation === "manage")).toBe(false);
      select.value = chosen;
      select.dispatchEvent(new Event("change", { bubbles: true })); await redraw();
      form.requestSubmit(); await redraw();
      expect(backend).toHaveBeenCalledWith("manage", expect.objectContaining({ action: "create", projectId: "B", workspaceId: "workspace-B" }));
    } finally { render(null, container); }
  });

  it("groups days in automation columns and aligns simultaneous runs vertically", async () => {
    const activation = plugin.activate({ apiVersion: 5, pluginId: "automations", runtimePluginId: "automations", html, svg, signal: new AbortController().signal, lifetimeSignal: new AbortController().signal });
    const panel = activation.contributions.workspacePanels?.[0];
    if (!panel) throw new Error("Expected Automations panel");
    const base = {
      automationId: "created", automationRevision: 1, automationName: "Fixed job",
      projectId: "project-1", workspaceId: "workspace-1", workspacePath: "/repo", source: "manual",
      scheduledFor: "2026-01-01T00:00:00Z", queuedAt: "2026-01-01T00:00:00Z",
      status: "completed", prompt: "Review", trigger: { type: "manual" }, configuredModel: { mode: "default" }, configuredThinking: { mode: "default" }, timeoutMs: 600000,
    };
    const later = { startedAt: "2026-01-02T00:00:00Z", completedAt: "2026-01-02T01:00:00Z" };
    const backend = vi.fn<(operation: string, input: JsonValue) => Promise<JsonValue>>().mockResolvedValue({
      contractVersion: 1, ok: true, value: {
        definitions: [], models: [], thinkingLevels: [], defaultTimeoutMs: 600000, minTimeoutMs: 60000, maxTimeoutMs: 86400000, generatedAt: "2026-01-02T01:00:00Z",
        runs: [
          { ...base, id: "later", ...later },
          { ...base, id: "other", automationId: "other", automationName: "Other job", ...later },
          { ...base, id: "first", startedAt: "2026-01-01T00:00:00Z", completedAt: "2026-01-01T01:00:00Z" },
        ],
      },
    });
    const context = panelContext(backend);
    const container = document.createElement("div"); document.body.append(container);
    try {
      render(panel.render(context), container); await settle(); render(panel.render(context), container);
      container.querySelector<HTMLButtonElement>(".activity-link")?.click(); render(panel.render(context), container);
      const lanes = container.querySelectorAll(".timeline-lane");
      expect(lanes).toHaveLength(2);
      expect(lanes[0]?.getAttribute("aria-label")).toBe("Fixed job");
      expect(lanes[0]?.querySelectorAll(".timeline-block")).toHaveLength(2);
      expect(lanes[1]?.querySelectorAll(".timeline-block")).toHaveLength(1);
      const fixedBlocks = lanes[0]?.querySelectorAll<HTMLElement>(".timeline-block");
      const otherBlock = lanes[1]?.querySelector<HTMLElement>(".timeline-block");
      expect(fixedBlocks?.[0]?.style.top).toBe("0%");
      expect(fixedBlocks?.[1]?.style.top).toBe(otherBlock?.style.top);
      expect(fixedBlocks?.[1]?.style.height).toBe(otherBlock?.style.height);
      expect(fixedBlocks?.[1]?.getAttribute("tabindex")).toBe("0");
      expect(container.querySelector(".timeline-time-heading")?.textContent).toBe("Time ↓");
    } finally { render(null, container); }
  });

  it("groups selection, configuration and archived lifecycle controls in one detail view", async () => {
    const activation = plugin.activate({ apiVersion: 5, pluginId: "automations", runtimePluginId: "automations", html, svg, signal: new AbortController().signal, lifetimeSignal: new AbortController().signal });
    const panel = activation.contributions.workspacePanels?.[0];
    if (!panel) throw new Error("Expected Automations panel");
    let definitions = [fixedDefinition(), fixedDefinition({ id: "second", name: "Second job", prompt: "Second prompt" }), fixedDefinition({ id: "archived", name: "Old job", revision: 2, archivedAt: "2026-01-02T00:00:00Z" })];
    const backend = vi.fn<(operation: string, input: JsonValue) => Promise<JsonValue>>().mockImplementation((operation, input) => {
      if (operation === "manage") {
        const action = chatRecord(input)["action"];
        if (action === "archive") definitions = [fixedDefinition({ revision: 2, archivedAt: "2026-01-02T00:00:00Z" }), ...definitions.slice(1)];
        if (action === "restore") definitions = [fixedDefinition({ revision: 3 }), ...definitions.slice(1)];
        return Promise.resolve(managementSuccess);
      }
      return Promise.resolve(successSnapshot(definitions));
    });
    const context = panelContext(backend);
    const container = document.createElement("div"); document.body.append(container);
    const redraw = async () => { await settle(); render(panel.render(context), container); };
    const click = async (label: string) => {
      const button = [...container.querySelectorAll("button")].find((item) => item.textContent.trim() === label);
      if (!button) throw new Error(`Missing ${label}`);
      button.click(); await redraw();
    };
    try {
      await redraw(); await redraw();
      expect(container.querySelectorAll(".automation-list-item")).toHaveLength(2);
      expect(container.querySelectorAll(".definition-card")).toHaveLength(1);
      expect(container.querySelector(".definition-card h3")?.textContent).toBe("Fixed job");
      await click("Configuration");
      expect(container.querySelector(".configuration pre")?.textContent).toBe("Review");
      container.querySelectorAll<HTMLButtonElement>(".automation-list-item")[1]?.click(); await redraw();
      expect(container.querySelector(".configuration pre")?.textContent).toBe("Second prompt");
      container.querySelectorAll<HTMLButtonElement>(".automation-list-item")[0]?.click(); await redraw();
      await click("Archive");
      expect(backend.mock.calls.filter(([operation]) => operation === "manage")).toHaveLength(0);
      expect(container.querySelector(".lifecycle-confirmation")?.textContent).toContain("Sessions remain saved");
      const checkbox = container.querySelector<HTMLInputElement>('.lifecycle-confirmation input[type="checkbox"]');
      expect(checkbox?.checked).toBe(false);
      expect(checkbox?.closest("label")?.textContent).toContain("Also archive this automation’s sessions");
      if (!checkbox) throw new Error("Missing archive checkbox");
      checkbox.checked = true; checkbox.dispatchEvent(new Event("change", { bubbles: true })); await redraw();
      await click("Cancel");
      expect(container.querySelector(".lifecycle-confirmation")).toBeNull();
      await click("Archive");
      expect(container.querySelector<HTMLInputElement>('.lifecycle-confirmation input[type="checkbox"]')?.checked).toBe(false);
      await click("Cancel");
      await click("Archive"); await click("Confirm archive");
      expect(backend).toHaveBeenCalledWith("manage", { action: "archive", automationId: "created", expectedRevision: 1 });
      expect(container.querySelectorAll(".automation-list-item")).toHaveLength(1);
      await click("Archived · 2");
      expect(container.querySelectorAll(".automation-list-item")).toHaveLength(2);
      expect(container.querySelector(".definition-card h3")?.textContent).toBe("Fixed job");
      expect([...container.querySelectorAll(".definition-actions button")].map((button) => button.textContent.trim())).toEqual(["Restore paused", "Archive sessions / retry", "Delete"]);
      await click("Restore paused");
      expect(backend).toHaveBeenCalledWith("manage", { action: "restore", automationId: "created", expectedRevision: 2 });
      await click("Current · 2");
      await click("Delete");
      expect(container.querySelector(".lifecycle-confirmation")?.textContent).toContain("cannot be undone");
      await click("Confirm delete");
      expect(backend).toHaveBeenCalledWith("manage", { action: "delete", automationId: "created", expectedRevision: 3 });
    } finally { render(null, container); }
  });

  it("one checked confirmation automatically archives multiple sessions and displays aggregate outcomes in Archived", async () => {
    const activation = plugin.activate({ apiVersion: 5, pluginId: "automations", runtimePluginId: "automations", html, svg, signal: new AbortController().signal, lifetimeSignal: new AbortController().signal });
    const panel = activation.contributions.workspacePanels?.[0]; if (!panel) throw new Error("Missing panel");
    let definition = fixedDefinition();
    let batches = 0;
    const backend = vi.fn<(operation: string, input: JsonValue) => Promise<JsonValue>>((operation) => {
      if (operation !== "manage") return Promise.resolve(successSnapshot([definition]));
      batches++;
      definition = fixedDefinition({ revision: 2, archivedAt: "2026-01-02T00:00:00Z" });
      return Promise.resolve({ ...managementSuccess, automationId: "created", definition, sessionArchive: batches === 1
        ? { results: [{ sessionId: "session-A", status: "archived" }, { sessionId: "exact-session-full", status: "uncertain", detail: "Reply lost" }], traversalComplete: false, continuationAfter: "exact-session-full" }
        : { results: [{ sessionId: "session-B", status: "archived" }, { sessionId: "session-C", status: "failed", detail: "Missing" }], traversalComplete: true } });
    });
    const context = panelContext(backend); const container = document.createElement("div"); document.body.append(container);
    const redraw = async () => { await settle(); render(panel.render(context), container); };
    const click = async (text: string) => {
      const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent.trim() === text);
      if (!button) throw new Error(`Missing ${text}`); button.click(); await redraw();
    };
    try {
      await redraw(); await redraw(); await click("Archive");
      const checkbox = container.querySelector<HTMLInputElement>('.lifecycle-confirmation input[type="checkbox"]');
      if (!checkbox) throw new Error("Missing checkbox");
      checkbox.checked = true; checkbox.dispatchEvent(new Event("change", { bubbles: true })); await redraw();
      await click("Confirm archive"); await redraw(); await redraw();
      expect(backend).toHaveBeenCalledWith("manage", { action: "archive", automationId: "created", expectedRevision: 1, archiveSessions: true }, { signal: signalMatcher });
      expect(container.querySelector('[aria-label="Session archive batch results"]')?.textContent).toContain("exact-session-full: uncertain — Reply lost");
      expect(container.querySelector(".definition-card h3")?.textContent).toBe("Fixed job");
      expect(container.textContent).toContain("4 recorded session outcomes · 2 confirmed archived · 0 skipped · 2 need attention");
      expect(container.textContent).not.toContain("Continue remaining sessions");
      expect(batches).toBe(2);
      await click("Archive sessions / retry");
      expect(container.querySelector<HTMLInputElement>('.lifecycle-confirmation input[type="checkbox"]')?.checked).toBe(false);
    } finally { render(null, container); }
  });

  it.each([1, 2])("keeps lost batch %i uncertainty visible after successful snapshot refresh until explicit reconciliation", async (lostBatch) => {
    const activation = plugin.activate({ apiVersion: 5, pluginId: "automations", runtimePluginId: "automations", html, svg, signal: new AbortController().signal, lifetimeSignal: new AbortController().signal });
    const panel = activation.contributions.workspacePanels?.[0]; if (!panel) throw new Error("Missing panel");
    let definition = fixedDefinition();
    let batches = 0;
    let reconciling = false;
    const archivedSessions = new Set<string>();
    const backend = vi.fn<(operation: string, input: JsonValue) => Promise<JsonValue>>((operation) => {
      if (operation !== "manage") return Promise.resolve(successSnapshot([definition]));
      batches++;
      definition = fixedDefinition({ revision: 2, archivedAt: "2026-01-02T00:00:00Z" });
      if (reconciling) return Promise.resolve({ ...managementSuccess, automationId: "created", definition,
        sessionArchive: { results: [...archivedSessions].map((sessionId) => ({ sessionId, status: "already-archived" })), traversalComplete: true } });
      const sessionId = batches === 1 ? "session-A" : "session-B";
      archivedSessions.add(sessionId);
      if (batches === lostBatch) return Promise.reject(new Error("Reply lost after host admission"));
      return Promise.resolve({ ...managementSuccess, automationId: "created", definition,
        sessionArchive: { results: [{ sessionId, status: "archived" }], traversalComplete: false, continuationAfter: sessionId } });
    });
    const context = panelContext(backend); const container = document.createElement("div"); document.body.append(container);
    const redraw = async () => { await settle(); render(panel.render(context), container); };
    const click = async (text: string) => {
      const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent.trim() === text);
      if (!button) throw new Error(`Missing ${text}`); button.click(); await redraw();
    };
    try {
      await redraw(); await redraw(); await click("Archive");
      const checkbox = container.querySelector<HTMLInputElement>('.lifecycle-confirmation input[type="checkbox"]');
      if (!checkbox) throw new Error("Missing checkbox");
      checkbox.checked = true; checkbox.dispatchEvent(new Event("change", { bubbles: true })); await redraw();
      await click("Confirm archive");
      for (let index = 0; index < 8; index++) await redraw();
      expect(archivedSessions.size).toBe(lostBatch);
      await panel.onInvalidate?.(context); await redraw();
      expect(container.querySelector(".message.error")).toBeNull();
      const results = container.querySelector('[aria-label="Session archive batch results"]');
      expect(results?.textContent).toContain("outcomes are unconfirmed");
      expect(results?.textContent).toContain("Sessions in the unconfirmed batch may already be archived");
      expect(results?.textContent).not.toContain("remaining sessions were not attempted");
      if (lostBatch === 2) expect(results?.textContent).toContain("session-A: archived");
      expect(batches).toBe(lostBatch);
      reconciling = true;
      await click("Continue remaining sessions");
      for (let index = 0; index < 8; index++) await redraw();
      expect(container.querySelector('[aria-label="Session archive batch results"]')?.textContent).not.toContain("outcomes are unconfirmed");
      expect(container.textContent).toContain("Traversal finished");
      expect(batches).toBe(lostBatch + 1);
    } finally { render(null, container); }
  });

  it("keeps the initially displayed automation selected after rename and refresh reordering", async () => {
    const activation = plugin.activate({ apiVersion: 5, pluginId: "automations", runtimePluginId: "automations", html, svg, signal: new AbortController().signal, lifetimeSignal: new AbortController().signal });
    const panel = activation.contributions.workspacePanels?.[0];
    if (!panel) throw new Error("Expected Automations panel");
    let definitions = [fixedDefinition({ name: "A job" }), fixedDefinition({ id: "second", name: "B job" })];
    const backend = vi.fn<(operation: string, input: JsonValue) => Promise<JsonValue>>().mockImplementation((operation, input) => {
      if (operation === "manage") {
        if (chatRecord(input)["action"] === "update") definitions = [fixedDefinition({ id: "second", name: "B job" }), fixedDefinition({ name: "Z job", revision: 2 })];
        return Promise.resolve(managementSuccess);
      }
      return Promise.resolve(successSnapshot(definitions));
    });
    const context = panelContext(backend);
    const container = document.createElement("div"); document.body.append(container);
    const redraw = async () => { await settle(); render(panel.render(context), container); };
    try {
      await redraw(); await redraw();
      expect(container.querySelector(".definition-card h3")?.textContent).toBe("A job");
      [...container.querySelectorAll("button")].find((button) => button.textContent.trim() === "Edit")?.click(); await redraw();
      const name = [...container.querySelectorAll("label")].find((label) => label.textContent.trim().startsWith("Name"))?.querySelector("input");
      if (!name) throw new Error("Missing Name input");
      name.value = "Z job"; name.dispatchEvent(new Event("input", { bubbles: true }));
      container.querySelector<HTMLFormElement>("form")?.requestSubmit(); await redraw();
      expect(container.querySelector(".definition-card h3")?.textContent).toBe("Z job");
      expect(container.querySelector('.automation-list-item[aria-current="true"] strong')?.textContent).toBe("Z job");
      definitions = [fixedDefinition({ id: "earlier", name: "A new job" }), ...definitions];
      [...container.querySelectorAll("button")].find((button) => button.textContent.trim() === "Refresh")?.click(); await redraw();
      expect(container.querySelector(".definition-card h3")?.textContent).toBe("Z job");
      [...container.querySelectorAll("button")].find((button) => button.textContent.trim() === "Run now / test")?.click(); await redraw();
      expect(backend).toHaveBeenCalledWith("manage", { action: "run", automationId: "created", expectedRevision: 2 });
    } finally { render(null, container); }
  });

  it("preserves a keyboard focus anchor after opening history and cancelling confirmations", async () => {
    const activation = plugin.activate({ apiVersion: 5, pluginId: "automations", runtimePluginId: "automations", html, svg, signal: new AbortController().signal, lifetimeSignal: new AbortController().signal });
    const panel = activation.contributions.workspacePanels?.[0];
    if (!panel) throw new Error("Expected Automations panel");
    const backend = vi.fn<(operation: string, input: JsonValue) => Promise<JsonValue>>().mockResolvedValue(successSnapshot([fixedDefinition()]));
    const context = panelContext(backend);
    const container = document.createElement("div"); document.body.append(container);
    const redraw = async () => { await settle(); render(panel.render(context), container); };
    try {
      await redraw(); await redraw();
      const history = [...container.querySelectorAll("button")].find((button) => button.textContent.trim() === "View run history");
      if (!history) throw new Error("Missing history button");
      history.focus(); history.click(); await redraw();
      expect(container.contains(history)).toBe(false);
      expect(document.activeElement).toBe(container.querySelector('[data-detail-tab="runs"]'));
      expect(document.activeElement?.getAttribute("aria-pressed")).toBe("true");
      expect(container.textContent).not.toContain("Load older history");
      for (const action of ["archive", "delete"]) {
        const opener = container.querySelector<HTMLButtonElement>(`[data-lifecycle-action="${action}"]`);
        if (!opener) throw new Error("Missing lifecycle button");
        opener.focus(); opener.click(); await redraw();
        const cancel = [...container.querySelectorAll<HTMLButtonElement>(".lifecycle-confirmation button")].find((button) => button.textContent.trim() === "Cancel");
        if (!cancel) throw new Error("Missing confirmation Cancel");
        cancel.focus(); cancel.click(); await redraw();
        expect(container.querySelector(".lifecycle-confirmation")).toBeNull();
        expect(document.activeElement).toBe(opener);
      }
      for (const action of ["archive", "delete"]) {
        backend.mockResolvedValue(successSnapshot([fixedDefinition()]));
        [...container.querySelectorAll("button")].find((button) => button.textContent.trim() === "Refresh")?.click(); await redraw();
        container.querySelector<HTMLButtonElement>(`[data-lifecycle-action="${action}"]`)?.click(); await redraw();
        backend.mockResolvedValue(successSnapshot([fixedDefinition()], [{
          id: "active", automationId: "created", automationRevision: 1, automationName: "Fixed job",
          projectId: "project-1", workspaceId: "workspace-1", workspacePath: "/repo", source: "manual",
          scheduledFor: "2026-01-01T00:00:00Z", queuedAt: "2026-01-01T00:00:00Z",
          status: "running", prompt: "Review", trigger: { type: "manual" }, configuredModel: { mode: "default" }, configuredThinking: { mode: "default" }, timeoutMs: 600000,
        }]));
        [...container.querySelectorAll("button")].find((button) => button.textContent.trim() === "Refresh")?.click(); await redraw();
        expect(container.querySelector<HTMLButtonElement>(`[data-lifecycle-action="${action}"]`)?.disabled).toBe(true);
        const cancel = [...container.querySelectorAll<HTMLButtonElement>(".lifecycle-confirmation button")].find((button) => button.textContent.trim() === "Cancel");
        if (!cancel) throw new Error("Missing confirmation Cancel after refresh");
        cancel.focus(); cancel.click(); await redraw();
        expect(container.querySelector(".lifecycle-confirmation")).toBeNull();
        expect(document.activeElement).toBe(container.querySelector('[data-detail-tab="runs"]'));
      }
      expect(backend.mock.calls.filter(([operation]) => operation === "manage")).toHaveLength(0);
    } finally { render(null, container); }
  });

  it("saves manually entered fixed model identifiers without resetting fixed thinking", async () => {
    const activation = plugin.activate({ apiVersion: 5, pluginId: "automations", runtimePluginId: "automations", html, svg, signal: new AbortController().signal, lifetimeSignal: new AbortController().signal });
    const panel = activation.contributions.workspacePanels?.[0];
    if (!panel) throw new Error("Expected Automations panel");
    const backend = vi.fn<(operation: string, input: JsonValue) => Promise<JsonValue>>().mockImplementation((operation) => Promise.resolve(operation === "manage" ? managementSuccess : successSnapshot()));
    const context = panelContext(backend);
    const container = document.createElement("div"); document.body.append(container);
    const redraw = async () => { await settle(); render(panel.render(context), container); };
    const change = async (label: string, value: string) => {
      const field = [...container.querySelectorAll("label")].find((item) => item.textContent.trim().startsWith(label))?.querySelector("input,textarea,select");
      if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement)) throw new Error(`Missing field: ${label}`);
      field.value = value;
      field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
      await redraw();
    };
    try {
      await redraw(); await redraw();
      [...container.querySelectorAll("button")].find((button) => button.textContent.trim() === "New automation")?.click();
      await redraw(); await redraw();
      await change("Target workspace", JSON.stringify(["project-empty", "workspace-empty"]));
      await change("Name", "Fixed job"); await change("Prompt", "Review");
      await change("Thinking", "fixed:high"); await change("Model policy", "fixed");
      await change("Provider", "evaluation"); await change("Model id", "fixed");
      const thinking = [...container.querySelectorAll("label")].find((label) => label.textContent.trim().startsWith("Thinking"))?.querySelector("select");
      expect(thinking?.value).toBe("fixed:high");
      container.querySelector<HTMLFormElement>("form")?.requestSubmit();
      await redraw();
      const submitted = backend.mock.calls.find(([operation]) => operation === "manage")?.[1];
      expect(submitted).toMatchObject({
        action: "create", projectId: "project-empty", workspaceId: "workspace-empty",
        draft: { name: "Fixed job", prompt: "Review", model: { mode: "fixed", provider: "evaluation", id: "fixed" }, thinking: { mode: "fixed", level: "high" } },
      });
    } finally { render(null, container); }
  });
  it("marks saved fixed thinking as selected when mounting an existing definition editor", async () => {
    const activation = plugin.activate({ apiVersion: 5, pluginId: "automations", runtimePluginId: "automations", html, svg, signal: new AbortController().signal, lifetimeSignal: new AbortController().signal });
    const panel = activation.contributions.workspacePanels?.[0];
    if (!panel) throw new Error("Expected Automations panel");
    const backend = vi.fn<(operation: string, input: JsonValue) => Promise<JsonValue>>().mockResolvedValue(successSnapshot([fixedDefinition()]));
    const context = panelContext(backend);
    const container = document.createElement("div"); document.body.append(container);
    try {
      render(panel.render(context), container); await settle(); render(panel.render(context), container);
      const edit = [...container.querySelectorAll("button")].find((button) => button.textContent.trim() === "Edit");
      if (!edit) throw new Error("Expected saved definition Edit button");
      edit.click(); render(panel.render(context), container);
      const thinking = [...container.querySelectorAll("label")].find((label) => label.textContent.trim().startsWith("Thinking"))?.querySelector("select");
      // happy-dom mis-selects late-inserted options even for plain HTML with
      // `selected`. Assert native initial-selection markup here; the isolated
      // real-browser smoke also checks the live select.value after reopening.
      const selected = thinking?.querySelectorAll<HTMLOptionElement>("option[selected]");
      expect(selected?.length).toBe(1);
      expect(selected?.[0]?.value).toBe("fixed:high");
    } finally { render(null, container); }
  });
  it("filters by trigger and distinguishes a consumed watch from pause or failure without relying on loaded runs", async () => {
    const panel = plugin.activate({ apiVersion: 5, pluginId: "automations", runtimePluginId: "automations", html, svg, signal: new AbortController().signal, lifetimeSignal: new AbortController().signal }).contributions.workspacePanels?.[0];
    if (!panel) throw new Error("Expected Automations panel");
    const trigger = { type: "watch", intervalMs: 60000, match: "becomes", equals: true, source: { url: "https://example.com/status", path: ["ready"] } };
    const checkedAt = "2026-03-14T09:00:00Z";
    const backend = vi.fn<(operation: string, input: JsonValue) => Promise<JsonValue>>().mockResolvedValue(successSnapshot([
      fixedDefinition(), fixedDefinition({ id: "daily", trigger: { type: "interval", intervalMs: 60000 } }),
      fixedDefinition({ id: "done", name: "All ready", trigger, watchState: { checkedAt, failures: 0, triggeredAt: checkedAt } }),
      fixedDefinition({ id: "paused", trigger, watchState: { checkedAt, failures: 0 } }),
      fixedDefinition({ id: "broken", enabled: true, trigger, watchState: { checkedAt, failures: 1, error: "Timeout" } }),
    ]));
    const context = panelContext(backend);
    const container = document.createElement("div"); document.body.append(container);
    const draw = () => { render(panel.render(context), container); };
    const click = (label: string) => {
      const button = [...container.querySelectorAll("button")].find((item) => item.textContent.trim() === label);
      if (!button) throw new Error(`Missing ${label}`);
      button.click(); draw();
    };
    try {
      draw(); await settle(); draw();
      click("Watches");
      expect([...container.querySelectorAll(".trigger-line > span:last-child")].map((item) => item.textContent)).toEqual(["Triggered", "Paused", "Check failed"]);
      expect(container.querySelector(".definition-card .status")?.textContent).toBe("Triggered");
      expect(container.querySelector(".watch-summary")?.textContent).toContain("Action queued");
      click("Configuration");
      expect(container.querySelector(".watch-settings")?.textContent).toContain("The value changes to true");
      expect(container.querySelector(".watch-settings")?.textContent).toContain("https://example.com/status");
      expect(container.querySelectorAll(".configuration pre")).toHaveLength(1);
      click("Scheduled");
      expect(container.querySelectorAll(".automation-list-item")).toHaveLength(1);
      expect(container.querySelector(".trigger-badge")?.textContent).toBe("Scheduled");
      click("Archived · 0");
      expect(container.textContent).toContain("No matching automations");
      expect(container.querySelector(".definition-card")).toBeNull();
    } finally { render(null, container); }
  });

  it("restores scoped links and history without replaying actions or selecting a substitute", async () => {
    const panel = plugin.activate({ apiVersion: 5, pluginId: "automations", runtimePluginId: "automations", html, svg, signal: new AbortController().signal, lifetimeSignal: new AbortController().signal }).contributions.workspacePanels?.[0];
    if (!panel) throw new Error("Expected Automations panel");
    const backend = vi.fn<(operation: string, input: JsonValue) => Promise<JsonValue>>().mockResolvedValue(successSnapshot([
      fixedDefinition(), fixedDefinition({ id: "old", name: "Old job", archivedAt: "2026-01-02T00:00:00Z" }),
    ]));
    const context = panelContext(backend);
    const container = document.createElement("div"); document.body.append(container);
    const patch = vi.fn();
    const set = vi.fn();
    function visit(query: Record<string, string | string[]>) {
      const navigation = { version: 1 as const, contributionId: "automations.workspace.automations", query, patch, set };
      if (panel) render(panel.render({ ...context, navigation }), container);
    }
    const link = { automation: "old", tab: "configuration" };
    try {
      visit(link); await settle(); visit(link);
      expect(container.querySelector(".definition-card h3")?.textContent).toContain("Old job");
      expect(container.querySelector(".configuration pre")?.textContent).toBe("Review");
      expect(patch).not.toHaveBeenCalled();
      container.querySelector<HTMLButtonElement>('[data-lifecycle-action="delete"]')?.click(); visit(link);
      expect(container.querySelector(".lifecycle-confirmation")).not.toBeNull();
      container.querySelector<HTMLButtonElement>(".activity-link")?.click();
      expect(patch).toHaveBeenCalledExactlyOnceWith({ automation: null, view: "archived", tab: "activity" });
      visit({ view: "archived", tab: "activity" });
      expect(container.textContent).toContain("Recent runs");
      visit(link);
      expect(container.querySelector(".lifecycle-confirmation")).toBeNull();
      expect(container.querySelector(".configuration pre")?.textContent).toBe("Review");
      for (const automation of ["gone", ["created", "old"]]) {
        visit({ automation });
        expect(container.textContent).toContain("Linked automation unavailable");
        expect(container.querySelector(".definition-actions")).toBeNull();
      }
      visit({});
      expect(container.querySelector(".definition-card h3")?.textContent).toContain("Fixed job");
      container.querySelector<HTMLButtonElement>(".automation-list-item")?.click();
      expect(patch).toHaveBeenLastCalledWith({ automation: "created", view: null, tab: null });
      expect(set).not.toHaveBeenCalled();
      expect(backend).toHaveBeenCalledExactlyOnceWith("snapshot", { contractVersion: 1, compact: true }, { signal: signalMatcher });
    } finally { render(null, container); }
  });
  it("shows its workspace panel only with a paired backend and requests host renders", async () => {
    const contributions = (plugin.activate({ apiVersion: 5, pluginId: "automations", runtimePluginId: "automations", html, svg, signal: new AbortController().signal, lifetimeSignal: new AbortController().signal })).contributions;
    const panel = contributions.workspacePanels?.[0];
    if (panel === undefined) throw new Error("Expected Automations panel");
    const backend = vi.fn<(operation: string, input: JsonValue) => Promise<JsonValue>>().mockResolvedValue(successSnapshot());
    const requestRender = vi.fn();
    const paired = panelContext(backend, requestRender);
    const unpaired = panelContext(undefined);

    expect(panel.id).toBe("workspace.automations");
    expect(panel.visible?.(paired)).toBe(true);
    expect(panel.visible?.(unpaired)).toBe(false);

    const container = document.createElement("div");
    document.body.append(container);
    render(panel.render(paired), container);
    await settle();
    render(panel.render(paired), container);

    expect(backend).toHaveBeenCalledWith("snapshot", { contractVersion: 1, compact: true }, { signal: signalMatcher });
    expect(requestRender).toHaveBeenCalled();
    expect(container.textContent).toContain("Automations");
    expect(container.textContent).toContain("No current automations");
    expect([...container.querySelectorAll(".automations-toolbar .exact-id")].map((node) => node.textContent)).toEqual(["project-1", "workspace-1"]);
    container.querySelector<HTMLButtonElement>(".activity-link")?.click(); render(panel.render(paired), container);
    expect(container.textContent).toContain("Recent runs");
    expect(container.querySelectorAll("button").length).toBeGreaterThan(0);

    render(null, container);
  });
});

async function mountPanel(request: (operation: string, input: JsonValue) => Promise<JsonValue>, configure?: (context: WorkspacePanelContextV5) => void) {
  const panel = plugin.activate({ apiVersion: 5, pluginId: "automations", runtimePluginId: "automations", html, svg, signal: new AbortController().signal, lifetimeSignal: new AbortController().signal }).contributions.workspacePanels?.[0];
  if (!panel) throw new Error("Expected Automations panel");
  const context = panelContext(request);
  configure?.(context);
  const container = document.createElement("div"); document.body.append(container);
  const redraw = async () => { await settle(); render(panel.render(context), container); };
  const button = (label: string) => {
    const match = [...container.querySelectorAll("button")].find((item) => item.textContent.trim() === label);
    if (!match) throw new Error(`Missing ${label}`);
    return match;
  };
  await redraw(); await redraw();
  return { container, redraw, button };
}

function runSummary(id: string) {
  return { id, automationId: "created", automationRevision: 1, automationName: "Fixed job",
    projectId: "project-1", workspaceId: "workspace-1", workspacePath: "/repo", source: "manual",
    scheduledFor: "2026-01-01T00:00:00Z", queuedAt: "2026-01-01T00:00:00Z", status: "completed",
    configuredModel: { mode: "default" }, configuredThinking: { mode: "default" }, timeoutMs: 600000 };
}

function panelContext(request: ((operation: string, input: JsonValue) => Promise<JsonValue>) | undefined, requestRender = vi.fn()): WorkspacePanelContextV5 {
  const unused = (): Promise<never> => Promise.reject(new Error("not used"));
  return {
    navigate: vi.fn(() => Promise.resolve()),
    machine: { id: "local", name: "Local", kind: "local" },
    workspace: { id: "workspace-1", projectId: "project-1", path: "/repo", label: "main", isMain: true },
    files: { readFile: unused, listFiles: unused, writeFile: unused, deleteFile: unused, moveFile: unused },
    catalog: catalogFixture(),
    ...(request === undefined ? {} : { peer: { request }, backend: { machineId: "local", forScope: () => ({ request }) } }),
    host: { requestRender },
    prompt: { insertText() { return undefined; }, getText: () => "", getSelection: () => null },
    terminal: { open() { return undefined; }, runCommand: unused },
  };
}

function fixedDefinition(patch: Record<string, JsonValue> = {}): JsonValue {
  return {
    id: "created", projectId: "project-1", workspaceId: "workspace-1", workspacePath: "/repo",
    name: "Fixed job", prompt: "Review", enabled: false, revision: 1,
    model: { mode: "fixed", provider: "evaluation", id: "fixed" }, thinking: { mode: "fixed", level: "high" },
    trigger: { type: "manual" }, timeoutMs: 600_000, abortGraceMs: 15_000,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    ...patch,
  };
}

function successSnapshot(definitions: JsonValue[] = [], runs: JsonValue[] = [], historyTruncated?: boolean): JsonValue {
  return {
    contractVersion: 1,
    ok: true,
    value: {
      definitions, runs, ...(historyTruncated === undefined ? {} : { historyTruncated }), models: [], thinkingLevels: ["off", "low", "medium", "high"],
      defaultTimeoutMs: 600_000, minTimeoutMs: 60_000, maxTimeoutMs: 86_400_000, generatedAt: "2026-01-01T00:00:00.000Z",
    },
  };
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 8; turn++) await Promise.resolve();
}
