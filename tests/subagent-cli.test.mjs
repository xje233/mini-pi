import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SessionManager, replaySession } from "../src/session/session-manager.ts";
import { TraceStore } from "../src/telemetry/store.ts";

const task = "定位入口";
const delegate = { agent: "explorer", task };
const calls = (...list) => ({
	tool_calls: list.map(([name, args], index) => ({
		index, id: name + index, function: { name, arguments: JSON.stringify(args) },
	})),
});
const history = dir => new SessionManager(join(dir, ".mini-pi/sessions"), { resume: true }).readEntries();
const names = req => req.tools.map(t => t.function.name).sort();
function run(dir, replies, env, resume = false) {
	writeFileSync(join(dir, "replies.json"), JSON.stringify(replies));
	writeFileSync(join(dir, "requests.jsonl"), "");
	execFileSync(process.execPath, [
		"--import", import.meta.resolve("tsx"),
		"--import", new URL("./subagent-cli.fixture.mjs", import.meta.url).href,
		fileURLToPath(new URL("../src/main.ts", import.meta.url)), ...(resume ? ["--resume"] : []),
	], {
		cwd: dir, stdio: "pipe", timeout: 10000, input: "PARENT_ONLY\n",
		env: { PATH: process.env.PATH, DEEPSEEK_API_KEY: "offline", ...env },
	});
	return readFileSync(join(dir, "requests.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
}

const dir = mkdtempSync(join(tmpdir(), "mini-pi-cli-"));
try {
	writeFileSync(join(dir, "index.ts"), "CHILD_ONLY");
	const enabled = { MINI_PI_SUBAGENT: "1" };
	const [first, child, evidence, parent, ...extra] = run(dir, [
		calls(["subagent", delegate]),
		calls(["read_file", { path: "index.ts" }], ["glob", { pattern: "*" }]),
		{ content: JSON.stringify({ summary: "已找到", evidence: ["index.ts"], limitations: [] }) },
		{ content: "已汇总" },
	], { ...enabled, DENY_TOOLS: "grep", ASK_TOOLS: "glob", DEFER_TOOLS: "edit" });
	assert.ok(names(first).includes("subagent"));
	assert.deepEqual(names(child), ["glob", "read_file"]);
	assert.deepEqual(child.messages.map(m => m.role), ["system", "user"]);
	assert.equal(child.messages[1].content, task);
	assert.notEqual(child.messages[0].content, first.messages[0].content);
	assert.doesNotMatch(JSON.stringify(evidence), /PARENT_ONLY/);
	assert.equal(evidence.messages.at(-2).content, "CHILD_ONLY");
	assert.deepEqual(extra, []);
	assert.equal(parent.messages.at(-1).tool_call_id, "subagent0");
	const report = JSON.parse(parent.messages.at(-1).content);
	assert.equal(report.status, "completed");
	assert.deepEqual(report.evidence, ["index.ts"]);
	assert.ok(report.childRunId);
	const entries = history(dir);
	assert.doesNotMatch(JSON.stringify([parent, entries]), /CHILD_ONLY/);
	assert.deepEqual(replaySession(entries).history.map(m => m.role), ["user", "assistant", "toolResult", "assistant"]);

	const session = new SessionManager(join(dir, ".mini-pi/sessions"), { resume: true });
	const id = session.file.split("/").at(-1).replace(".jsonl", "");
	const spans = new TraceStore(join(dir, ".mini-pi/traces"), id).readAll();
	const outer = spans.find(s => s.attributes.tool === "subagent");
	const inner = spans.find(s => s.name === "turn" && s.parentSpanId === outer.spanId);
	assert.equal(inner.attributes.child_run_id, report.childRunId);
	assert.equal(outer.attributes.child_run_id, report.childRunId);
	assert.equal(new Set(spans.map(s => s.traceId)).size, 1);
	assert.equal(new Set(spans.map(s => s.spanId)).size, spans.length);
	assert.equal(spans.find(s => s.attributes.tool === "read_file").parentSpanId, inner.spanId);
	assert.doesNotMatch(JSON.stringify(spans), /CHILD_ONLY/);
	const audit = readFileSync(join(dir, ".mini-pi/audit", id + ".jsonl"), "utf8").trim().split("\n").map(JSON.parse);
	assert.ok(audit.some(e => e.tool === "glob" && e.decision === "deny" && e.traceId === inner.traceId));

	const resumed = run(dir, [{ content: "继续" }], enabled, true);
	assert.equal(resumed.length, 1);
	assert.doesNotMatch(JSON.stringify(resumed), /CHILD_ONLY/);
	assert.equal(resumed[0].messages.filter(m => m.role === "tool").length, 1);
	for (const env of [{}, { ...enabled, DENY_TOOLS: "subagent" }]) {
		assert.ok(!names(run(dir, [{ content: "完成" }], env)[0]).includes("subagent"));
	}
	const denied = run(dir, [calls(["subagent", delegate]), { content: "拒绝" }],
		{ ...enabled, ENFORCE_RULES: JSON.stringify([{ tool: "subagent" }]) });
	assert.equal(denied.length, 2);
	assert.equal(denied[1].messages.at(-1).tool_call_id, "subagent0");
	console.log("✅ CLI 委派开关、双层权限、上下文隔离、会话重放、审计与 trace");

	const role = {
		name: "reviewer", description: "审查入口", systemPrompt: "PRIVATE_PROMPT",
		tools: ["read_file", "grep"], model: "glm/glm-4.6",
	};
	const env = { ...enabled, MINI_PI_SUBAGENT_ROLES_FILE: ".roles.json", DENY_TOOLS: "grep" };
	const file = join(dir, env.MINI_PI_SUBAGENT_ROLES_FILE);
	const invoke = calls(["subagent", { agent: role.name, task }]);
	const done = { content: "完成" };
	writeFileSync(file, JSON.stringify([role]));
	const requests = run(dir, [
		invoke,
		{ content: JSON.stringify({ summary: "已检查", evidence: [], limitations: [] }) },
		done,
	], { ...env, GLM_API_KEY: "offline-glm" });
	const deepseek = ["deepseek-chat", "https://api.deepseek.com/chat/completions", "parent"];
	assert.deepEqual(requests.map(r => [r.model, r.endpoint, r.credential]), [
		deepseek, ["glm-4.6", "https://open.bigmodel.cn/api/paas/v4/chat/completions", "child"], deepseek,
	]);
	const [before, reviewer, after] = requests;
	const schema = before.tools.find(t => t.function.name === "subagent").function;
	assert.match(JSON.stringify(schema.parameters), /reviewer/);
	assert.match(JSON.stringify(schema), /审查入口/);
	assert.deepEqual(names(reviewer), ["read_file"]);
	assert.match(reviewer.messages[0].content, /PRIVATE_PROMPT/);
	assert.doesNotMatch(JSON.stringify(reviewer), /PARENT_ONLY/);
	assert.equal(JSON.parse(after.messages.at(-1).content).summary, "已检查");
	assert.doesNotMatch(JSON.stringify([before, after, history(dir)]), /PRIVATE_PROMPT|offline-glm/);

	// 缺少子模型密钥或用户固定了 API 端点时，不能复用父凭证或把子密钥发往该端点。
	for (const overrides of [{}, { GLM_API_KEY: "offline-glm", LLM_BASE_URL: "https://proxy.invalid/v1/" }]) {
		const failed = run(dir, [invoke, done], { ...env, ...overrides });
		assert.equal(failed.length, 2);
		for (const req of failed) {
			assert.equal(req.credential, "parent");
			assert.equal(req.endpoint, overrides.LLM_BASE_URL ? "https://proxy.invalid/v1/chat/completions" : deepseek[1]);
		}
		assert.equal(JSON.parse(failed[1].messages.at(-1).content).status, "failed");
	}
	for (const contents of [null, "PRIVATE_PROMPT{", JSON.stringify([{ ...role, tools: ["write_file"] }])]) {
		if (contents === null) rmSync(file);
		else writeFileSync(file, contents);
		assert.throws(() => run(dir, [done], env), err => {
			assert.ok(err.status > 0);
			assert.doesNotMatch(String(err.stdout) + String(err.stderr), /PRIVATE_PROMPT/);
			return true;
		});
		assert.equal(readFileSync(join(dir, "requests.jsonl"), "utf8"), "");
	}
	assert.ok(!names(run(dir, [done], { MINI_PI_SUBAGENT_ROLES_FILE: file })[0]).includes("subagent"));
	console.log("✅ CLI 自定义角色、提示隔离、模型端点与凭证、无效配置");
} finally {
	rmSync(dir, { recursive: true, force: true });
}
