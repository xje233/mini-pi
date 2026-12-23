// CLI 走真实 provider 序列化与 SSE 解析，网络边界改用测试脚本。
import { appendFileSync, readFileSync } from "node:fs";

const replies = JSON.parse(readFileSync("replies.json", "utf8"));
globalThis.fetch = async (endpoint, options) => {
	const request = JSON.parse(options.body);
	const auth = options.headers.authorization;
	const credential = auth === "Bearer offline" ? "parent" : auth === "Bearer offline-glm" ? "child" : "unexpected";
	appendFileSync("requests.jsonl", JSON.stringify({ ...request, endpoint, credential }) + "\n");
	const delta = replies.shift() ?? { content: "脚本耗尽" };
	const chunk = { choices: [{ delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] };
	return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n");
};
