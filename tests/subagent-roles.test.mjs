import assert from "node:assert/strict";
import { createSubagentTool } from "../src/agent/subagent.ts";
import { createTools } from "../src/agent/tools.ts";
import { MODELS } from "../src/ai/models.ts";

const role = { name: "reader", description: "读源码", systemPrompt: "READER_ONLY" };
const state = { model: MODELS.find(m => m.modelId === "deepseek-chat") };
const requests = [];
const tool = roles => createSubagentTool({
	roles, state, getVisibleTools: createTools,
	streamFn: async function* (messages, model, tools) {
		requests.push({ messages, model, tools: tools.map(t => t.name).sort() });
		const content = JSON.stringify({ summary: "完成", evidence: [], limitations: [] });
		yield { type: "done", stopReason: "stop", message: { content, toolCalls: [], stopReason: "stop" } };
	},
});

for (const roles of [null, {}, [null], [role, role], ...[
	{ name: "explorer" }, { name: "A" }, { name: "a".repeat(33) }, { name: "a/b" },
	{ description: " " }, { systemPrompt: "" }, { apiKey: "invalid" },
	{ model: "unknown" }, { model: "glm/glm-4.6/extra" }, { model: {} },
	{ tools: ["grep", "grep"] }, { tools: "grep" },
	...["edit", "write_file", "run_command", "subagent", "search_tools", "*"].map(name => ({ tools: [name] })),
].map(patch => [{ ...role, ...patch }])]) {
	assert.throws(() => tool(roles), err => !String(err).includes("READER_ONLY"), JSON.stringify(roles));
}
console.log("✅ 拒绝无效角色、模型、越权工具与重复声明");

const silent = { ...role, name: "silent", systemPrompt: "SILENT_ONLY", tools: [], model: "deepseek-chat" };
const t = tool([role, silent]);
const invoke = async (agent, patch) => JSON.parse(await t.execute({ agent, task: "调查", ...patch }));
for (const unknown of ["missing", "constructor", "__proto__"]) await assert.rejects(invoke(unknown));
for (const patch of [{ model: "glm-4.6" }, { tools: ["grep"] }, { systemPrompt: "替换" }]) {
	await assert.rejects(invoke("silent", patch));
}
assert.equal(requests.length, 0);
state.model = MODELS.find(m => m.modelId === "deepseek-reasoner");
assert.equal((await invoke("silent")).status, "completed");
assert.equal((await invoke("reader")).status, "completed");
assert.equal((await invoke("explorer")).status, "limited");
assert.equal(requests.length, 2);
assert.deepEqual(requests[0].tools, []);
assert.equal(requests[0].model.modelId, "deepseek-chat");
assert.match(requests[0].messages[0].content, /SILENT_ONLY/);
assert.doesNotMatch(requests[0].messages[0].content, /READER_ONLY/);
assert.deepEqual(requests[1].tools, ["glob", "grep", "read_file"]);
assert.equal(requests[1].model.modelId, "deepseek-reasoner");
assert.match(requests[1].messages[0].content, /READER_ONLY/);
assert.doesNotMatch(requests[1].messages[0].content, /SILENT_ONLY/);
assert.equal(state.model.modelId, "deepseek-reasoner");
console.log("✅ 仅允许按名选择、跨角色共享配额、空工具集、模型继承与提示隔离");
