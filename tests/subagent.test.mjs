import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentLoop } from "../src/agent/agent-loop.ts";
import { createSubagentTool } from "../src/agent/subagent.ts";
import { createTools } from "../src/agent/tools.ts";

const state = { model: { provider: "test", modelId: "test", contextWindow: 128000 } };
const input = { agent: "explorer", task: "查入口" };
const brief = JSON.stringify({ summary: "入口", evidence: ["main.ts:1"], limitations: [] });
const reply = (content, toolCalls = [], stopReason = "stop") =>
	({ type: "done", stopReason, message: { content, toolCalls, stopReason } });
const call = (name, args, id = name) => ({ id, name, arguments: JSON.stringify(args) });
const search = call("grep", { pattern: "entry" });
const tool = (streamFn, options) => createSubagentTool({ state, streamFn, getVisibleTools: createTools, ...options });
const run = async (t, signal) => JSON.parse(await t.execute(input, signal));
const results = events => events.filter(e => e.type === "message_appended" && e.message.role === "toolResult").map(e => e.message);

{
	let count = 0;
	const t = tool(async function* () {
		if (++count === 1) throw new Error("PRIVATE_STACK");
		yield reply(brief);
	});
	for (const bad of [{ task: "任务" }, { ...input, task: " " }, { ...input, agent: "writer" }, { ...input, tools: [] }]) {
		await assert.rejects(t.execute(bad));
	}
	assert.equal((await run(t, AbortSignal.abort())).status, "aborted");
	assert.equal(count, 0);
	const failed = await run(t);
	assert.equal(failed.status, "failed");
	assert.doesNotMatch(JSON.stringify(failed), /PRIVATE_STACK/);
	assert.equal((await run(t)).status, "completed");
	assert.equal((await run(t)).status, "limited");
	assert.equal(count, 2);
	t.resetBudget();
	assert.equal((await run(t)).status, "completed");
	for (const invalid of [reply(""), reply("非 JSON"), reply("{}"), reply(brief, [], "length")]) {
		const report = await run(tool(async function* () { yield invalid; }));
		assert.equal(report.status, "failed");
		assert.ok(report.limitations.length);
	}
	const long = '"\n😀'.repeat(5000);
	const tLong = tool(async function* () {
		yield reply(JSON.stringify({ summary: long, evidence: [long], limitations: [long] }));
	});
	const raw = await tLong.execute(input);
	assert.ok(raw.length <= 4000);
	assert.equal(JSON.parse(raw).truncated, true);
	console.log("✅ 输入、失败与配额、预取消、截断与 JSON 上限");
}

