// Optional pinned integration check. Run in an isolated fixture (see docs/publishing.md).
import assert from "node:assert/strict";
import { join } from "node:path";
import { AcpClient } from "../acp/acp-client.ts";
import { resolveConfig } from "../acp/config.ts";
import { createAcpProvider } from "../acp/provider.ts";
import { ordinaryTurns } from "./validate-prompt.mjs";

const calls = [];
AcpClient.prototype.ensureSession = async ({ conversation, cwd }) => {
  calls.push([conversation, cwd]);
  throw new Error("offline boundary reached");
};
const config = resolveConfig({
  env: {}, settings: { agents: { codex: {
    name: "Codex", command: join(import.meta.dirname, "no-such-executable"), piTools: "off", systemPrompt: "session",
  } } },
});
const shared = createAcpProvider({ config, requireWorkspace: true });
try {
  const roots = [import.meta.dirname, join(import.meta.dirname, "..", "dist")].map(path => path.replaceAll("\\", "/"));
  for (const id of ["codex/gpt-6.2-sol", "codex/gpt-6.3-astra"]) {
    const request = (sessionId, context) => shared.provider.streamSimple(
      { id, provider: "acp", api: "acp" }, context, { sessionId },
    ).result();
    const sessions = roots.map((cwd, index) => [`${id}-${index}`, cwd]);
    calls.length = 0;
    await Promise.all(sessions.map(async ([sessionId, cwd]) => {
      const { value: { context } } = await ordinaryTurns(cwd).next();
      const result = await request(sessionId, context);
      assert.match(result.errorMessage, /offline boundary reached/);
    }));
    assert.deepEqual(calls.sort(), sessions);
    // Even reusing an existing session ID must not supply a previous workspace.
    for (const content of ["", `<cwd>\n${roots[0]}\n</cwd>`]) {
      const result = await request(sessions[0][0], { messages: [
        { role: "system", content, timestamp: Date.now() }, { role: "user", content: "Hi", timestamp: Date.now() },
      ] });
      assert.match(result.errorMessage, /Codex was not started: Pi has not told the ACP provider which workspace/);
    }
    assert.equal(calls.length, 2);
    console.log(`${id}: concurrent workspaces isolated; missing and text-only cwd refused.`);
  }
} finally {
  shared.dispose();
}
