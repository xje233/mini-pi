// L6 · 终端控制：raw mode、按键解析、resize（对照 pi packages/tui/src/terminal.ts 极简版）
//
// 与 pi 的差异：不做 Kitty 键盘协议、鼠标、OSC 查询、ESC 超时；只支持
// 常见的 CSI 方向键/Home/End/Delete 与 bracketed paste。非 TTY 不启用本模块。

import { PASTE_END, PASTE_START } from "./ansi.js";

export type KeyHandler = (key: string) => void;

/**
 * 从缓冲区解析一个按键：返回 [key, 剩余 buffer]；null 表示序列不完整，等待下一个 chunk。
 * 普通字符按 code point 返回（中文/emoji 不会被劈开）。
 */
export function parseKey(buffer: string): [string, string] | null {
	if (buffer.startsWith("\x1b")) {
		// CSI 序列：\x1b[ 参数 终止字符
		const match = /^\x1b\[[0-9;]*[A-Za-z~]/.exec(buffer);
		if (match) return [match[0], buffer.slice(match[0].length)];
		if (buffer.length < 3) return null; // 等后续 chunk（如 \x1b[1;5D）
		// 其他 ESC 序列（Alt+键等）：简化处理，吞掉 ESC 前缀
		return [buffer.slice(0, 2), buffer.slice(2)];
	}
	const cp = buffer.codePointAt(0);
	if (cp === undefined) return null;
	const char = String.fromCodePoint(cp);
	return [char, buffer.slice(char.length)];
}

export class Terminal {
	private wasRaw = false;
	private keyBuffer = "";
	private onKey: KeyHandler | null = null;
	private resizeListener: (() => void) | null = null;
	private dataListener: ((chunk: string) => void) | null = null;

	constructor(private readonly writeFn: (data: string) => void = (data) => process.stdout.write(data)) {}

	get columns(): number {
		return process.stdout.columns || Number(process.env.COLUMNS) || 80;
	}

	get rows(): number {
		return process.stdout.rows || Number(process.env.LINES) || 24;
	}

	start(onKey: KeyHandler, onResize: () => void): void {
		this.onKey = onKey;
		this.wasRaw = process.stdin.isRaw ?? false;
		process.stdin.setRawMode?.(true);
		process.stdin.setEncoding("utf8");
		process.stdin.resume();
		this.dataListener = (chunk: string) => this.feed(chunk);
		process.stdin.on("data", this.dataListener);
		this.resizeListener = onResize;
		process.stdout.on("resize", this.resizeListener);
		this.writeFn("\x1b[?2004h"); // bracketed paste
	}

	stop(): void {
		this.writeFn("\x1b[?2004l");
		if (this.dataListener) process.stdin.off("data", this.dataListener);
		if (this.resizeListener) process.stdout.off("resize", this.resizeListener);
		process.stdin.setRawMode?.(this.wasRaw);
	}

	write(data: string): void {
		this.writeFn(data);
	}

	/**
	 * 粘贴处理：完整粘贴块折成单行（换行 → 空格）后逐字符送入；
	 * 不完整的块等待下一个 chunk。这样 Editor 不会把粘贴内容当成多次提交。
	 */
	private feed(chunk: string): void {
		this.keyBuffer += chunk;
		for (;;) {
			const start = this.keyBuffer.indexOf(PASTE_START);
			if (start < 0) break;
			const end = this.keyBuffer.indexOf(PASTE_END, start + PASTE_START.length);
			if (end < 0) return;
			const before = this.keyBuffer.slice(0, start);
			const content = this.keyBuffer.slice(start + PASTE_START.length, end).replace(/\r?\n/g, " ");
			const after = this.keyBuffer.slice(end + PASTE_END.length);
			this.keyBuffer = before;
			this.drain();
			for (const char of content) this.onKey?.(char);
			this.keyBuffer = after;
		}
		this.drain();
	}

	private drain(): void {
		while (this.keyBuffer.length > 0) {
			const parsed = parseKey(this.keyBuffer);
			if (!parsed) return;
			const [raw, rest] = parsed;
			this.keyBuffer = rest;
			// raw mode 下不同终端把 Enter 送成 \r 或 \n（如通过 pty/管道）：统一为 \r
			this.onKey?.(raw === "\n" ? "\r" : raw);
		}
	}
}
