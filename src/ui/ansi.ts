// L6 · 终端基础：ANSI 序列与颜色（对照 pi packages/tui/src/utils.ts 的极简裁剪）
// 只保留行级着色需要的 SGR、清行/上移光标、同步输出（CSI 2026，防闪烁）。

export const ANSI = {
	reset: "\x1b[0m",
	bold: "\x1b[1m",
	dim: "\x1b[2m",
	reverse: "\x1b[7m",
	red: "\x1b[31m",
	green: "\x1b[32m",
	yellow: "\x1b[33m",
	blue: "\x1b[34m",
	magenta: "\x1b[35m",
	cyan: "\x1b[36m",
	gray: "\x1b[90m",
} as const;

export type ColorToken = keyof typeof ANSI;

export const CSI = "\x1b[";
export const CLEAR_LINE = `${CSI}2K`;
export const CURSOR_UP = (count: number): string => `${CSI}${count}A`;
/** 同步输出：整帧原子提交，避免逐行重绘的闪烁（pi 同款） */
export const SYNC_START = "\x1b[?2026h";
export const SYNC_END = "\x1b[?2026l";
export const CURSOR_HIDE = "\x1b[?25l";
export const CURSOR_SHOW = "\x1b[?25h";
export const PASTE_START = "\x1b[200~";
export const PASTE_END = "\x1b[201~";

/** 匹配 CSI / OSC / APC 序列（用于宽度计算与截断前的剥离） */
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\/g;

export function stripAnsi(text: string): string {
	return text.replace(ANSI_RE, "");
}

export function fg(color: ColorToken, text: string): string {
	return `${ANSI[color]}${text}${ANSI.reset}`;
}
