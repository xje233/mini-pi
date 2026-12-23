import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defineEval } from "../../src/eval/harness.ts";

export default defineEval({
	name: "07 定位与精确编辑",
	turns: [
		{ toolCalls: [{ name: "write_file", arguments: { path: "src/app.ts", content: "const n = 30;\n" } }] },
		{ toolCalls: [{ name: "glob", arguments: { pattern: "**/*.ts" } }] },
		{ toolCalls: [{ name: "grep", arguments: { pattern: "const n" } }] },
		{ toolCalls: [{ name: "edit", arguments: { path: "src/app.ts", oldString: "n = 30", newString: "n = 50" } }] },
		{ text: "完成" },
	],
	expect: {
		toolSequence: ["write_file", "glob", "grep", "edit"],
		executedTools: 4,
		llmCalls: 5,
		stopReason: "completed",
	},
	verify: ({ cwd }) => {
		if (readFileSync(join(cwd, "src/app.ts"), "utf8") !== "const n = 50;\n") throw new Error("编辑结果不符");
	},
});
