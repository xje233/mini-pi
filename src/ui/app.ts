// L6 · 应用装配：追加式 transcript + 底部活动区（对照 pi 的 main-screen 模式）
//
// 与 pi 的差异（极简取舍）：
//  - 只做 main-screen：历史直接写进终端 scrollback，不维护全文档 diff / 滚动区
//  - 活动区（流式预览 + 状态 + 输入框）用行级清屏重绘，高度受终端行数约束
//  - 不做 Markdown / 备用屏 / 鼠标 / overlay；审批用单键 y/a/n
//
// 渲染不变量：
//  1. 每个 active 行都 pad 到终端宽度（避免残留字符）
//  2. 写 active 区时每行都带 \r\n，光标停在活动区下方；清除时上移 N 行再逐行清空
//  3. 整帧用 CSI 2026 同步输出包裹（防闪烁，pi 同款）

import type { AgentEvent } from "../agent/agent-loop.js";
import type { ApprovalAnswer } from "../agent/tool-registry.js";
import { ANSI, CLEAR_LINE, CURSOR_UP, SYNC_END, SYNC_START, fg } from "./ansi.js";
import { Editor } from "./editor.js";
import { padToWidth, truncateToWidth, wrapText } from "./width.js";

export interface TuiAppOptions {
	/** 状态栏左侧（模型名等） */
	title: string;
	/** busy 时的一行处理（命令/steering）：返回 true 表示已消费（不再进 steering 队列） */
	onBusyLine: (line: string) => boolean;
	/** Ctrl+C（busy 时）：由会话层触发 abort */
	onInterrupt?: () => void;
	write?: (data: string) => void;
	columns?: () => number;
	rows?: () => number;
	hint?: string;
}

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const DEFAULT_HINT = "/model 切换 · /trace 任务树 · /audit 审计 · /stop 中止 · exit 退出";

export class TuiApp {
	private readonly editor = new Editor();
	private readonly out: (data: string) => void;
	private readonly cols: () => number;
	private readonly rows: () => number;

	private title: string;
	private readonly hint: string;

	private activeLines: string[] = [];
	private streaming = "";
	private busy = false;
	private turnStartedAt = 0;
	private statusText = "";
	private toolStartedAt = 0;
	private toolName = "";

	private approval: { tool: string; argsPreview: string; resolve: (answer: ApprovalAnswer) => void } | null = null;
	private queue: string[] = [];
	private waiter: ((line: string | null) => void) | null = null;
	private closed = false;
	private renderTimer: NodeJS.Timeout | null = null;
	private statusTimer: NodeJS.Timeout | null = null;

	constructor(private readonly opts: TuiAppOptions) {
		this.out = opts.write ?? ((data) => process.stdout.write(data));
		this.cols = opts.columns ?? (() => process.stdout.columns || 80);
		this.rows = opts.rows ?? (() => process.stdout.rows || 24);
		this.title = opts.title;
		this.hint = opts.hint ?? DEFAULT_HINT;
		this.editor.onSubmit = (text) => this.submit(text);
	}

	setTitle(title: string): void {
		this.title = title;
		this.requestRender();
	}

	// —— 输入通道（替代 readline / LineQueue；语义与旧实现一致）——

	nextLine(): Promise<string | null> {
		if (this.closed) return Promise.resolve(null);
		const buffered = this.queue.shift();
		if (buffered !== undefined) return Promise.resolve(buffered);
		return new Promise((resolve) => {
			this.waiter = resolve;
		});
	}

	tryNext(): string | null {
		return this.queue.shift() ?? null;
	}

	requestApproval(request: { tool: string; argsPreview: string }): Promise<ApprovalAnswer> {
		return new Promise((resolve) => {
			this.approval = { ...request, resolve };
			this.requestRender();
		});
	}

