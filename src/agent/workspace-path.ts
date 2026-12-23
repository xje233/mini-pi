import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

// 以当前工作目录为边界。拒绝经父级链接跳出工作区，也不替换链接本身。
export async function workspacePath(path: string, directory: boolean, explorer = false) {
	if (explorer && path.split(sep).includes("..")) throw new Error("探索路径不能包含 ..");
	const root = await realpath(process.cwd());
	const target = resolve(root, path);
	const real = await realpath(target);
	const rel = relative(root, real);
	if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) throw new Error("路径超出工作区");
	if (explorer && target !== real) throw new Error("探索路径不能经过链接");
	if ((directory || explorer) && rel && rel.split(sep).some(part => part.startsWith(".") || part === "node_modules" || part === "dist")) {
		throw new Error("搜索目录不能位于隐藏目录、node_modules 或 dist 内");
	}
	const stat = await lstat(target);
	if (directory ? !stat.isDirectory() : !stat.isFile()) {
		throw new Error(directory ? "请指定普通目录" : "请指定已有普通文件");
	}
	if (explorer && !directory && stat.nlink !== 1) throw new Error("探索文件不能有多个硬链接");
	return target;
}
