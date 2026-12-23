// L6 · 组件模型（对照 pi packages/tui/src/tui.ts 的唯一契约）
//
// 整个 UI 只有一个抽象：Component.render(width) 返回"已补齐到 width 的行数组"。
// 组件自己负责换行与 padding，父组件只做顺序拼接——这样行级 diff 可以直接比较字符串。

import { fg, type ColorToken } from "./ansi.js";
import { padToWidth, wrapText } from "./width.js";

export interface Component {
	render(width: number): string[];
	invalidate(): void;
}

/** 顺序拼接（pi 的 Container 就是 for 循环，没有布局系统） */
export class Container implements Component {
	private children: Component[] = [];

	add(child: Component): void {
		this.children.push(child);
	}

	clear(): void {
		this.children = [];
	}

	render(width: number): string[] {
		const lines: string[] = [];
		for (const child of this.children) lines.push(...child.render(width));
		return lines;
	}

	invalidate(): void {
		for (const child of this.children) child.invalidate();
	}
}

/** 多行文本：自动换行 + 右补空格 + 整行着色（缓存 key = text + width） */
export class Text implements Component {
	private text: string;
	private cached: { text: string; width: number; lines: string[] } | null = null;

	constructor(
		text = "",
		private readonly color?: ColorToken,
	) {
		this.text = text;
	}

	setText(text: string): void {
		if (text === this.text) return;
		this.text = text;
		this.cached = null;
	}

	render(width: number): string[] {
		const w = Math.max(1, width);
		if (this.cached && this.cached.text === this.text && this.cached.width === w) return this.cached.lines;
		const lines = wrapText(this.text, w).map((line) => {
			const padded = padToWidth(line, w);
			return this.color ? fg(this.color, padded) : padded;
		});
		this.cached = { text: this.text, width: w, lines };
		return lines;
	}

	invalidate(): void {
		this.cached = null;
	}
}

export class Spacer implements Component {
	constructor(private readonly lines = 1) {}

	render(): string[] {
		return Array.from({ length: this.lines }, () => "");
	}

	invalidate(): void {}
}

