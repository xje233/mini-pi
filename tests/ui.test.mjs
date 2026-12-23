// L6 UI 回归：可见宽度 / 换行 / 按键解析 / 编辑器 / App 渲染与审批
import { visibleWidth, wrapText, truncateToWidth, padToWidth } from "file:///home/xje/workplace/mini-pi/src/ui/width.ts";
import { stripAnsi } from "file:///home/xje/workplace/mini-pi/src/ui/ansi.ts";
import { parseKey } from "file:///home/xje/workplace/mini-pi/src/ui/terminal.ts";
import { Editor } from "file:///home/xje/workplace/mini-pi/src/ui/editor.ts";
import { Text } from "file:///home/xje/workplace/mini-pi/src/ui/components.ts";
import { TuiApp } from "file:///home/xje/workplace/mini-pi/src/ui/app.ts";

let failures = 0;
const check = (name, ok, detail = "") => {
	console.log(`${name}: ${ok ? "✅" : "❌"}${detail ? ` ${detail}` : ""}`);
	if (!ok) failures++;
};
const model = { provider: "t", modelId: "t" };

// —— 1：可见宽度（CJK 2 列 / ANSI 剥离 / emoji）——
{
	check("1a 中文按 2 列", visibleWidth("中文abc") === 7, `${visibleWidth("中文abc")}`);
	check("1b ANSI 不占宽", visibleWidth("\x1b[31m红\x1b[0m") === 2);
	check("1c emoji 按 2 列", visibleWidth("😀") === 2, `${visibleWidth("😀")}`);
}

// —— 2：换行 / 截断 / 补齐 ——
{
	check("2a 英文换行", JSON.stringify(wrapText("abcdef", 3)) === JSON.stringify(["abc", "def"]));
	check("2b 中文换行", JSON.stringify(wrapText("中文中文", 4)) === JSON.stringify(["中文", "中文"]));
	check("2c 截断宽字符安全", truncateToWidth("abc中文", 5) === "abc…", truncateToWidth("abc中文", 5));
	check("2d 补齐到宽度", visibleWidth(padToWidth("中文", 10)) === 10);
}

// —— 3：Text 组件（每行恰好 width 宽，缓存可失效）——
{
	const text = new Text("你好世界你好世界", "gray");
	const lines = text.render(8);
	check("3 Text 渲染", lines.length === 2 && lines.every((line) => visibleWidth(line) === 8), `lines=${lines.length}`);
	text.setText("新");
	check("3b setText 失效缓存", text.render(8)[0].includes("新"));
}

// —— 4：按键解析（CSI 序列 / 中文 / emoji / 不完整序列）——
{
	check("4a 方向键", JSON.stringify(parseKey("\x1b[A")) === JSON.stringify(["\x1b[A", ""]));
	check("4b 不完整序列等待", parseKey("\x1b[") === null);
	check("4c 中文单字", parseKey("中")[0] === "中");
	check("4d emoji 不劈开", parseKey("😀")[0] === "😀");
}

// —— 5：Editor（输入 / 光标 / 退格 / 历史 / 提交 / 滚动）——
{
	const editor = new Editor();
	const submitted = [];
	editor.onSubmit = (text) => submitted.push(text);
	for (const ch of "abc") editor.handleKey(ch);
	editor.handleKey("\x1b[D"); // ←
	editor.handleKey("X");
	check("5a 光标插入", editor.text === "abXc", editor.text);
	editor.handleKey("\x7f"); // 退格删除 X
	check("5b 退格", editor.text === "abc", editor.text);
	editor.handleKey("\x01"); // Ctrl+A 行首
	editor.handleKey("中");
	check("5c 行首插入中文", editor.text === "中abc");
	editor.handleKey("\r");
	editor.handleKey("second");
	editor.handleKey("\r");
	editor.handleKey("\x1b[A"); // ↑ 历史
	check("5d 历史回填", editor.text === "second", editor.text);
	check("5e 提交回调", JSON.stringify(submitted) === JSON.stringify(["中abc", "second"]));
	editor.text = "x".repeat(100);
	editor.cursor = 100;
	const line = editor.render(20)[0];
	check("5f 水平滚动 + 行宽", visibleWidth(line) === 20 && line.includes("x"));
}

// —— 6：App 渲染 / 事件 / 输入 / steering / 审批 ——
{
	const chunks = [];
	const app = new TuiApp({
		title: "t/t",
		onBusyLine: (line) => line === "/stop",
		write: (data) => chunks.push(data),
		columns: () => 40,
		rows: () => 20,
	});
	const lastFrame = () => chunks.slice(-3).join("");

	app.renderNow();
	check("6a 初始帧：输入框 + 提示", chunks.join("").includes("┌") && chunks.join("").includes("›") && chunks.join("").includes("/trace"));

	app.onEvent({ type: "turn_start", input: "任务" });
	app.renderNow();
	check("6b busy 状态行", lastFrame().includes("思考中"));

	app.onEvent({ type: "message_update", delta: "流式内容", model });
	app.renderNow();
	check("6c 流式预览", lastFrame().includes("流式内容"));

	app.onEvent({ type: "message_end", content: "你好世界", model });
	check("6d message_end 固化进 transcript", stripAnsi(chunks.join("")).includes("🤖 你好世界"));

	app.onEvent({ type: "tool_execution_start", tool: "write_file", argsPreview: '{"path":"a"}' });
	app.onEvent({ type: "tool_execution_end", tool: "write_file", isError: false });
	const plain = stripAnsi(chunks.join(""));
	check("6e 工具行", plain.includes("⚙ write_file") && plain.includes("✓ write_file"));

	// busy 时提交：非命令 → steering 队列
	app.onKey("s");
	app.onKey("t");
	app.onKey("\r");
	check("6f busy 时输入进 steering", app.tryNext() === "st");

	// 审批：单键 y
	const pending = app.requestApproval({ tool: "run_command", argsPreview: '{"command":"date"}' });
	app.renderNow();
	const approvalFrame = chunks.slice(-3).join("");
	app.onKey("y");
	const answer = await pending;
	check("6g 审批渲染 + y 批准", approvalFrame.includes("[审批] run_command") && answer === "yes");

	app.onEvent({ type: "turn_end", reason: "completed" });
	check("6h 回合结束写 transcript", chunks.join("").includes("完成"));

	app.close();
	check("6i close 后 nextLine 返回 null", (await app.nextLine()) === null);
}

// —— 7：App 空闲提交 → nextLine ——
{
	const chunks = [];
	const app = new TuiApp({
		title: "t",
		onBusyLine: () => false,
		write: (data) => chunks.push(data),
		columns: () => 30,
		rows: () => 12,
	});
	const linePromise = app.nextLine();
	for (const ch of "hi") app.onKey(ch);
	app.onKey("\r");
	const line = await linePromise;
	check("7 空闲提交唤醒 nextLine", line === "hi", line);
	app.close();
}

console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
if (failures) process.exitCode = 1;
