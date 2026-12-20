import assert from "node:assert/strict";
import { AgentSession, ExtensionRunner, convertToLlm } from "@earendil-works/pi-coding-agent";
import { getCurrentSystemMessage, normalizeContext } from "@earendil-works/pi-ai";
import companion from "../dist/companion.js";
import { registerAutomationChatTool } from "../dist/chat-tool.js";

const hint = "For durable scheduled jobs or event watches, discover the deferred automations tool with tool_search. It lists exact registered workspace targets, saves drafts, and activates schedules or watches without mandatory tests on this session's hosting machine. Do not inspect databases or load skills as a fallback.";
const tool = { name: "read", description: "Read", parameters: { type: "object", properties: {} } };

// Exercise Pi's actual request projection, not just the structured transcript on disk.
// Stub only host services and the tool inventory. No automation request is active.
export async function* ordinaryTurns(cwd, register = companion) {
  const handlers = new Map();
  const tools = [];
  register({
    on(name, fn) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); },
    events: { on: () => () => {}, emit: () => {} },
    registerTool: (definition) => tools.push(definition),
  });
  assert.deepEqual(tools.map(({ name, exposure }) => [name, exposure]), [["automations", "deferred"]]);
  const runner = { extensions: [{ handlers }], createContext: () => ({}), emitError: assert.fail };
  const session = {
    agent: {}, _hiddenDeclarations: new Set(), _promptModel: () => undefined,
    _applyToolLoadout: () => [tool],
  };
  AgentSession.prototype._installAgentForcedPromptProjection.call(session);
  const messages = [];
  for (const prompt of ["Hello", "Follow up"]) {
    const { systemPromptOptions } = await ExtensionRunner.prototype.emitBeforeAgentStart.call(
      runner, { messageType: "user", prompt }, { cwd, selectedTools: [tool.name], sections: { other: "Keep me" } },
    );
    session._runSystemPromptOptions = systemPromptOptions;
    const delta = AgentSession.prototype._preparePromptAndToolLoadout.call(session, systemPromptOptions, messages);
    if (delta) messages.push(messages.length ? delta : { ...delta, toolsAdded: [tool] });
    messages.push({ role: "user", content: prompt, timestamp: Date.now() });
    const context = normalizeContext({ messages: convertToLlm(await session.agent.transformContext(messages)) });
    yield { context, systemPromptOptions, recorded: getCurrentSystemMessage(messages) };
  }
}

if (import.meta.main) {
  const cwd = import.meta.dirname;
  for (const register of [companion, registerAutomationChatTool]) {
    for await (const { context, systemPromptOptions, recorded } of ordinaryTurns(cwd, register)) {
      const current = getCurrentSystemMessage(context.messages);
      assert.equal(recorded.sections.cwd, `<cwd>\n${cwd.replaceAll("\\", "/")}\n</cwd>`);
      assert.equal(current.sections?.cwd, recorded.sections.cwd);
      assert.equal(systemPromptOptions.forceSystemPrompt, undefined);
      assert.equal(current.sections.other, "<other>\nKeep me\n</other>");
      assert.equal(current.sections.pi_web_automations, `<pi_web_automations>\n${hint}\n</pi_web_automations>`);
      assert.equal(JSON.stringify(context.messages).split(hint).length - 1, 1);
      assert.deepEqual(current.toolsAdded, [tool]);
    }
  }
  console.log("Verified structured provider prompts across turns in both companion and chat-tool bundles.");
}