	onKey(key: string): void {
		if (this.closed) return;
		if (this.approval) {
			const normalized = key.toLowerCase();
			if (key === "\x03" || key === "\x04") return this.resolveApproval("abort");
			if (normalized === "y") return this.resolveApproval("yes");
			if (normalized === "a") return this.resolveApproval("always");
			if (normalized === "n" || key === "\r") return this.resolveApproval("no");
			return; // 审批期间忽略其他键
		}
		if (key === "\x03") {
			if (this.busy) this.opts.onInterrupt?.();
			else this.close();
			return;
		}
		if (key === "\x04" && this.editor.text === "") {
			this.close();
			return;
		}
		this.editor.handleKey(key);
		this.requestRender();
	}

	// —— AgentEvent → transcript / 状态 ——

	onEvent(event: AgentEvent): void {
		switch (event.type) {
			case "turn_start":
				this.busy = true;
				this.turnStartedAt = Date.now();
				this.statusText = "思考中";
				this.streaming = "";
				this.startStatusTimer();
				this.requestRender();
				break;
			case "message_update":
				this.streaming += event.delta;
				this.requestRender();
				break;
			case "message_end":
				this.streaming = "";
				this.writeAssistantMessage(event.content);
				break;
			case "tool_execution_start":
				this.toolName = event.tool;
				this.toolStartedAt = Date.now();
				this.statusText = `执行 ${event.tool}`;
				this.writeTranscript([
					fg("gray", `  ⚙ ${event.tool} `) + fg("dim", truncateToWidth(event.argsPreview, Math.max(10, this.cols() - 10))),
				]);
				break;
			case "tool_execution_end": {
				const duration = Date.now() - this.toolStartedAt;
				const mark = event.isError ? fg("red", "✗") : fg("green", "✓");
				const detail = event.isError ? fg("red", "（错误已回填）") : fg("gray", `${duration}ms`);
				this.writeTranscript([`  ${mark} ${event.tool} ${detail}`]);
				this.statusText = "思考中";
				this.requestRender();
				break;
			}
			case "steering_applied":
				this.writeTranscript([
					fg("magenta", `  ↩ steering: ${truncateToWidth(event.content, Math.max(10, this.cols() - 14))}`),
				]);
				break;
			case "compaction_applied":
				this.writeTranscript([
					fg("gray", `  🗜 压缩：${event.tokensBefore} token → 摘要 + 保留 ${event.keptMessages.length} 条`),
				]);
				break;
			case "compaction_skipped":
				this.writeTranscript([fg("gray", `  🗜 压缩跳过：${event.reason}`)]);
				break;
			case "tools_changed":
				this.writeTranscript([
					fg("gray", `  🔧 工具变更 +${event.added.join(",")} -${event.removed.join(",")}`),
				]);
				break;
			case "limit_reached":
				this.writeTranscript([fg("yellow", `  ⛔ 已达最大轮次（${event.maxTurns}），进入强制收尾`)]);
				break;
			case "turn_end": {
				this.busy = false;
				this.stopStatusTimer();
				this.streaming = "";
				const label = event.reason === "completed" ? "完成" : event.reason === "aborted" ? "已中止" : "已达上限";
				const elapsed = ((Date.now() - this.turnStartedAt) / 1000).toFixed(1);
				this.writeTranscript([fg("gray", `  ─ ${label}（${elapsed}s）`)]);
				break;
			}
			case "agent_end":
				this.close();
				break;
			default:
				break; // message_appended 等由会话层处理（持久化），UI 不渲染
		}
	}

	// —— 渲染 ——

	/** 立即渲染（测试与启动时用；流式路径走 requestRender 合帧） */
	renderNow(): void {
		if (this.closed) return;
		this.clearActive();
		this.renderActive();
	}

	private requestRender(): void {
		if (this.renderTimer || this.closed) return;
		this.renderTimer = setTimeout(() => {
			this.renderTimer = null;
			this.renderNow();
		}, 16);
	}

	private submit(text: string): void {
		if (!text.trim()) return;
		this.writeTranscript([fg("blue", "› ") + text]);
		if (this.busy) {
			if (this.opts.onBusyLine(text)) return; // /stop、exit、/compact、/model 等已消费
			this.queue.push(text); // steering
			return;
		}
		this.queue.push(text);
		this.wake();
	}

