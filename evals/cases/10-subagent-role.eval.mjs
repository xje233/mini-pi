import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createSubagentTool } from "../../src/agent/subagent.ts";
import { createTools } from "../../src/agent/tools.ts";
import { MODELS } from "../../src/ai/models.ts";
import { defineEval } from "../../src/eval/harness.ts";

const requests = [];
const role = {
	name: "locator", description: "只查文件名", systemPrompt: "只查路径，不读正文。",
	tools: ["glob"], model: "deepseek-reasoner",
};
const task = "列出源码路径";
const subagent = createSubagentTool({
	state: { model: MODELS.find(m => m.modelId === "deepseek-chat") },
	roles: [role], getVisibleTools: createTools,
	streamFn: async function* (messages, model, tools) {
		requests.push({ messages, model, tools });
		const first = requests.length === 1;
		const toolCalls = first ? [
			{ id: "paths", name: "glob", arguments: JSON.stringify({ pattern: "*.ts" }) },
			{ id: "body", name: "read_file", arguments: JSON.stringify({ path: "main.ts" }) },
		] : [];
		const content = first ? "" : JSON.stringify({ summary: "已定位", evidence: ["main.ts"], limitations: ["未读正文"] });
		yield { type: "done", stopReason: "stop", message: { content, toolCalls, stopReason: "stop" } };
	},
});

let report;
export default defineEval({
	name: "10 自定义角色工具收窄",
	input: task,
	tools: [{
		...subagent,
		async execute(args, signal) {
			writeFileSync("main.ts", "PRIVATE_BODY");
			requests.length = 0;
			subagent.resetBudget();
			report = await subagent.execute(args, signal);
			return report;
		},
	}],
	turns: [
		{ toolCalls: [{ name: "subagent", arguments: { agent: role.name, task } }] },
		{ text: "已收到简报" },
	],
	expect: { toolSequence: ["subagent"], executedTools: 1, llmCalls: 2, stopReason: "completed" },
	verify() {
		assert.equal(requests.length, 2);
		for (const { messages, model, tools } of requests) {
			assert.equal(model.modelId, role.model);
			assert.ok(messages[0].content.includes(role.systemPrompt));
			assert.deepEqual(tools.map(t => t.name), ["glob"]);
			assert.doesNotMatch(JSON.stringify(messages), /PRIVATE_BODY/);
		}
		const [paths, body] = requests[1].messages.slice(-2);
		assert.equal(paths.toolCallId, "paths");
		assert.match(paths.content, /main\.ts/);
		assert.equal(body.toolCallId, "body");
		assert.equal(body.isError, true);
		assert.equal(JSON.parse(report).status, "completed");
		assert.deepEqual(JSON.parse(report).evidence, ["main.ts"]);
	},
});