const initial = process.cwd();
const dir = mkdtempSync(join(tmpdir(), "mini-pi-child-"));
try {
	mkdirSync(join(dir, "work"));
	process.chdir(join(dir, "work"));
	mkdirSync("../outside");
	writeFileSync("../main.ts", "OUTSIDE_SECRET");
	writeFileSync("main.ts", "entry" + "x".repeat(17000) + "FILE_END");
	writeFileSync(".env", "HIDDEN_SECRET");
	symlinkSync("../outside", "link");
	symlinkSync("main.ts", "alias");
	linkSync("../main.ts", "hard");
	const blocked = [
		call("write_file", { path: "new", content: "unsafe" }),
		call("edit", {}), call("run_command", { command: "pwd" }),
		call("subagent", input), call("search_tools", { query: "edit" }), search,
		...["../main.ts", ".env", "alias", "hard", "link/../main.ts"].map(path => call("read_file", { path }, path)),
		call("glob", { pattern: "*" }), call("read_file", { path: "main.ts" }),
	];
	const events = [];
	const requests = [];
	const t = tool(async function* (messages, _, tools) {
		requests.push({ messages, tools });
		yield requests.length === 1 ? reply("中间消息", blocked) : reply(brief);
	}, {
		getVisibleTools: () => createTools().filter(t => t.name !== "grep"),
		enforceRules: [{ tool: "read_file", argsRegex: "^.*main.ts.*$" }],
		askPatterns: ["glob"], onChildEvent: e => events.push(e),
	});
	assert.equal((await run(t)).summary, "入口");
	assert.deepEqual(requests[0].tools.map(t => t.name).sort(), ["glob", "read_file"]);
	assert.deepEqual(results(events).map(m => m.toolCallId), blocked.map(c => c.id));
	assert.ok(results(events).every(m => m.isError));
	assert.ok(events.some(e => e.type === "tool_decision" && e.tool === "glob" && e.source === "config" && e.decision === "deny"));
	assert.ok(events.some(e => e.type === "tool_decision" && e.tool === "read_file" && e.source === "rule" && e.decision === "deny"));
	const reads = [];
	const paths = ["../main.ts", ".env", "alias", "hard", "link/../main.ts", "main.ts"];
	await run(tool(async function* () {
		yield reads.length ? reply(brief) : reply("读取", paths.map(path => call("read_file", { path }, path)));
	}, { onChildEvent: e => { if (e.type === "message_appended" && e.message.role === "toolResult") reads.push(e.message); } }));
	assert.deepEqual(reads.map(m => m.isError), [true, true, true, true, true, false]);
	assert.match(reads.at(-1).content, /^entry/);
	assert.doesNotMatch(JSON.stringify(reads), /FILE_END|OUTSIDE_SECRET|HIDDEN_SECRET/);
	console.log("✅ 白名单、规则、审批、递归与路径边界");

	for (const finish of [true, false]) {
		let calls = 0;
		const events = [];
		const report = await run(tool(async function* () {
			yield ++calls === 5 && finish ? reply(brief) : reply(brief, [call("glob", { pattern: "*" }, String(calls))]);
		}, { onChildEvent: e => events.push(e) }));
		assert.equal(calls, 5);
		assert.equal(report.status, "limited");
		assert.equal(report.summary, finish ? "入口" : "");
		assert.equal(results(events).filter(m => !m.isError).length, 4);
	}
	console.log("✅ 硬上限及收尾，忽略带工具的中间回复");
} finally {
	process.chdir(initial);
	rmSync(dir, { recursive: true, force: true });
}

for (const stage of ["model", "search", "timeout"]) {
	const parent = new AbortController();
	const events = [];
	const childEvents = [];
	let calls = 0;
	let stopped = false;
	const waitForCancel = async signal => {
		if (stage !== "timeout") parent.abort();
		if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
		stopped = true;
		signal.throwIfAborted();
	};
	const t = tool(async function* (_messages, _model, _tools, signal) {
		calls++;
		if (stage === "search") yield reply("", [search, call("glob", { pattern: "*" })]);
		else await waitForCancel(signal);
	}, {
		timeoutMs: stage === "timeout" ? 20 : 1000,
		onChildEvent: e => childEvents.push(e),
		getVisibleTools: () => createTools().map(t => t.name === "grep" ? { ...t, execute: (_, signal) => waitForCancel(signal) } : t),
	});
	const tasks = ["首次", "下一项"];
	await agentLoop({
		state, tools: [t], systemPrompt: "父提示",
		getUserMessage: async () => tasks.shift() ?? null,
		getSignal: () => tasks.length ? parent.signal : new AbortController().signal,
		streamFn: async function* (messages) {
			yield messages.at(-1).content === "首次" ? reply("", [call("subagent", input)]) : reply("正常");
		},
	}, e => events.push(e));
	assert.ok(stopped);
	assert.equal(calls, 1);
	assert.deepEqual(results(events).map(m => m.toolCallId), ["subagent"]);
	assert.equal(JSON.parse(results(events)[0].content).status, stage === "timeout" ? "timeout" : "aborted");
	assert.deepEqual(events.filter(e => e.type === "turn_end").map(e => e.reason),
		[stage === "timeout" ? "completed" : "aborted", "completed"]);
	if (stage === "search") {
		assert.deepEqual(results(childEvents).map(m => m.toolCallId), ["grep", "glob"]);
		assert.ok(results(childEvents).every(m => m.isError));
	}
}
console.log("✅ 模型与搜索中止、超时后父任务继续、调用配对与下一项任务");
