// L6 · 单行输入编辑器（对照 pi packages/tui/src/components/editor.ts 的极简裁剪）
//
// 保留：grapheme 级光标移动、历史（↑↓）、行首/行尾、Ctrl+A/E/U/K/W、退格/删除、
// 水平滚动窗口、反色光标。不做多行、补全下拉、undo/kill-ring、鼠标。

import { ANSI } from "./ansi.js";
import type { Component } from "./components.js";
import { padToWidth, truncateToWidth, visibleWidth } from "./width.js";

export class Editor implements Component {
	text = "";
	cursor = 0;
	history: string[] = [];
	onSubmit: ((text: string) => void) | null = null;

	private historyIndex = -1;
	private draft = "";

	render(width: number): string[] {
		const inner = Math.max(1, width - 2); // "› " 前缀占 2 列
		const start = this.windowStart(inner);
		const windowText = truncateToWidth(this.text.slice(start), inner, "");
		const cursorInWindow = Math.max(0, this.cursor - start);
		const before = windowText.slice(0, Math.min(cursorInWindow, windowText.length));
		const at = windowText[cursorInWindow] ?? " ";
		const after = windowText.slice(cursorInWindow + 1);
		const content = `${before}${ANSI.reverse}${at}${ANSI.reset}${after}`;
		return [padToWidth(`› ${content}`, width)];
	}

	invalidate(): void {}

	handleKey(key: string): void {
		switch (key) {
			case "\r":
				this.submit();
				return;
			case "\x7f":
			case "\b":
				this.deleteBefore();
				return;
			case "\x1b[D":
				this.cursor = this.prevIndex(this.cursor);
				return;
			case "\x1b[C":
				this.cursor = this.nextIndex(this.cursor);
				return;
			case "\x1b[A":
				this.navigateHistory(-1);
				return;
			case "\x1b[B":
				this.navigateHistory(1);
				return;
			case "\x1b[H":
			case "\x1b[1~":
				this.cursor = 0;
				return;
			case "\x1b[F":
			case "\x1b[4~":
				this.cursor = this.text.length;
				return;
			case "\x1b[3~":
				this.deleteAt();
				return;
			case "\x01": // Ctrl+A
				this.cursor = 0;
				return;
			case "\x05": // Ctrl+E
				this.cursor = this.text.length;
				return;
			case "\x0b": // Ctrl+K：删到行尾
				this.text = this.text.slice(0, this.cursor);
				return;
			case "\x15": // Ctrl+U：清空
				this.text = "";
				this.cursor = 0;
				return;
			case "\x17": // Ctrl+W：删前一个词
				this.deleteWord();
				return;
			case "\x03": // Ctrl+C
			case "\x04": // Ctrl+D
				return; // 由 App 处理（退出/中止）
		}
		if (key.startsWith("\x1b")) return; // 未识别序列
		const cp = key.codePointAt(0);
		if (cp !== undefined && cp >= 0x20) this.insert(key);
	}

	private submit(): void {
		const text = this.text;
		this.text = "";
		this.cursor = 0;
		this.historyIndex = -1;
		this.draft = "";
		if (text.trim()) {
			this.history.push(text);
			if (this.history.length > 100) this.history.shift();
		}
		this.onSubmit?.(text);
	}

	private insert(text: string): void {
		this.text = this.text.slice(0, this.cursor) + text + this.text.slice(this.cursor);
		this.cursor += text.length;
	}

	private deleteBefore(): void {
		if (this.cursor <= 0) return;
		const prev = this.prevIndex(this.cursor);
		this.text = this.text.slice(0, prev) + this.text.slice(this.cursor);
		this.cursor = prev;
	}

	private deleteAt(): void {
		if (this.cursor >= this.text.length) return;
		const next = this.nextIndex(this.cursor);
		this.text = this.text.slice(0, this.cursor) + this.text.slice(next);
	}

	private deleteWord(): void {
		if (this.cursor <= 0) return;
		let index = this.cursor;
		while (index > 0 && /\s/.test(this.text[index - 1]!)) index--;
		while (index > 0 && !/\s/.test(this.text[index - 1]!)) index--;
		this.text = this.text.slice(0, index) + this.text.slice(this.cursor);
		this.cursor = index;
	}

	private navigateHistory(direction: 1 | -1): void {
		if (this.history.length === 0) return;
		if (this.historyIndex === -1) {
			this.draft = this.text;
			this.historyIndex = this.history.length - 1;
		} else {
			this.historyIndex += direction;
			if (this.historyIndex < 0) this.historyIndex = 0;
			if (this.historyIndex >= this.history.length) this.historyIndex = -1;
		}
		this.text = this.historyIndex === -1 ? this.draft : this.history[this.historyIndex]!;
		this.cursor = this.text.length;
	}

	/** 水平滚动：保证光标可见（按可见宽度而非字符数） */
	private windowStart(inner: number): number {
		if (visibleWidth(this.text) <= inner) return 0;
		let start = 0;
		const maxBefore = Math.max(0, inner - 1);
		while (start < this.cursor && visibleWidth(this.text.slice(start, this.cursor)) > maxBefore) {
			start = this.nextIndex(start);
		}
		return start;
	}

	private prevIndex(index: number): number {
		if (index <= 0) return 0;
		const code = this.text.charCodeAt(index - 1);
		return code >= 0xdc00 && code <= 0xdfff ? Math.max(0, index - 2) : index - 1;
	}

	private nextIndex(index: number): number {
		if (index >= this.text.length) return this.text.length;
		const code = this.text.charCodeAt(index);
		return code >= 0xd800 && code <= 0xdbff ? Math.min(this.text.length, index + 2) : index + 1;
	}
}
