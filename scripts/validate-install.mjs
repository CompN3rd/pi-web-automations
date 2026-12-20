import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const npmCli = process.env["npm_execpath"];
if (!npmCli) throw new Error("Run this validator through npm");
const directory = await mkdtemp(join(tmpdir(), "pi-web-automations-install-"));
function npm(...args) {
  // npm run forwards user allow-scripts as a project-scoped config variable;
  // nested installs reject that form. Let the nested npm read normal user config.
  const { npm_config_allow_scripts: _inheritedAllowScripts, ...env } = process.env;
  const result = spawnSync(process.execPath, [npmCli, ...args], { encoding: "utf8", maxBuffer: 10 * 1024 * 1024, env });
  if (result.status !== 0) throw new Error(`npm ${args[0]} failed: ${result.stderr || result.stdout || String(result.error)}`);
  return result.stdout;
}
try {
  const reports = JSON.parse(npm("pack", "--ignore-scripts", "--json", "--pack-destination", directory));
  if (!Array.isArray(reports) || reports.length !== 1 || typeof reports[0]?.filename !== "string") throw new Error("Unexpected npm pack report");
  // Match Pi's managed npm installer: host peers are not auto-installed.
  npm("install", "--prefix", directory, "--omit=dev", "--legacy-peer-deps", "--ignore-scripts", "--no-audit", "--no-fund", join(directory, reports[0].filename));
  for (const peer of ["@jmfederico/pi-web", "@earendil-works/pi-coding-agent"]) {
    if (existsSync(join(directory, "node_modules", peer))) throw new Error(`Managed-install fixture unexpectedly contains host peer ${peer}`);
  }
  const root = resolve(directory, "node_modules/@compn3rd/pi-web-automations");
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const plugin = (await import(pathToFileURL(join(root, manifest.piWeb.plugins[0].serverModule)).href)).default;
  const companion = (await import(pathToFileURL(join(root, manifest.pi.extensions[0])).href)).default;
  if (plugin.apiVersion !== 5 || plugin.name !== "Automations" || typeof companion !== "function") throw new Error("Packaged plugin/companion entries failed to load");
  // Both installed entry points must be the exact bundles exercised by validate-prompt.
  for (const entry of [manifest.pi.extensions[0], "dist/chat-tool.js"]) {
    assert.deepEqual(await readFile(join(root, entry)), await readFile(entry), `Installed bundle differs: ${entry}`);
  }
  const tools = [];
  companion({
    registerTool: (tool) => tools.push(tool),
    on: () => () => {},
    events: { on: () => () => {}, emit: () => {} },
  });
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, "automations");
  assert.equal(tools[0].exposure, "deferred");
  await assert.rejects(() => tools[0].execute("smoke", { action: "list" }, undefined, undefined, { cwd: directory }), /No local fallback/);
  const required = plugin.requires.map(({ pluginId, id, version }) => `${pluginId}:${id}@${version}`);
  if (required.join(",") !== "pi-web.host:pi-sessions@1,pi-web.host:pi-session-events@1,pi-web.host:workspaces@1,pi-web.host:catalog@1,pi-web.host:session-lifecycle@1,pi-web.host:session-state@1") {
    throw new Error("Packaged plugin lost its exact host capability requirements");
  }
  assert.equal(manifest.peerDependencies["@jmfederico/pi-web"], "^1.202612.4");
  const lifecycle = plugin.requires.find(({ id }) => id === "session-lifecycle");
  let archivedTarget;
  const archive = async (target) => { archivedTarget = target; };
  const parsedLifecycle = lifecycle.parse({ version: 1, get: async () => ({ sessionId: "exact", archived: false, pinned: false }), archive, restore: archive, delete: archive, pin: archive, unpin: archive });
  await parsedLifecycle.archive({ projectId: "p", workspaceId: "w", sessionId: "exact" });
  assert.deepEqual(archivedTarget, { projectId: "p", workspaceId: "w", sessionId: "exact" });
  assert.deepEqual(await parsedLifecycle.get({ projectId: "p", workspaceId: "w", sessionId: "exact" }), { sessionId: "exact", archived: false, pinned: false });
  for (const capability of plugin.requires) {
    assert.throws(() => capability.parse({ version: 2 }), `Packaged capability ${capability.id} must reject invalid values`);
  }
  assert.equal(manifest.dependencies["better-sqlite3"], undefined, "SQLite must be supplied by the runtime");
  assert.equal(existsSync(join(directory, "node_modules", "better-sqlite3")), false);
  const { AutomationStore } = await import(pathToFileURL(join(root, "dist/server/automation-store.js")).href);
  const store = new AutomationStore(join(directory, "install-smoke.sqlite"));
  try {
    assert.deepEqual(store.listDefinitions("empty-project", "empty-workspace"), []);
  } finally {
    store.close();
  }
  console.log("Validated managed production-only tarball install without host peers/native SQLite addon, server/companion imports and runtime SQLite initialization.");
} finally {
  await rm(directory, { recursive: true, force: true });
}
