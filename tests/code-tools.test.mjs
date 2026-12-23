import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTools } from "../src/agent/tools.ts";
import { validateToolArguments } from "../src/agent/validation.ts";

const tools = new Map(createTools().map(t => [t.name, t]));
async function call(name, args, signal) {
	const tool = tools.get(name);
	assert.equal(tool.domain, "fs");
	const result = validateToolArguments(tool, args);
	if (!result.ok) throw new Error(result.message);
	return tool.execute(result.args, signal);
}

const cwd = process.cwd();
const root = await mkdtemp(join(tmpdir(), "mini-pi-tools-"));
try {
	process.chdir(root);
	await mkdir("src/sub", { recursive: true });
	await mkdir("node_modules");
	const path = "src/sub/a b.ts";
	const original = "首行\r\nconst a = 'x.y';\r\n末行\r\n";
	await writeFile(path, original);
	await writeFile("src/z.ts", "xay\n");
	await writeFile("src/info.txt", "x.y");
	await writeFile("node_modules/ignore.ts", "x.y");
	await writeFile(".env", "x.y");
	await writeFile(".gitignore", "ignored.ts\n");
	await writeFile("ignored.ts", "x.y");

	assert.equal(await call("glob", { pattern: "**/*.ts", path: "src" }), "sub/a b.ts\nz.ts");
	assert.equal(await call("glob", { pattern: "**/*.ts" }), "src/sub/a b.ts\nsrc/z.ts");
	assert.equal(await call("glob", { pattern: "src/sub/*.ts" }), path);
	assert.doesNotMatch(await call("grep", { pattern: "x.y", glob: "*.ts" }), /ignored|node_modules/);
	assert.equal(await call("glob", { pattern: "**/*.js" }), "未找到匹配项");
	assert.match(await call("glob", { pattern: "**/*", limit: 1 }), /已截断/);
	assert.equal(await call("grep", { pattern: "x.y", literal: true }), "src/info.txt:1:x.y\n" + path + ":2:const a = 'x.y';");
	assert.match(await call("grep", { pattern: "X.Y", ignoreCase: true, glob: "*.ts" }), /z.ts:1:xay/);
	assert.match(await call("grep", { pattern: "const", context: 1 }), /首行[\s\S]*末行/);
	assert.equal(await call("grep", { pattern: "--help" }), "未找到匹配项");
	await assert.rejects(call("grep", { pattern: "[" }), /regex/);
	await assert.rejects(call("grep", { pattern: "a", limit: 0 }), /Validation/);
	await assert.rejects(call("glob", { path: "node_modules", pattern: "*" }), /搜索目录/);
	await assert.rejects(call("glob", { path: "..", pattern: "*" }), /工作区/);
	await assert.rejects(call("grep", { pattern: "x" }, AbortSignal.abort()), /abort/i);
	await writeFile("large.txt", "a".repeat(40000) + "\n" + ("aaaa".repeat(400) + "\n").repeat(30));
	assert.match(await call("grep", { pattern: "aaaa" }), /已截断/);
	console.log("✅ glob / grep 路径、过滤、上下文、限制与错误处理");

	const edit = (oldString, newString, replaceAll, signal) =>
		call("edit", { path, oldString, newString, replaceAll }, signal);
	await chmod(path, 0o755);
	await assert.rejects(edit("", "x"), /Validation/);
	await assert.rejects(edit("absent", "x"), /未找到/);
	await assert.rejects(edit("行", "x"), /多处/);
	await assert.rejects(edit("行", "行"), /不同/);
	await assert.rejects(edit("首", "x", false, AbortSignal.abort()), /abort/i);
	assert.equal(await readFile(path, "utf8"), original);
	await edit("x.y", "$&");
	assert.match(await edit("行", "", true), /2 处/);
	assert.equal(await readFile(path, "utf8"), "首\r\nconst a = '$&';\r\n末\r\n");
	assert.equal((await stat(path)).mode & 0o777, 0o755);
	await symlink(path, "link");
	await assert.rejects(call("edit", { path: "link", oldString: "首", newString: "x" }), /普通文件/);
	await writeFile(path, Buffer.from([0xff]));
	await assert.rejects(edit("x", "y"), /UTF-8/);
	console.log("✅ edit 唯一匹配、拒写、字面替换、删除、换行与权限");
} finally {
	process.chdir(cwd);
	await rm(root, { recursive: true, force: true });
}
