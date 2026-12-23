import { randomUUID } from "node:crypto";
import { open, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isUtf8 } from "node:buffer";
import { Type } from "@sinclair/typebox";
import type { AgentTool } from "./tools.js";
import { workspacePath } from "./workspace-path.js";

export const editTool: AgentTool = {
	name: "edit",
	label: "精确编辑",
	domain: "fs",
	description: "精确替换工作区已有 UTF-8 文件中的文字。oldString 须含原缩进和换行且唯一，除非显式 replaceAll。newString 为空表示删除。",
	parameters: Type.Object({
		path: Type.String({ minLength: 1 }),
		oldString: Type.String({ minLength: 1 }),
		newString: Type.String(),
		replaceAll: Type.Optional(Type.Boolean()),
	}),
	async execute(args, signal) {
		signal?.throwIfAborted();
		const path = await workspacePath(String(args.path), false);
		const oldText = String(args.oldString);
		const newText = String(args.newString);
		if (!oldText || oldText === newText) throw new Error("请提供非空旧文本和不同的新文本");
		const info = await stat(path);
		if (info.nlink > 1) throw new Error("不支持编辑硬链接文件");
		const bytes = await readFile(path, { signal });
		if (!isUtf8(bytes) || bytes.includes(0)) throw new Error("仅支持 UTF-8 文本文件");
		const content = bytes.toString("utf8");
		const first = content.indexOf(oldText);
		if (first < 0) throw new Error("旧文本未找到，请重新读取文件并核对缩进与换行");
		if (!args.replaceAll && content.indexOf(oldText, first + 1) >= 0) {
			throw new Error("存在多处匹配，请增加上下文定位唯一片段，或显式指定 replaceAll");
		}
		// 用回调返回原文，防止 $& 等 JS 替换标记意外展开。
		let count = 0;
		const updated = content.replaceAll(oldText, () => {
			count++;
			return newText;
		});

		// 同目录临时文件 + rename 防止半写。提交前再核对原文，不能消除最后的并发窗口。
		const temp = join(dirname(path), ".mini-pi-" + randomUUID());
		const file = await open(temp, "wx", 0o600);
		try {
			try {
				await file.writeFile(updated, { signal });
				await file.chmod(info.mode & 0o777);
			} finally {
				await file.close();
			}
			if (!(await readFile(path, { signal })).equals(bytes)) throw new Error("文件已变化，请重新读取后再编辑");
			signal?.throwIfAborted();
			await rename(temp, path);
		} catch (error) {
			await unlink(temp);
			throw error;
		}
		return "已编辑 " + args.path + "，替换 " + count + " 处";
	},
};
