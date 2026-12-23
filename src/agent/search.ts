import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import picomatch from "picomatch";
import { Type } from "@sinclair/typebox";
import type { AgentTool } from "./tools.js";
import { workspacePath } from "./workspace-path.js";

const scope = {
	path: Type.Optional(Type.String({ description: "工作区内的搜索目录，默认当前目录" })),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, description: "最多返回行数，默认 100" })),
};
const pattern = Type.String({ minLength: 1 });

// rg 先应用忽略规则。其 --glob 会覆盖 .gitignore，因此再用 picomatch 筛选路径。
async function search(args: string[], pattern: string, scope: Record<string, unknown>, signal?: AbortSignal) {
	const cwd = await workspacePath(String(scope.path ?? "."), true);
	const matches = picomatch(pattern, { basename: !pattern.includes("/"), nonegate: true });
	const { rgPath } = await import("@vscode/ripgrep");
	const stop = AbortSignal.timeout(10_000);
	const cancel = signal ? AbortSignal.any([signal, stop]) : stop;
	cancel.throwIfAborted();
	const options = [
		"--no-config", "--no-require-git", "--color=never", "--sort=path", "--path-separator=/",
		"--glob=!.*", "--glob=!node_modules", "--glob=!dist", "--max-columns=2000", "--max-columns-preview",
	];
	const child = spawn(rgPath, [...options, ...args], { cwd, stdio: ["ignore", "pipe", "pipe"], signal: cancel });
	const maxLines = Number(scope.limit ?? 100);
	return new Promise<string>((resolve, reject) => {
		let output = "";
		let errors = "";
		let count = 0;
		let bytes = 0;
		let truncated = false;
		child.on("error", reject);
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			errors = (errors + chunk).slice(0, 2048);
		});
		const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
		lines.on("error", reject);
		lines.on("line", (line) => {
			if (truncated) return;
			// grep 用 NUL 分隔文件名和行号，避免把路径中的冒号当成边界。
			const boundary = line.indexOf("\0");
			const file = boundary < 0 ? line : line.slice(0, boundary);
			if (!matches(file)) return;
			const result = line.replace("\0", ":") + "\n";
			if (count >= maxLines || bytes + Buffer.byteLength(result) > 32768) {
				truncated = true;
				child.kill();
				return;
			}
			output += result;
			bytes += Buffer.byteLength(result);
			count++;
		});
		child.on("close", (code) => {
			if (truncated) return resolve(output + "[结果已截断，请缩小搜索范围]");
			if (code !== 0 && code !== 1) return reject(new Error(errors.trim() || "ripgrep 搜索失败"));
			resolve(output.slice(0, -1) || "未找到匹配项");
		});
	});
}

export const globTool: AgentTool = {
	name: "glob",
	label: "查找文件",
	domain: "fs",
	description: "按通配符如 **/*.ts 递归查找文件，返回相对搜索目录的路径。跳过隐藏项、node_modules 和 dist。",
	parameters: Type.Object({ pattern, ...scope }),
	execute: (a, signal) => search(["--files"], String(a.pattern), a, signal),
};

export const grepTool: AgentTool = {
	name: "grep",
	label: "搜索内容",
	domain: "fs",
	description: "按正则搜索文本并返回相对路径、行号、内容。literal 按原文匹配，ignoreCase 忽略大小写，glob 限定文件。",
	parameters: Type.Object({
		pattern, ...scope,
		glob: Type.Optional(pattern),
		literal: Type.Optional(Type.Boolean()),
		ignoreCase: Type.Optional(Type.Boolean()),
		context: Type.Optional(Type.Integer({ minimum: 0, maximum: 10, description: "前后上下文行数" })),
	}),
	execute: (a, signal) => {
		const args = ["--line-number", "--with-filename", "--null", "--no-context-separator"];
		if (a.literal) args.push("--fixed-strings");
		if (a.ignoreCase) args.push("--ignore-case");
		if (a.context) args.push("--context", String(a.context));
		args.push("--", String(a.pattern));
		return search(args, String(a.glob ?? "**/*"), a, signal);
	},
};
