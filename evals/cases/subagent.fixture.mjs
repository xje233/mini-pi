import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createSubagentTool } from "../../src/agent/subagent.ts";
import { createTools } from "../../src/agent/tools.ts";
import { defineEval } from "../../src/eval/harness.ts";

// 复用 harness 的父级计数，子请求和回填字符数在 verify 中单独检查。
export function explorationCase(restricted) {
	const query = { pattern: "entry", glob: "*.ts" };
	const task = "查找 entry 所在文件及行号";
	const tools = createTools();
	let result, calls, searchResult;
	const subagent = createSubagentTool({
		state: { model: { provider: "eval", modelId: "child", contextWindow: 128000 } },
		getVisibleTools: () => tools,
		enforceRules: restricted ? [{ tool: "grep" }] : [],
		streamFn: async function* (messages) {
			const first = ++calls === 1;
			if (!first) searchResult = messages.at(-1);
			const match = searchResult?.content.match(/main\.ts:\d+/);
			const content = first ? "" : JSON.stringify(match
				? { summary: "已定位入口", evidence: [match[0]], limitations: [] }
				: { summary: "未定位入口", evidence: [], limitations: ["搜索受限"] });
			const toolCalls = first ? [{ name: "grep", id: "lookup", arguments: JSON.stringify(query) }] : [];
			yield { type: "done", stopReason: "stop", message: { content, toolCalls, stopReason: "stop" } };
		},
	});
	return defineEval({
		name: restricted ? "09 子代理受限探索" : "08 子代理定位入口",
		input: task,
		tools: [{
			...subagent,
			async execute(args, signal) {
				writeFileSync("main.ts", "// 源码\nexport function entry() {} // " + "x".repeat(1000));
				subagent.resetBudget();
				calls = 0;
				searchResult = undefined;
				result = await subagent.execute(args, signal);
				return result;
			},
		}],
		turns: [
			{ toolCalls: [{ name: "subagent", arguments: { agent: "explorer", task } }] },
			{ text: "已收到简报" },
		],
		expect: { toolSequence: ["subagent"], executedTools: 1, llmCalls: 2, stopReason: "completed" },
		async verify() {
			assert.equal(calls, 2);
			assert.equal(searchResult.toolCallId, "lookup");
			assert.equal(searchResult.isError, restricted);
			const report = JSON.parse(result);
			assert.equal(report.status, "completed");
			assert.deepEqual(report.evidence, restricted ? [] : ["main.ts:2"]);
			assert.deepEqual(report.limitations, restricted ? ["搜索受限"] : []);
			assert.ok(!result.includes("x".repeat(100)));
			if (!restricted) {
				const direct = await tools.find(t => t.name === "grep").execute(query);
				assert.equal(direct, searchResult.content);
				assert.ok(result.length < direct.length);
				console.log("  同一 grep 结果直接回填 %d 字符，委派回填 %d 字符，父 2 + 子 %d 次请求", direct.length, result.length, calls);
			}
		},
	});
}
