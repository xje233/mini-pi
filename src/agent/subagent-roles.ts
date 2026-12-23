import { readFileSync } from "node:fs";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { resolveModel, type ModelDef } from "../ai/models.js";

const readOnly = ["glob", "grep", "read_file"];
const nonBlank = Type.String({ pattern: "\\S" });
const declaration = Type.Object({
	name: Type.String({ pattern: "^[a-z][a-z0-9_-]{0,31}$" }),
	description: nonBlank,
	systemPrompt: nonBlank,
	tools: Type.Optional(Type.Array(Type.Union(readOnly.map(name => Type.Literal(name))), { uniqueItems: true })),
	model: Type.Optional(Type.String({ pattern: "^[^/\\s]+(?:/[^/\\s]+)?$" })),
}, { additionalProperties: false });

export interface SubagentRole {
	description: string;
	systemPrompt: string;
	tools: readonly string[];
	model?: ModelDef;
}

export function readRoleFile(path: string): unknown {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		// JSON.parse 的原始错误可能带出提示正文。
		throw new Error("无法读取角色文件或 JSON 格式错误");
	}
}

export function createRoles(config: unknown = []): Map<string, SubagentRole> {
	const roles = new Map<string, SubagentRole>();
	roles.set("explorer", {
		description: "调查多步代码问题",
		systemPrompt: "你是只读代码探索助手 explorer。",
		tools: readOnly,
	});
	if (!Array.isArray(config)) throw new Error("角色配置必须是数组");
	for (const [index, item] of config.entries()) {
		const prefix = "第 " + (index + 1) + " 个角色";
		if (!Value.Check(declaration, item)) {
			throw new Error(prefix + "声明无效，请检查 name、description、systemPrompt、tools 和 model");
		}
		if (roles.has(item.name)) throw new Error(prefix + "名称重复或已保留");
		let model: ModelDef | undefined;
		if (item.model !== undefined) {
			const result = resolveModel(item.model);
			if (!result.ok) throw new Error(prefix + "模型未知或有歧义");
			model = result.model;
		}
		roles.set(item.name, {
			description: item.description,
			systemPrompt: item.systemPrompt,
			tools: [...(item.tools ?? readOnly)],
			model,
		});
	}
	return roles;
}