	private wake(): void {
		const waiter = this.waiter;
		if (!waiter) return;
		this.waiter = null;
		waiter(this.queue.shift() ?? null);
	}

	private resolveApproval(answer: ApprovalAnswer): void {
		const pending = this.approval;
		if (!pending) return;
		this.approval = null;
		const label =
			answer === "yes" ? "已批准（本次）" : answer === "always" ? "已批准（本会话总是）" : answer === "abort" ? "已中止" : "已拒绝";
		this.writeTranscript([fg("gray", `  ${label}`)]);
		pending.resolve(answer);
	}

	private writeAssistantMessage(content: string): void {
		const width = Math.max(10, this.cols());
		const wrapped = wrapText(content, Math.max(10, width - 2));
		this.writeTranscript(wrapped.map((line, i) => (i === 0 ? fg("cyan", "🤖 ") : "   ") + line));
	}

	/** 追加进 scrollback：先清活动区 → 写历史行 → 重绘活动区 */
	private writeTranscript(lines: string[]): void {
		if (!lines.length) return;
		this.clearActive();
		let out = SYNC_START;
		for (const line of lines) out += `${line}\r\n`;
		out += SYNC_END;
		this.out(out);
		this.renderActive();
	}

	private renderActive(): void {
		const width = Math.max(10, this.cols());
		const lines = this.renderActiveLines(width);
		if (!lines.length) return;
		this.out(`${SYNC_START}${lines.map((line) => `${line}\r\n`).join("")}${SYNC_END}`);
		this.activeLines = lines;
	}

	/** 清除活动区：上移 N 行 → 逐行清空并下移，光标回到活动区下方 */
	private clearActive(): void {
		if (this.activeLines.length === 0) return;
		let out = CURSOR_UP(this.activeLines.length);
		for (let i = 0; i < this.activeLines.length; i++) out += `${CLEAR_LINE}\r\n`;
		this.out(out);
		this.activeLines = [];
	}

	private renderActiveLines(width: number): string[] {
		const lines: string[] = [];
		const maxRows = Math.max(8, this.rows());
		// 活动区预留：状态 1 + 输入框 3 + hint 1 = 5；流式预览吃剩余空间
		const streamMax = Math.max(1, maxRows - 6);
		if (this.streaming) {
			const tail = wrapText(this.streaming, width).slice(-streamMax);
			for (const line of tail) lines.push(padToWidth(line, width));
		}
		if (this.busy) {
			const elapsed = ((Date.now() - this.turnStartedAt) / 1000).toFixed(1);
			const spinner = SPINNER[Math.floor(Date.now() / 200) % SPINNER.length]!;
			lines.push(padToWidth(fg("gray", `${spinner} ${this.statusText || "执行中"} ${elapsed}s`), width));
		}
		if (this.approval) {
			const preview = truncateToWidth(this.approval.argsPreview, Math.max(10, width - 12));
			lines.push(padToWidth(fg("yellow", `[审批] ${this.approval.tool} ${preview}`), width));
			lines.push(padToWidth(fg("yellow", "  允许？(y=本次 / a=本会话总是 / n=拒绝)"), width));
		} else {
			const inner = Math.max(4, width - 2);
			lines.push(fg("gray", `┌${"─".repeat(inner)}┐`));
			lines.push(`${fg("gray", "│")}${this.editor.render(inner)[0] ?? ""}${fg("gray", "│")}`);
			lines.push(fg("gray", `└${"─".repeat(inner)}┘`));
		}
		lines.push(padToWidth(fg("gray", this.hint), width));
		return lines;
	}

	private startStatusTimer(): void {
		this.stopStatusTimer();
		this.statusTimer = setInterval(() => this.requestRender(), 250);
	}

	private stopStatusTimer(): void {
		if (this.statusTimer) {
			clearInterval(this.statusTimer);
			this.statusTimer = null;
		}
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.stopStatusTimer();
		if (this.renderTimer) {
			clearTimeout(this.renderTimer);
			this.renderTimer = null;
		}
		this.clearActive();
		this.out("\r\n");
		const waiter = this.waiter;
		this.waiter = null;
		waiter?.(null);
	}
}
