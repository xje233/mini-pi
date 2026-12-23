// L6 · 可见宽度与换行（对照 pi packages/tui/src/utils.ts 的 visibleWidth/wrapText 简化版）
//
// 关键约束（pi 的教训）：所有 padding / 截断 / 换行必须走 visibleWidth，
// 否则一行算错宽度，差分渲染的定位就会逐帧漂移。CJK 与 emoji 按 2 列。

import { stripAnsi } from "./ansi.js";

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** East Asian Width 简化表：覆盖 CJK、全角标点与常见 emoji（pi 用完整区间 + RGI 判定） */
function graphemeWidth(grapheme: string): number {
	const cp = grapheme.codePointAt(0);
	if (cp === undefined) return 0;
	if (cp === 0x09) return 3;
	// 组合符 / 零宽字符
	if (cp >= 0x0300 && cp <= 0x036f) return 0;
	if (cp === 0x200b || cp === 0x200d || cp === 0xfeff) return 0;
	// emoji（保守按 2 列，避免流式输出时的折行漂移）
	if (cp >= 0x1f300 && cp <= 0x1faff) return 2;
	if (cp >= 0x2600 && cp <= 0x27bf) return 2;
	// CJK / 全角
	if (
		(cp >= 0x1100 && cp <= 0x115f) ||
		(cp >= 0x2e80 && cp <= 0xa4cf) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe30 && cp <= 0xfe4f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xffe6)
	) {
		return 2;
	}
	return 1;
}

export function visibleWidth(text: string): number {
	const plain = stripAnsi(text);
	let width = 0;
	for (const { segment } of segmenter.segment(plain)) width += graphemeWidth(segment);
	return width;
}

/** 按可见宽度截断（宽字符安全；超出时补省略号） */
export function truncateToWidth(text: string, maxWidth: number, ellipsis = "…"): string {
	if (visibleWidth(text) <= maxWidth) return text;
	const target = Math.max(0, maxWidth - visibleWidth(ellipsis));
	let out = "";
	let width = 0;
	for (const { segment } of segmenter.segment(stripAnsi(text))) {
		const w = graphemeWidth(segment);
		if (width + w > target) break;
		out += segment;
		width += w;
	}
	return out + ellipsis;
}

/** 纯文本换行（调用方负责整行着色；不做跨行 ANSI 状态续写） */
export function wrapText(text: string, width: number): string[] {
	const max = Math.max(1, Math.floor(width));
	const lines: string[] = [];
	for (const rawLine of text.split("\n")) {
		if (rawLine === "") {
			lines.push("");
			continue;
		}
		let line = "";
		let lineWidth = 0;
		for (const { segment } of segmenter.segment(rawLine)) {
			const w = graphemeWidth(segment);
			if (lineWidth + w > max && line) {
				lines.push(line);
				line = "";
				lineWidth = 0;
			}
			line += segment;
			lineWidth += w;
		}
		lines.push(line);
	}
	return lines;
}

/** 右补空格到指定宽度（Text/Editor 的行对齐靠它） */
export function padToWidth(line: string, width: number): string {
	return line + " ".repeat(Math.max(0, width - visibleWidth(line)));
}
