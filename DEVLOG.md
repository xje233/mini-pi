# 实现日志（DEVLOG）

> 记录 mini-pi 每个已实现功能：做了什么、关键设计决策、与 pi 源码的对照。
> 新条目追加在最下方。

---

## F1 · 一层 Agent Loop（2026-09-25，commit 101535b）

**做了什么**

最小可用的 agent 主循环：拼接 system prompt + 对话历史发给 LLM，
把回复存回历史并输出，循环等待下一条用户输入，`exit` / EOF 退出。

**代码结构**

```
src/ai/index.ts        # ChatMessage 类型 + StreamFn 契约 + OpenAI 兼容 fetch 实现
src/agent/agent-loop.ts# agentLoop()：while 循环 + AgentEvent 事件
src/main.ts            # readline UI，循环不感知 UI
```

**关键设计决策（对照 pi）**

1. **systemPrompt 与对话历史分离**：不在历史里塞 system 消息，
   每次在 LLM 调用边界才拼接 `[{system}, ...history]`
   （pi：`AgentState.systemPrompt` 与 `AgentState.messages` 分离，
   `agent-loop.ts` 注释"Transforms to Message[] only at the LLM call boundary"）。
2. **循环只依赖 `StreamFn` 函数类型**，不依赖任何具体 provider
   （pi：`packages/agent/src/types.ts:33` 的 `StreamFn`，agent 包对 ai 包零硬编码）。
3. **哑内核 + 事件流**：循环不打印任何东西，只发 `agent_start` / `turn_start` /
   `message_end` / `agent_end` 事件，UI 逻辑全在 `main.ts` 的 `onEvent` 回调
   （pi：10 种 `AgentEvent`，`packages/agent/src/types.ts:485`）。

**使用方式**

```bash
npm start                # 交互模式，/model 看模型，exit 退出
```

**验证**：typecheck 通过；管道输入冒烟测试真实调用 DeepSeek 成功、退出码 0。

---

## F2 · 多模型注册与运行时切换（2026-09-26，commit 101535b）

**做了什么**

同一会话内可在多个 LLM provider 之间切换：启动时自动选第一个配了 Key 的模型，
对话中用 `/model <provider/modelId>` 随时切换，下一轮立即生效；
每条 assistant 回复带 `[provider/modelId]` 标签，历史消息记录生成它的模型。

**代码结构**

```
src/ai/models.ts       # MODELS 注册表 + resolveModel() 二级寻址 + resolveApiKey()
src/ai/index.ts        # StreamFn 增加 model 参数，按 model.baseUrl/apiModel 发请求
src/agent/agent-loop.ts# currentModel 状态 + /model 命令 + model_change 事件
.env                   # 每个 provider 一个 Key：DEEPSEEK_API_KEY / GLM_API_KEY / MOONSHOT_API_KEY
```

**关键设计决策（对照 pi）**

1. **Provider 是声明式注册，不是运行时探测**：注册表条目自带
   `provider / baseUrl / apiKeyEnv`，启动"识别"只是遍历注册表查哪个 env 有值。
   生产版（pi）不做自动猜测，默认模型来自配置或会话恢复——隐式回退是学习便利项。
2. **二级寻址 `provider/modelId`**，不做全局唯一字符串
   （pi：`Models.getModel(provider, id)`，`packages/ai/src/models.ts:471`；
   解析顺序：全串 → 按 `/` 拆开 → 裸 id（歧义拒绝），对照 `model-resolver.ts:88`）。
3. **API Key 按 provider 命名空间化共存**，一个 `.env` 存多个 Key
   （pi：`packages/ai/src/env-api-keys.ts` 的 provider→env 映射表）。
4. **切换模型 = 改一个状态引用，历史零特殊处理**：统一消息格式对 provider 中立，
   同一会话混用多家模型合法；每条 assistant 消息记录自己的来源
   （pi：`AgentSession.setModel()` 核心就一行 `state.model = model`，
   `agent-session.ts:2118`；`AssistantMessage` 自带 provider/model 字段，
   `packages/ai/src/types.ts:542`；会话追加 `model_change` 条目，
   `session-manager.ts:1228`）。

**使用方式**

```bash
npm start                 # 自动选第一个有 Key 的模型
npm start glm/glm-4.6     # 指定初始模型
/model                    # 列出全部模型与当前模型
/model kimi/kimi-k2       # 切换，下一轮生效
```

**验证**：typecheck 通过；真实调用 DeepSeek 成功；`/model` 列表与切换、
未配 Key 模型的友好报错均正常。

**未尽事项**（后续阶段补齐）：`model_change` 持久化到会话文件（阶段 4）、
流式输出与统一重试契约（阶段 3）、自定义 provider 配置文件（对照 pi 的 models.json）。

**踩坑记录（已知问题，2026-09-26 复盘）**

1. **架构腐化**：`/model` 的解析与 `console.log` 写在了 agentLoop 里，违反
   "哑内核"原则。pi 的命令在会话层拦截（slash-commands.ts），到不了循环。
2. **无 auth 预检**：`/model` 切换总"成功"，第一次发消息才报缺 Key。
   pi 的 `setModel()` 第一步就是 `checkAuth()`（agent-session.ts:2118）。
   教训：切换类操作失败要发生在动作前（preflight），不是动作后。
3. **缺 contextWindow 元数据**：长历史从大窗口模型切到小窗口模型（如
   256k→128k）会直接 400 超上下文。pi 的 Model 带 contextWindow/maxTokens，
   compaction 阈值靠它计算（compaction.ts:246）。没有它，阶段 4 无法做。
4. **API 方言差异没有出口**：全走一条 OpenAI 兼容路径，deepseek-reasoner 的
   reasoning_content 被丢弃，GLM thinking 开关无法表达。pi 用每协议一个适配器
   （packages/ai/src/api/*）+ 每 model 一组 compat 开关（types.ts:1107）解决。
5. **模型目录硬编码会腐烂**：kimi-k2-0905-preview 这类带日期的命名、模型
   弃用/上新都要求改代码。pi 的目录是生成的（models.generated.ts），
   且有 models.json 自定义通道——目录应该是数据，不是代码。
6. **歧义静默失败**：裸 id 匹配多个时返回 undefined，报"未知模型"但实际是
   "有歧义"，两种错误应区分报错（pi：model-resolver.ts:136 显式拒绝并列候选）。
   另：LLM_API_KEY 的 deepseek 专属回退是隐式行为，可调试性差。

**三条归纳（面试视角）**：能力/元数据必须跟模型走；切换类操作要 preflight；
目录是数据、命令属于会话层。

**修复状态（2026-09-26）**：问题 1（命令上移会话层，状态归 `AgentState`）、
2（auth 预检）、6（ResolveResult 区分 not_found/ambiguous）已修复；
另按 ERR-003 修复了请求超时缺失与 readline 丢行/EOF 挂起（LineQueue）。
3/4/5 留待阶段 3/4（compat、contextWindow、模型目录数据化）。

---

## F3 · 工具调用（2026-09-27）

**做了什么**

agent 从"聊天机器人"升级为能动手的 agent：模型可以在一轮任务内连续调用
多个工具（write/read/list/run_command），结果回填后继续推理，直到它认为任务
完成才输出总结。端到端验证：模型自主串行 4 次工具调用完成"创建→确认→删除"。

**代码结构**

```
src/ai/index.ts        # ChatMessage 扩展 toolCalls/toolResult 角色；toWire() 调用边界转换
src/agent/tools.ts     # AgentTool 接口 + 4 个内置工具（read_file/write_file/list_dir/run_command）
src/agent/agent-loop.ts# 双层循环：外层等用户，内层跑工具直到模型不再要工具
```

**关键设计决策（对照 pi）**

1. **双层循环**：外层 = 一条用户输入一个任务；内层 = 工具循环，
   "模型不要工具"是唯一出口（pi：`runLoop` 的内层 while，agent-loop.ts L182）。
2. **工具接口分层**：`AgentTool`（带 execute，留在 agent 包）↔ `ToolSchema`
   （纯 wire 描述，才允许进 ai 包）。循环只把
   `{name, description, parameters}` 三元组传给 StreamFn——pi 同样把
   wire 层的 `Tool`（typebox schema）与带 `execute` 的 `AgentTool` 分开
   （packages/agent/src/types.ts:443）。
3. **消息格式中立 + 边界转换**：内部统一 `toolResult` 角色（含 toolCallId/
   isError），`toWire()` 在出网时才转成 OpenAI 的 `{role:"tool",
   tool_call_id}`——这正是"调用边界转换"原则第一次发挥实际作用：
   换 Anthropic 协议时只需改 toWire，历史与循环零改动。
4. **错误契约**：工具抛错不在循环里炸，而是 `isError: true` + 错误文本回填，
   让模型看到并自己修（pi 的 `createToolResultMessage` 同款哲学）；
   `run_command` 的非零退出码也按"结果"处理（stderr 回填）。
5. **未做（按学习计划刻意留白）**：参数 schema 校验（pi 的
   `validateToolArguments`）、prepare→execute→finalize 三段式与
   before/afterToolCall 钩子、权限检查（阶段 5）、并行工具执行
   （pi 的 sequential/parallel 两种 executionMode）。

**踩坑实验（2026-09-27，详见 ERRORS.md ERR-004/005）**：无校验参数边界实测
——漏传 path 会真实创建名为 `undefined` 的文件、对象参数静默变
`[object Object]`、二进制乱码进上下文；模型方言实测——reasoner 已支持
tools（历史结论过时），但响应携带的 `reasoning_content` 被我们静默丢弃。
结论：校验层 + compat 能力清单是阶段 2 后半/阶段 3 的硬需求。

**验证**：typecheck 通过；真实任务端到端（创建/读取/删除文件）成功，
模型自主多轮工具调用后正确收尾，exit 0。

---

## F4 · 参数校验与友好错误（2026-09-28）

**做了什么**

给工具调用加 prepare 阶段的参数校验：可选参数 null 归一化 → 类型强转
（"123"→123）→ typebox 严格校验。失败时工具不执行，生成格式化的
友好错误文本作为 isError 结果回填给 LLM。

**代码结构**

```
src/agent/validation.ts    # validateToolArguments：归一化/强转/校验/错误格式化
src/agent/agent-loop.ts    # 执行前插入校验，失败走 isError 回填短路径
```

**关键设计决策（对照 pi）**

1. **校验位置在执行之前**（pi：`prepareToolCall` → `validateToolArguments`，
   packages/ai/src/utils/validation.ts:317）——参数垃圾最多走一轮模型往返，
   永远到不了文件系统（ERR-004 的"创建 undefined 文件"从此不可能）。
2. **两层宽容度**：`Value.Convert` 先做强转（模型给数字 path、字符串布尔
   是常态，能救就救），`Value.Check` 再严格把关——pi 同款"先 Convert 后 Check"。
3. **错误文本是给模型的提示词**：逐条列出 `- /path: Expected string` +
   完整收到的参数 + 修正指令。端到端验证：诱导模型漏传 path，它收到错误后
   自行读懂、补全参数重试成功——自愈闭环成立。
4. **structuredClone 隔离**：校验/强转不污染原始 toolCall（pi 同款）。

**验证**：typecheck 通过；ERR-004 五个用例全部按预期拦截/强转；
端到端自愈测试（故意漏传 path → 收错 → 修正重试 → 文件创建成功）通过。

---

## F5 · 截断保护（2026-09-30）

**做了什么**

停止原因（`finish_reason`）从 provider 响应一路透传到循环层；
当 `stopReason === "length"`（输出撞上 token 上限）时，本轮所有 tool_calls
**一律不执行**，逐个回填 isError 结果，让模型重新发起完整调用。

**代码结构**

```
src/ai/index.ts         # AssistantReply.stopReason 透传 finish_reason；支持 LLM_MAX_TOKENS
src/agent/agent-loop.ts # 内层循环的截断保护分支（对照 pi failToolCallsFromTruncatedMessage）
```

**关键设计决策（对照 pi，agent-loop.ts:475）**

1. **为什么必须整体拒绝**：流式参数拼装的 JSON 可能"语法合法、schema 通过，
   但值被静默截断"（截在字符串值内部）——无法区分哪个 call 完整，
   所以宁枉勿纵，一个都不执行。
2. **但每个 call 都要回填**：协议要求 tool_call_id 配对，不回填会导致
   下一轮请求 400（协议毒化）；错误文本 = 原因 + 补救动作
   （重新调用 / 拆分大参数）。
3. **停止原因是独立信源**：截断与否由 provider 声明的元数据决定，
   不能靠的内容猜测；校验层救不了它（schema 描述形状，描述不了完整性）。
4. **请求侧配合**：新增 `LLM_MAX_TOKENS` 控制输出上限——反馈（回填错误）
   与配置（上限）双侧夹住，问题才算真正关闭。

**验证**：typecheck 通过；mock 测试（stopReason=length + 2 个截断 call）
确认 execute 调用 0 次、两个 call 均回填 isError、循环正常继续并结束；
真机验证 `finish_reason` 透传（正常=stop，`LLM_MAX_TOKENS=20` 长输出=length）。

**新发现的缺口（待办）**：循环没有最大迭代次数保护——若模型陷入
"失败→重试→再失败"的循环，会无限消耗额度（pi 在更高层的会话/运行时有
驱动层控制）。阶段 4 做失败恢复时应一并处理。

---

## F6 · Steering（2026-09-30）

**做了什么**

agent 执行期间用户输入不再丢失：新输入缓存在会话层（LineQueue），
内层循环在每个回合边界（工具结果回填后、下一次 LLM 调用前）轮询
`getSteeringMessages`，取到的消息作为普通 user 消息注入。one-at-a-time
语义（每回合最多注入一条，对齐 pi 默认 QueueMode）。执行期间输入
`exit` 转换为"当前回合结束后退出"。

**代码结构**

```
src/agent/agent-loop.ts  # AgentLoopConfig.getSteeringMessages 钩子 + 回合边界轮询注入
src/main.ts              # LineQueue.tryNext() 非阻塞取行；exit→quitRequested 转换
```

**关键设计决策（对照 pi）**

1. **不套第三层循环**：steering = 两条 FIFO 队列 + 回合边界的固定轮询点
   （pi: agent-loop.ts:294；另有进入循环前 L174 与 prepareNextTurn 后 L203
   两处补查，mini-pi 简化为一处）。
2. **注入点收敛在回合边界**：不中止流式输出、不打断 in-flight 工具
   （pi 中那是独立的 abort 通道：Esc → AbortController 贯穿流式与工具执行，
   mini-pi 暂未实现）。工具批次必须整体跑完才轮询——并行批次的中途插入
   会让结果配对变复杂，pi 也选择不做。
3. **轮询必须在 break 之前**：内层循环条件等价于
   `hasMoreToolCalls || pendingMessages.length > 0`（pi L182）——
   纯文本回复 + 队列有消息时也要再跑一回合，否则 steering 被吞掉。
4. **one-at-a-time**：多条插入按 FIFO 每回合消费一条，每条独立影响一次
   推理，避免一次性灌入互相矛盾的多条消息（pi 默认行为）。
5. **退出信号分层**：执行期间 `exit` 由会话层转成 quitRequested，
   循环层只认 getUserMessage 的 null（mock 测试曾因违反此约定死循环）。
6. **未实现（对照 pi 的差距）**：followUp 队列（agent 本该停时才消费）、
   all 模式、abort 硬中断、UI 队列展示与取回（pi 的 Esc 退回编辑器）。

**验证**：typecheck 通过；mock 验证（注入时序、请求 2 含 steering 消息、
两条排队消息各占一回合、正常退出）；真机端到端（`sleep 8` 执行中第 3 秒
插入 steering → 回合边界注入 → 模型总结包含指定语句，exit 0）。

---

## F7 · Abort 硬中断 + 迭代上限（2026-10-01）

**做了什么**

① `signal` 贯穿全链路：`getSignal()` 提供 AbortSignal → `StreamFn`（fetch
取消，`AbortSignal.any` 合并超时与用户取消两个源）→ `tool.execute`
（`run_command` 传入 exec 的 signal，abort 时 kill 子进程）。会话层 `/stop`
触发，立即生效，不经过消息队列。② 单任务 LLM 回合数超 `maxTurns`（默认
30，`MAX_TURNS` 可调）后强制收尾：注入系统提示给模型一次纯总结机会，
若仍要工具则拒绝执行并结束。

**关键设计决策（对照 pi）**

1. **abort 与 steering 是两条独立通道**：steering 走消息队列在回合边界生效；
   abort 走 AbortSignal 立即生效（pi：Esc → `Agent.abort()` →
   `activeRun.abortController.abort()`，interactive-mode.ts:2966）。
2. **硬中断也守协议**：被中止的工具回填 `isError: "Operation aborted"`
   结果（pi 同款），tool_call 配对永不破坏。
3. **abort ≠ 会话销毁**：`turn_end(aborted)` 后回到提示符，会话继续
   （pi：abort 结束本次 run，不销毁 session）。
4. **abort 优先于 steering**：中止后跳过 steering 轮询，排队消息不注入。
5. **迭代上限的柔性设计**：超限时不是直接掐死，而是注入系统提示 + 给模型
   一个纯总结回合（forceStop 标志）；若模型仍要工具才硬结束
   （`turn_end(max_turns)`）。
6. **abort 触发点在会话层行观察者**：LineQueue 的 onLine 回调在行到达时
   同步判断 `/stop`（busy 时消费该行并 abort），保证即时性。

**验证**：typecheck 通过；mock 两条用例（工具执行中 abort：execute 立即
收到 abort 信号、回填 isError、turn_end(aborted)、会话存活；maxTurns=3
失控模型：3 回正常执行 + limit_reached + 强制收尾回合 + turn_end(max_turns)）；
真机端到端（`sleep 20` 第 4 秒 `/stop` → 子进程被杀 → 立即回提示符，exit 0）。

**过程中暴露的锋利边缘**：mock 工具用 plain JSON object 当 parameters，
`Value.Check` 内部直接抛错且信息难懂——已加固：校验器把 schema 非法转换
为明确错误。教训：**接受"schema 是 typebox"这一隐含契约的地方要有显式
防呆**（pi 对非 typebox schema 有独立的 JSON Schema 强转路径，
validation.ts:323）。

---

## F8 · 流式输出 + 连接阶段重试（阶段 3，2026-10-01）

**做了什么**

`defaultStreamFn` 从"全量等待"升级为流式：`stream: true` + 手工 SSE 解析，
`StreamFn` 返回值从 `Promise<AssistantReply>` 升级为 `AsyncIterable<AssistantStreamEvent>`
（text_delta / toolcall_start / toolcall_delta / done / error）。循环层逐 delta
转发 `message_update`，UI 收到 delta 立即写 stdout。连接阶段失败（网络错误、
408/409/429/5xx）自动指数退避重试（±25% 抖动、尊重 retry-after），流开始后
不重试（对齐 pi）。abort 在流中途生效：已生成部分以 done(aborted) 交付。

**代码结构**

```
src/ai/sse.ts           # iterateSseData：getReader + TextDecoder(stream) + 行缓冲（~50 行）
src/ai/index.ts         # 流式事件契约 + partial 组装 + fetchWithRetry
src/agent/agent-loop.ts # 消费 AsyncIterable，delta → message_update
src/main.ts             # 首个 delta 打头部，之后增量写 stdout
```

**关键设计决策（对照 pi）**

1. **SSE 手工解析**（对照 pi 的 iterateSseMessages，anthropic-messages.ts:411）：
   `stream:true` 的 TextDecoder 处理跨 chunk 多字节字符；按行缓冲、凑齐即
   yield——第一个 token 到达即可见，无额外批量缓冲。
2. **partial 可变消息**（对照 pi 的 output 对象）：ai 层内部就地组装
   content/toolCalls（tool_calls 按 index 跨 chunk 累加 arguments），done 时
   交付完整 AssistantReply——循环层的校验/截断/执行逻辑零改动。
3. **重试只覆盖连接阶段**：408/409/429/5xx + 网络错误，指数退避 0.5s×2^n
   cap 8s 抖动 ±25%，尊重 retry-after(-ms)，sleep 可被 signal 中断；流中断
   属于"已消费部分响应"，重试会导致重复生成，故只报 error（pi 同款边界）。
4. **abort 在流式中**：combined signal 让 reader.read() 立即 reject，
   partial 内容以 done(aborted) 交付；循环层 signal.aborted 分支优雅收尾。
5. **tool_calls 流式拼装**：id/name 只在首 chunk 出现，后续 chunk 只有
   index + arguments 片段——ai 层维护 Map<index, entry>，done 时按 index
   排序还原（对照协议抓包结论）。

**验证**：typecheck 通过；本地 SSE mock 服务器三场景（流式组装/500 重试/
中途 abort）全过；真机端到端（流式回复 + 工具调用 + 文件落盘 + exit 0；
`/stop` 在流式中途打断 3000 字长文，文本半句截断、立即回到提示符）。

**排障记录**：两次"abort 未生效"实为测试时序竞争——模型数到 100 约 4-5s
即完成，/stop（5s）到达时任务已结束；改用"禁用工具的 3000 字长文"才稳定
复现中途窗口。教训：**测中断类逻辑要先证明目标仍在运行**（探针 stderr +
时间戳定位）。

---

## F9 · 会话持久化 + 自动压缩（阶段 4，2026-10-02）

**做了什么**

前两层 Memory：① 会话持久化——每个 session 一个 JSONL 文件
（`.mini-pi/sessions/`），每条进历史的消息/模型切换/压缩条目都追加落盘，
`--resume` 顺序重放恢复上下文与模型；② 自动压缩——每轮 LLM 请求前检查
`estimateTokens > contextWindow - reserveTokens`，超限则 LLM 生成结构化摘要、
保留最近 keepRecentTokens，替换**投影**（底账不删，只追加 compaction 条目）。
手动 `/compact` 任意时刻排程。调研依据见 `docs/memory-research.md`。

**代码结构**

```
docs/memory-research.md        # 三层 Memory 调研 + pi 实证（摘要 prompt 逐字、entry schema）
src/session/session-manager.ts # JSONL 追加式底账 + replaySession 重放投影
src/agent/compaction.ts        # 估算/阈值/切点/摘要 prompt（pi 逐字）/摘要生成
src/agent/agent-loop.ts        # pushMessage 统一入口（persist 标志）+ 请求前压缩检查
src/main.ts                    # 底账接线、--resume、/compact、parseSessionLine 统一命令解析
```

**关键设计决策（对照 pi）**

1. **投影变、底账不变**：compaction 只是追加一条
   `{summary, firstKeptEntryId, tokensBefore}`；重放 = 摘要消息 +
   `id >= firstKeptEntryId` 的消息。摘要消息只存在于投影（persist=false），
   其持久形态就是 compaction 条目。
2. **切点安全**：keepRecent 从尾部累加，切点只能落在 user/assistant——
   tool_call/toolResult 配对永不切开（pi 的 findValidCutPoints）。
3. **摘要 prompt 逐字照抄 pi**：结构化格式
   （Goal/Constraints/Progress/Decisions/Next Steps/Critical Context），
   要求精确保留路径/函数名/错误信息——摘要是写给下一个 LLM 的提示词。
4. **估算 = 字符数/4**（pi 的 CHARS_PER_TOKEN=4，无 CJK 特判）——粗但够用，
   有 usage 实测锚定是后续改进。
5. **压缩检查在每轮请求前**（pi 的 prepareNextTurnWithContext 安装点），
   摘要生成是独立 LLM 调用（同模型、无 tools）。
6. **命令解析统一**：忙碌/空闲两条路径共用 parseSessionLine——否则执行期间
   输入的 /compact 会被当成 steering 消息喂给模型（排障中实测撞上）。

**排障记录**

- `firstKeptEntryId=null` 事故：--resume 进程里重放消息不在
  messageEntryIds（WeakMap 仅本进程追加时填充）→ 压缩定位不到保留区起点 →
  重放丢保留区。修复：replaySession 返回 messageEntryIds，恢复时播种。
- 摘要消息曾误持久化为 message entry（会导致重放双重摘要）——改为
  persist=false。
- 手动 /compact 在"近期消息未超 keepRecent"时被静默吞掉——增加
  compaction_skipped 事件。
- 测试时序竞争三连：/stop、/compact 总是慢于任务完成（模型太快）；
  `grep | head` 关管道触发 EPIPE 杀进程。教训同 F5/F7：**测中断/插桩类
  逻辑要先保证执行窗口，输出重定向到文件而非管道截断**。

**验证**：typecheck 通过；确定性三用例（JSONL roundtrip 含压缩投影/resume
续写、切点安全、循环集成压缩后 token 950→131）；真机端到端（创建任务落盘
→ --resume 无工具回答文件内容 → 多轮任务中 /compact 真实触发（165 token →
摘要 + 保留 6 条）→ 压缩后二次恢复，模型凭摘要准确报出 10 个文件）。

---

## F10 · 代码审查 + 回归测试套件（2026-10-02）

**做了什么**

以 DEVLOG 记录的行为为基准逐文件审查，发现并修复 2 个高危缺陷 + 3 个小问题；
把散落在 /tmp 的确定性测试重建为项目内测试套件（`tests/`，`npm test`，13 项）。

**修复的高危缺陷**

1. **超时/中止通道混淆**（`ai/index.ts` SSE catch）：`combined.aborted` 同时
   覆盖「用户中止」和「超时」，超时被伪装成 `done(aborted)` 交付**半截
   toolCalls**。修复：只有 `signal?.aborted`（用户）才走 aborted，超时走
   error 通道。真机验证：`LLM_TIMEOUT_MS=5000` + 长散文 → 文本流到 5s 截断
   并报 `The operation was aborted due to timeout`，exit 1。
2. **循环层缺 `stopReason === "aborted"` 分支**（同源缺陷的另一半）：中止时
   交付的 partial toolCalls 会进入正常执行路径——半截参数直接执行（F5 截断
   保护要防的事故类别，经 abort 通道绕过）。修复：aborted 时全部不执行、
   逐个回填 `Operation aborted`（保持协议配对），`turn_end(aborted)`。

**修复的小问题**

3. 压缩摘要调用缺 abort 感知 catch：中止会炸成顶层错误（exit 1）而非优雅
   `turn_end(aborted)`——已补 try/catch。
4. `iterateSseData` 残余 buffer 未清 `\r`。
5. `.env.example` 补全全部旋钮（timeout/retries/max_tokens/MAX_TURNS/
   COMPACT_*），此前新增的开关无处可查。

**已知未修项（记录）**

- `estimateTokens` 不计 system prompt 与 tools schema 的 token——阈值偏乐观
  （pi 的 estimateMessageTokens 计入两者）。
- `SessionManager.readEntries` 遇损坏行整体失败（应逐行容错跳过）。
- `/model` 切到当前同一模型也会追加 model_change 条目（无害冗余）。
- 压缩后若仍超阈值会立即再压（无冷却/最小间隔；pi 用 tokensBefore 与
  firstKeptEntryId 规避）。

**测试套件**（`npm test`，13 项全绿）：`tests/stream.test.mjs`（SSE 组装/
500 重试/流中 abort）、`tests/session-compaction.test.mjs`（roundtrip/切点/
循环压缩）、`tests/control.test.mjs`（截断/steering/abort/maxTurns）、
`tests/review-fixes.test.mjs`（本次审查的三条修复）。

**教训**：`/tmp` 会被系统清理，回归测试必须住在项目里——这也是本轮重建
测试套件的直接触发原因。

---

## F11 · 工具路由系统（registry / expose-enforce / 软路由，2026-10-02~04）

**做了什么**

工具路由第一步（registry + expose/enforce 双层权限）与第二步（defer +
search_tools 软路由 + declareToolChanges 差分声明）。调研依据见
`docs/tool-routing-research.md`（Claude Code 双层权限 / Tool Search / pi 的
loader tool 模式与 declareToolChanges 实证）。

**代码结构**

```
docs/tool-routing-research.md # 调研存档（五步抽象 + Claude Code/pi 实证 + 设计修正）
src/agent/tool-registry.ts    # registry（first-wins）+ matchToolPattern + 暴露过滤 + enforce 门
src/agent/soft-routing.ts     # search_tools 元工具 + diffToolSets + 差分消息
src/agent/tools.ts            # AgentTool 增加 domain/tags 元数据
src/agent/agent-loop.ts       # beforeToolCall 钩子 + getActiveTools + declareToolChanges
src/main.ts                   # DENY_TOOLS / ENFORCE_RULES / DEFER_TOOLS 环境变量接线
```

**关键设计决策（对照调研）**

1. **权限拆双层**：expose（DENY_TOOLS 命中即从请求移除，模型看不见）+
   enforce（ENFORCE_RULES 参数级 `argsRegex`，对照 `Bash(rm *)`）。
   单层会把"可见但需批准"类工具错杀。
2. **领域是元数据不是阶段**：`domain`/`tags` 供权限 glob（`shell:*`）与
   软路由检索消费，不做硬分域阶段。
3. **软路由选元工具路线**：`search_tools`（domain/关键词过滤，分词 OR 匹配）
   而非向量召回——召回失败时模型可重试自救。
4. **declareToolChanges**：活跃集差分 → `role:"system"` 消息入 transcript
   （对照 pi 的结构化 toolsAdded/toolsRemoved，agent-loop.ts:332），
   首轮以当前集为基准。
5. **enforce 位置**：validate 之后、execute 之前；钩子抛错 = fail-safe 阻断。

**排障记录**

- 多词查询整句子串匹配必然落空（"运行命令 shell 时间" 不是 haystack 子串），
  mock 用单词查询全绿、真机多词查询全挂——修复为分词 OR 语义。教训：
  **检索类匹配必须用真实查询分布测试**（模型的查询天然是多词的）。
- `grep | head` 提前关管道（EPIPE）杀掉被测进程，造成"无压缩条目"假象——
  输出重定向文件再检查。
- `.mjs` 测试里混入 TS 注解（`!`/`Array<>`/`(m: any)`）导致 SyntaxError——
  测试文件保持纯 JS，或改名 `.ts`。

**验证**：typecheck 通过；`npm test` 21 项全绿（含路由 8 项：registry/模式
匹配/暴露过滤/参数级门控/循环集成/search_tools/差分/循环软路由集成）；
真机端到端（ENFORCE_RULES 拦截 rm 且模型给出替代方案；DEFER_TOOLS 下模型
search_tools 召回 run_command → `date` 获取真实系统时间，exit 0）。

---

## F12 · L5 观测第一步：事件流重建 span + /trace（2026-10-05）

**做了什么**

架构图 L5 的 Trace 底座：观测器旁听 AgentEvent 事件流，把"散的事件"配对成
span（括号），append-only JSONL 落盘（`.mini-pi/traces/`，每 session 一个文件），
`/trace` 在读取时按 parentSpanId 投影成树展示。内核零改动——这是 F1"哑内核 +
事件流"设计的直接红利（调研依据：docs/observability-research.md）。

**代码结构**

```
src/telemetry/types.ts     # SpanRecord/SpanEventRecord/SpanNode（pi callback 契约的"快照化"裁剪）
src/telemetry/collector.ts # TraceCollector：AgentEvent → span 状态机（重建核心）
src/telemetry/store.ts     # TraceStore：append-only JSONL + 逐行容错读取
src/telemetry/view.ts      # buildSpanTree/listTraces/formatSpanTree（读取时投影）
src/main.ts                # onEvent 旁路接线 + /trace 命令（会话层）
tests/trace.test.mjs       # 事件脚本 → span 树断言（18 项）
```

**关键设计决策（对照 pi / Codex / Claude Code / OTel semconv）**

1. **事件流重建 ≠ 主动插桩**：pi 用 callback 式 startSpan 在每个调用点手动开
   span（契约完备但全仓库只插桩了 1 个）；mini-pi 不碰内核，collector 维护
   "打开中的 span 栈"，按事件进出配对。代价是只能到事件粒度；收益是零侵入，
   覆盖面天然更全（turn/chat/tool/压缩都在事件流里）。
2. **LLM 结算锚点 = assistant 的 message_appended**（不是 message_end）：
   后者只在模型有文本输出时才发（agent-loop.ts:227）；而工具批次内的
   start/end 之间绝不会插入该事件，所以它是"一次 LLM 请求结束"的无歧义
   锚点，还顺带解决了"模型不发言直接调工具"轮次的 chat span 回补——真机
   4 轮 LLM 里 2 轮是这种情况，全靠它记录。
3. **请求窗口近似**：LLM 请求"发出时刻"没有事件，用"上一个活动时刻"回溯
   （Node 单线程同步派发，循环紧接着发起请求，误差毫秒级）。语义对齐 OTel：
   chat span 覆盖一次逻辑请求（含重试），TTFT 是 span 属性
   （gen_ai.response.time_to_first_chunk 的对应物）。
4. **数据模型是"已结算快照"**：pi 的契约是运行时句柄（startSpan 回调拥有生命
   周期）；重建路线不需要句柄——SpanRecord 就是结算后的一行记录，树不在存储
   里，读取时按 parentSpanId 聚（对照 Codex rollout：单文件线性 JSONL，无
   event 树，replay 靠物理行序）。
5. **traceId 用 base36 时刻而非序号**：纯序号在 --resume 的新进程里从 0 重来，
   两个任务的 traceId 会撞名（同一文件里出现两个 t1，/trace 会把它们合并）；
   根 span 的 id 换成起始时刻 base36 后跨进程唯一（测试 3c 锁住这个行为）。
6. **内容门控默认脱敏**：默认只记长度/计数（input_chars/args_chars）；设
   `MINI_PI_TRACE_CONTENT=1` 才把正文写入（截断 200 字符）。对照 Claude Code
   的 OTEL_LOG_* 六门控与 semconv 的 opt-in content——内容捕获是数据分级
   决策，不是调试开关。
7. **旁路原则写进代码**：collector.onEvent 整体吞错；sink 落盘失败静默一次
   （对照 pi adapter 契约的 "suppress backend failures"）——观测失败绝不影响
   主流程。
8. **compaction/steering/tools_changed/limit_reached 记成 turn span 上的
   event**：这些没有可靠的 start 时刻，不假装有 span（OTel 里 event 就是
   时间点事实）。
9. **存储分离**：trace 与 session 底账分开存储（diagnostic data ≠ business
   state，pi telemetry README 的第一原则）；文件名与会话文件同名
   （`<sessionId>.jsonl`），resume 后仍能对上。

**验证**

- typecheck 通过；`npm test` 全绿（新增 trace 18 项：完整任务重建/abort 路径/
  落盘 roundtrip/坏行容错/跨进程 traceId 不撞名/内容门控/无 start 的 end 防御/
  sink 抛错旁路/格式化输出）。
- 真机端到端：任务"创建→读回→删除文件"→ 9 spans 全部正确重建——4 轮 LLM
  的 chat span（含 2 个无文本轮回补、ttft 657ms/501ms）与 4 个工具 span
  （write 1ms / list 0ms / read 2ms / run_command 876ms）完整配对；
  `--resume` 后 `/trace` 跨进程正常渲染出树。

**未尽事项**（L5 后续）：护栏审计（tool_decision 式决策事件，L5-B）、eval
harness（L5-C）、压缩的摘要 LLM 调用没有 span（无事件，只有 compaction
event）、span 树目前两层（子 agent/并行工具需要更深）、OTLP adapter
（契约留了 TraceSink 口子，未做）。

---

## F13 · L5 观测第二步：护栏审计（tool_decision）（2026-10-25）

**做了什么**

把 F11 的"拦"补齐成"可审计的拦"：内核在权限决策点发出 `tool_decision` 事件
（放行/拒绝都陈述事实），审计账本落 `.mini-pi/audit/`，`/audit` 可查；
trace 侧把拦截写进 tool span（树里显示 `[拦截:rule]`）与 turn event；
启动期 `DENY_TOOLS` 隐藏也留痕（最隐蔽的一类拦截）。

**代码结构**

```
src/agent/agent-loop.ts    # ToolCallDecision 归因类型 + tool_decision 事件 +
                           #   beforeToolCall 独立 try/catch（钩子异常 ≠ 工具失败）
src/agent/tool-registry.ts # EnforceVerdict 带 source/rule；gate 返回审计证据
src/telemetry/audit.ts     # DecisionRecord + AuditStore + AuditLogger + formatDecision
src/telemetry/collector.ts # tool_decision → tool span 属性 + turn event；currentTraceId()
src/telemetry/view.ts      # 树里展示 [拦截:source]
src/main.ts                # 审计接线 + expose 留痕 + /audit 命令
tests/audit.test.mjs       # 9 项断言
```

**关键设计决策（对照 Claude Code / pi / Codex）**

1. **决策由内核在决策点发出，不从 isError 反推**：从执行结果分不清"工具自己失败"
   与"被规则拦截"，且 expose 隐藏根本不产生执行事件。内核只陈述事实（decision +
   source + rule + 参数摘要），落盘粒度由消费方决定——"哑内核 + 事件流"的又一次应用。
2. **归因（source）是审计的灵魂**：`config`（暴露层隐藏）/ `rule`（规则命中）/
   `hook`（钩子决策或异常）/ `default`（无策略放行），对照 Claude Code
   tool_decision 的六态归因。钩子抛错必须与规则拦截分开——一个是"策略拦的"，
   一个是"策略坏了"，修复方向完全不同（fail-safe 也要可审计）。
3. **审计与 trace 分文件**：`.mini-pi/audit/` vs `.mini-pi/traces/`——trace 是
   诊断数据（可采样，回答"慢在哪"），审计是证据账本（deny 全量、跨会话可查，
   回答"谁为什么放行/拦截"）。同一次决策两处都写，但职责不同。
4. **allow 默认不记，`AUDIT_ALLOW=1` 全量**：生产合规应全量记录，教学默认降噪
   （否则每个工具调用一条，账本被淹没）。这个开关本身就是"审计粒度是策略"的演示。
5. **内容门控与 trace 共用 `MINI_PI_TRACE_CONTENT`**：默认只记 `argsChars`
   （长度）；开启后记 `argsPreview`（截断 200）。对照 Claude Code 的
   OTEL_LOG_TOOL_DETAILS——被拒命令的内容恰恰是审计要看的，但要显式开启。
6. **expose 隐藏必须在启动时留痕**：模型看不见的工具永远不会产生调用/拒绝事件，
   不记就等于"这个能力从未存在过"，事后无法解释 agent 为什么从不用某能力。
7. **审计写失败吞掉**：旁路原则（与 TraceCollector 同款），审计坏了不阻塞 agent。

**验证**

- typecheck 通过；`npm test` 全绿（新增 audit 9 项：规则拦截/钩子异常/放行/
  gate 归因/store 坏行容错/allow 开关/内容门控/格式化 + trace 接入）。
- 真机端到端：`ENFORCE_RULES` 拦截 `rm -rf` → 模型收到"禁止 rm"并如实报告；
  `--resume` 后 `/audit` 显示两条（rule 拦截 + expose 隐藏，含 traceId 关联），
  `/trace` 里 tool span 标 `[拦截:rule]`、turn 带 `[tool_decision]` event。

**未尽事项**：交互式审批（`confirm` / user_temporary，对照 Claude Code 的
user_permanent/user_abort 与"未作答即拒绝"）未做——当前只有"自动放行/自动拒绝"
两态；审计的跨会话聚合查询（按工具/规则统计）未做；eval（L5-C）未开始。

---

## F14 · L5 观测第三步：交互式审批（2026-10-26）

**做了什么**

`ASK_TOOLS` 命中的工具调用在 execute 前暂停询问：`y`=本次允许、`a`=本会话总是、
`n`=拒绝、EOF/中止=未作答（fail-closed）。审批复用 LineQueue 的行通道（不新开
stdin 读取），结果以 `user_*` 归因写入审计；多层门控组合（硬规则优先，其次审批）。

**代码结构**

```
src/agent/decision.ts      # DecisionSource 8 态 + ToolCallDecision（内核/门控/审计共享）
src/agent/tool-registry.ts # createApprovalGate（y/a/n/abort + always 集合）+ composeGates
src/agent/agent-loop.ts    # allow 事件透传裁决归因（user_temporary 不再被吞成 default）
src/telemetry/audit.ts     # 人工批准必留痕（自动放行仍按 AUDIT_ALLOW 控制）
src/main.ts                # ASK_TOOLS + requestApproval + onLine 审批分支 + EOF fail-closed
tests/approval.test.mjs    # 6 项断言
```

**关键设计决策（对照 Claude Code / pi）**

1. **审批在会话层，内核只收裁决**：`beforeToolCall` 是纯函数钩子，`requestApproval`
   由 main.ts 注入——内核不感知 stdin（哑内核原则）。pi 的扩展审批也是这个分工：
   扩展自己实现 `ctx.ui.confirm`，agent 内核只认 block 裁决。
2. **复用 LineQueue 的行通道，不新开 readline**：审批提示出现后的下一行即答案；
   提示出现前缓冲的行仍是 steering——两种语义不混。这是 F6 行队列设计的复用，
   而不是引入第二个 stdin 读取器（两个消费者会互相抢行）。
3. **四种人工决策源对照 Claude Code**：`y`=user_temporary、`a`=user_permanent
   （本会话记住，不落盘——比 Claude Code 的"保存规则"弱一档）、`n`=user_reject、
   EOF/中止=user_abort（未作答按拒绝处理）。空行/无效输入也归 user_reject。
4. **审批放行不能丢归因**：`composeGates` 透传最后一个非 block 裁决，否则
   agent-loop 的 allow 事件会把 user_temporary 覆盖成 default，审计就丢了
   "这是人批准的"这一最关键的信息。
5. **人工批准必留痕**：审计的 allow 过滤从"默认不记"细化为"只过滤 default"——
   自动放行可降噪，人批准的决策必须记录（审计价值最高的一类）。
6. **审批期间的特殊命令**：`/stop` 立即 abort 并唤醒审批（fail-closed）；`exit`
   置 quitRequested + abort；EOF 由 rl close 唤醒。任何路径都不会让审批永久挂起。
7. **观测口径的已知偏差**：审批等待时间目前计入 tool span 的耗时（真机拒绝用例
   8.73s = 用户思考时间）。对照 Claude Code 的 `tool.blocked_on_user` 子 span，
   未来可把"等人"与"执行"拆开——这也是 L5 观测价值的体现：人机协作的延迟
   也应该被看见。

**验证**

- typecheck 通过；`npm test` 全绿（新增 approval 6 项：命中询问/四态语义/
  always 记忆/门控组合/内核归因透传/审计留痕）。
- 真机端到端：`ASK_TOOLS=run_command`，任务执行 `date` → 暂停询问 →
  `y` 批准后执行成功；`n` 拒绝后模型如实报告；`--resume` 后 `/audit` 显示
  `[user_reject]`、`/trace` 显示 `[拦截:user_reject]`（tool span 耗时 8.73s
  含人工等待时间）。

**未尽事项**：审批等待未拆成独立 span（见决策 7）；`always` 不落盘（进程级）；
审批 UI 未做"查看完整参数"（argsPreview 截断 200）；L5-C eval 未开始。

---

## F15 · L5 观测第四步：确定性 Eval（2026-10-26）

**做了什么**

L5 的最后一块：可重复的行为评估。脚本化模型（mock `StreamFn` 回放 turns）+
真实工具（每个 case 独立 tmpdir）+ trace 断言（直接复用 L5-A 的 span 树）+
审计断言；6 个用例覆盖工具序列、审批拒绝自愈、审批 always、截断保护、
自动压缩、迭代上限。基线对比（pass-rate + newly failing），失败 exit 1。
明确不做 judge（rubric 评分留作可选扩展）。

**代码结构**

```
src/eval/harness.ts       # EvalCase 类型 + runCase：临时目录/脚本化 streamFn/工具包装/断言
src/eval/runner.ts        # 用例发现（动态 import）→ 串行执行 → 报告 → 基线（--update-baseline）
evals/cases/*.eval.mjs    # 6 个用例（声明式：turns + expect + verify）
evals/baseline.json       # 基线（git commit + 每用例 passed）
```

**关键设计决策（对照 pi evals / 调研结论）**

1. **确定性优先，不调真实 API**：模型输出由脚本回放，工具用真实实现——零成本、
   无 flake、可进 CI。这是调研结论"有确定性信号就不要用 judge"的直接落地。
2. **mock 模型 + 真实工具**：模型是脚本，但 write_file/read_file 真跑（临时目录），
   `verify` 断言文件状态——评估的是"harness 把模型意图变成系统状态"的完整链路，
   而不只是消息文本。
3. **trace 即断言面**：spans/deniedTools/span 序列直接读 L5-A 的收集器——
   观测层与评估层共用同一数据源，这是前几层投入的复用（pi 的 evals 同样吃
   session/trace 产物）。
4. **摘要调用不消耗脚本**：压缩的摘要请求 `tools=[]`，harness 据此回放固定摘要；
   且必须发 `text_delta`——`compactHistory` 只累加 delta，这是实测踩到的坑
   （只发 done 会被当成空摘要，压缩静默跳过）。
5. **基线是"版本"而不是"绝对分数"**：baseline.json 记录 git commit + 每用例
   passed；报告给出 pass-rate 变化与 newly failing/newly passing。eval 的价值在
   对比，不在单次分数。
6. **失败 exit 1**：CI 门禁语义（对照 promptfoo/Braintrust 的 PR 门禁实践），
   但当前不阻塞开发流程（`npm test` 仍是主回归）。
7. **不做 judge**：需要语义评分时再加 rubric grader，且默认只报告不阻断
   （pi 的 `judgeThreshold: null` 同款）；当前 6 个用例全部是确定性断言。

**验证**

- `npm test` 54 项全绿；`npm run eval` 6/6（100%），typecheck 通过。
- 门禁实测：故意改坏 01 的 finalText → 5/6、报告"新失败: 01…"、退出码 1；
  恢复后 6/6、退出码 0。
- 基线对比实测：更新基线后二次运行显示 `6/6 → 6/6（+0 个百分点）`。

**未尽事项**：LLM judge（可选，未做）；eval 未接入 CI（仓库暂无 CI 配置）；
用例集只有 6 个（可扩展真实模型的 smoke eval——需要 API Key，默认不跑）；
基线不区分模型/prompt 版本（当前是脚本化模型，无此需求）。

---

## F16 · L6 界面：极简 TUI（2026-10-27）

**做了什么**

架构图最后一层：把 readline 线性输出升级为交互式 CLI。对照 pi 的 TUI
（packages/tui + coding-agent/interactive），只取 main-screen 模式的核心：
组件契约（render(width) → string[]）、行级差分、底部活动区、raw mode 编辑器
（历史/光标/Ctrl 快捷键）、状态栏、单键审批。非 TTY（管道/CI）保留原纯文本
路径（对照 pi 的 print 模式）。

**代码结构**

```
src/ui/ansi.ts        # SGR/清行/上移/同步输出（CSI 2026）
src/ui/width.ts       # visibleWidth（CJK/emoji 2 列）、wrap/truncate/pad
src/ui/components.ts  # Component 契约 + Container + Text + Spacer
src/ui/terminal.ts    # raw mode、按键解析（CSI/paste）、resize
src/ui/editor.ts      # 单行编辑器（grapheme 光标/历史/水平滚动/Ctrl 键）
src/ui/app.ts         # 追加式 transcript + 底部活动区 diff + 状态栏 + 审批
src/main.ts           # TTY 分流；持久化与 UI 解耦（handleSessionEvent）
tests/ui.test.mjs     # 20 项断言
```

**关键设计决策（对照 pi）**

1. **只做 main-screen，不做备用屏**：历史直接进终端 scrollback，活动区
   （流式预览 + 状态 + 输入框）在底部做行级清屏重绘。pi 的 ScrollView/VStack/
   flex/鼠标/备用屏全部砍掉——省掉约 2500 行，视觉体验的本质保留。
2. **Component 契约照抄 pi**：`render(width) => string[]`，每行补齐到 width，
   父组件只拼接。行级 diff 因此可以直接比较字符串（不需要理解样式）。
3. **活动区清屏不变量**：渲染时每行带 `\r\n`（光标停在活动区下方），清除时
   `上移 N 行 + N 次 (2K + \r\n)` 回到原位；整帧用 CSI 2026 同步输出包裹防闪烁。
   比 pi 的全文档 diff 简单，但要求"活动区高度 < 终端高度"。
4. **raw mode 的 Enter 兼容**：不同终端/pty 把 Enter 送成 `\r` 或 `\n`——
   Terminal 层统一规范化（伪 TTY 实测踩到：不规范化时任务永远不提交）。
5. **TUI 与纯文本共享同一事件流**：AgentEvent → handleSessionEvent（持久化，
   两条路径共用）+ TuiApp / handlePlainEvent（渲染）。trace/audit 仍是旁路
   消费者——哑内核原则在 L6 依然成立。
6. **审批复用单键**：活动区显示 `[审批] tool args`，y/a/n 直接 resolve，
   不占用输入编辑器；非 TTY 仍走行通道（fail-closed）。
7. **非 TTY 完全不走 TUI**：`!stdin.isTTY || !stdout.isTTY` → 原 readline
   路径（对照 pi 的 resolveAppMode）。测试/CI/管道行为与之前完全一致。

**验证**

- typecheck 通过；`npm test` 83 项断言全绿（新增 ui 20 项：CJK 宽度/换行/
  按键解析/编辑器/App 渲染/审批/steering）。
- 非 TTY 冒烟：管道任务正常（`🤖 [deepseek/deepseek-chat] 2`）。
- 伪 TTY（`script -qec`）端到端：初始输入框 → 输入任务 → 流式 `🤖 2` →
  `─ 完成（0.9s）` → Ctrl+C 退出码 0。审批场景：`⚙ run_command` →
  `[审批]` → 单键 y → `已批准（本次）` → `✓ run_command 7055ms`（含审批
  等待）→ 完成。

**未尽事项**：单行输入（不做多行/补全/undo）；Markdown 渲染未做（纯文本 +
整行着色）；活动区不做滚动（超长流式只显示尾部）；resize 只重绘活动区；
动画帧率固定 250ms（pi 是 16ms 合帧 + 80ms spinner）。

---

## F17 · 代码定位与局部编辑（2026-12-23）

**从任务拆解工具**

以修改 MAX_TURNS 为例。已知变量名可以直接 grep，未知项目布局时先用 glob 缩小范围。
找到片段后让 edit 校验目标并写回，模型只提供变化的部分。工具组合取决于已有信息，
无须强制每次都调用三个工具。模型负责判断意图，程序负责遍历、匹配、校验和写入。

**实现入口与取舍**

1. `src/agent/tools.ts` 将三个 AgentTool 加入 createTools。沿用 fs 域、TypeBox、注册表、
   审批和事件流，Agent Loop 无须感知工具细节。精确名规则独立生效，已有 write_file
   规则若也要保护 edit，需单独配置。专用搜索工具允许在不开放命令执行时定位代码。
2. `src/agent/search.ts` 共用进程与输出管理。用 @vscode/ripgrep 随 npm 安装平台二进制，
   按需加载，spawn 直接传参数，避免 Shell 解释。先由 rg 过滤忽略项，再用 picomatch 匹配
   文件名或相对路径（见 ERR-007）。代价是 grep 的 glob 只过滤结果，大仓库应优先传 path 缩小扫描范围。
   按路径排序便于复现，换取的是较低的并行度。搜索目录下隐藏项、node_modules 和 dist 默认跳过。
   grep 对超长行只给预览。按行消费输出，默认 100 行，正文上限 32 KiB，超限停止子进程，
   区分未命中、正则错误、取消与超时。含换行的文件名暂不支持。
3. `src/agent/edit.ts` 以旧文本作为编辑前提，歧义时让模型补上下文。replaceAll 需显式启用，
   回调保留 $& 等特殊文本。仅处理单硬链接 UTF-8 普通文件，保留原有未修改字节和 rwx 权限。
   同目录临时文件写完后复读原文再 rename，避免暴露半写文件。代价是整文件读写和新 inode，
   不保证保留 ACL 等元数据。复查和重命名之间仍有并发窗口，不能当作文件锁。
4. `src/agent/workspace-path.ts` 用真实路径限制三个工具的目标范围。此检查不能防止并发路径替换，
   也不改变旧工具的权限。需要强隔离时仍需系统沙箱。

**验证**

WSL2 Ubuntu，Node 22.23.1。npm run typecheck、npm test（11 个文件）、npm run eval
（7/7，原基线 6/6）及 git diff --check 通过。tests/code-tools.test.mjs 在临时目录核对返回内容、
忽略规则、截断、取消、歧义拒写、UTF-8、CRLF、权限等。evals/cases/07-code-tools.eval.mjs
通过脚本化模型驱动真实工具，核对调用轨迹与最终文件。未调用付费模型，未改历史基线。

---

## F18 · 前台只读子代理（2026-12-23）

**为什么要再开一个循环**

一次定位常常只需 grep。跨多个文件追踪调用链时，父模型却要反复携带前几轮的搜索结果。
把调研放到独立的 agentLoop，主会话只留一次委派和简报，便于按出处复查。代价是父级等待，
子模型额外计费。首版只验证上下文隔离和权限收窄，不提供并行、后台任务、子会话恢复或写入。

**实现入口与取舍**

1. `src/main.ts` 在 `MINI_PI_SUBAGENT=1` 时注册工具，委派自身经过现有暴露、执行和审批层。
   工具描述要求明确委派，意图由模型判断。需要人工确认时配置 `ASK_TOOLS=subagent`。
   只在新用户任务开始时重置两个名额，steering 不重置。一次只跑一项，失败也占名额。
2. `src/agent/subagent.ts` 的 createSubagentTool 校验角色和任务，runSubagent 只传入当前模型、
   固定提示与一条任务，不带父历史、压缩或 steering。子级静态白名单取当前已暴露工具的交集，
   只含 glob、grep 和最多读取前 16 KiB 的 read_file。继续执行 ENFORCE_RULES，需审批的操作
   直接拒绝，避免第二个审批界面和复用父级的永久放行。路径校验见 ERR-010。rg 显式排除隐藏项。
   工作区检查无法防止并发替换，rg 仍可搜索工作区已有的硬链接，涉及敏感数据需另外隔离。
3. 每项 4 轮加一次收尾，最多 5 次子模型请求，两项合计至多 10 次，连接重试另计。
   合并父级取消和 60 秒计时器，退出时清理定时器。取消依赖流和工具配合。
   只解析最终无工具调用、未被截断的 JSON 简报，先裁字段再编码，保留最多 4,000 字符。
   触限后即使收尾成功仍报告 limited。工具结果的 status 表示子任务状态，调用者需核实证据。
4. `src/telemetry/collector.ts` 为子循环创建独立的 span 配对栈，只把结算后的元数据挂到
   父级委派节点。简报、trace 和审计通过 childRunId 关联。子消息不进入主会话，重放无需重新委派。

**验证**

针对性测试 tests/subagent.test.mjs、tests/subagent-cli.test.mjs 通过。后者用离线响应驱动 CLI，
核对开关、权限、上下文隔离、重放、审计和父子 trace。npm run typecheck、npm test（13 个脚本）、
npm run eval（9/9）和 git diff --check 均通过。新增 08 成功委派和 09 受限探索，保留原基线。
08 的同一检索任务中，直接 grep 回填 1,040 字符，委派简报回填 152 字符，父子各请求模型 2 次。
这是脚本模型下单条工具结果的长度对比，未测真实模型的结论质量、延迟与账单。

---

## F18.1 · GitHub Actions 持续集成（2026-12-23）

**问题** 本机能运行的测试可能依赖固定路径，甚至在断言失败时返回成功。需要在干净检出中验证整个项目。

**设计与入口** `.github/workflows/ci.yml` 在 main 推送、面向 main 的 PR 或手动触发时启动。
两个 Ubuntu 作业分别使用 Node.js 20 和 22，各限时 15 分钟，任一失败仍保留另一版本的结果。
只授予仓库内容读取权限，检出后不保留凭据。缓存 npm 下载，每次通过 npm ci 按锁文件重新安装。
测试使用相对路径、独立临时目录和失败退出码。工作流用 pipefail 保留退出状态，同时检查
标准输出和错误中的 ❌，防止旧式脚本仅打印失败。README 徽章指向 main 的运行记录。

**验证与边界** 本地干净副本在 Node.js 20.20.2 和 22.23.1 上均通过 npm ci、
review-fixes 与 session-compaction 针对性测试、类型检查、全部 13 个测试脚本和 9/9 评测。
YAML 结构、工作流步骤复跑和空白检查通过。模拟正常输出、仅向 stderr 打印 ❌ 和退出码 7，
测试步骤分别返回 0、1、7。测试输出中的 ❌ 被视为失败标记。离线模型无需密钥，未覆盖真实服务。

---

## F19 · 子代理角色配置（2026-12-23）

**问题** 定位调用链、核对错误处理、仅凭需求规划测试，分别需要不同的提示和工具。
需要让父模型能按名字选角色，同时避免模型在调用中自行扩大权限或更换服务商。

**实现入口与取舍**

1. `src/main.ts` 仅在启用委派时读取 `MINI_PI_SUBAGENT_ROLES_FILE` 指定的 JSON 文件。
   `src/agent/subagent-roles.ts` 校验声明并把角色存进 Map，内置 explorer 不可覆盖。
   未指定文件时沿用 F18。配置错误直接终止启动，错误信息不回显 JSON 原文。
   示例见 [角色文件](docs/subagent-roles.example.json)。
2. `src/agent/subagent.ts` 从同一份注册表生成工具说明和可选名称，调用只接受 agent、task。
   每次只把所选提示、统一简报要求和本次任务交给独立循环。工具先限制在三种只读工具内，
   再取父级当前可见集的交集，仍执行门控、路径检查和审计。空列表禁用工具。
3. 省略模型时在调用时读取父模型，指定时使用启动时解析的注册表条目。每次请求的端点和
   密钥随模型选择，见 ERR-014。跨服务商会将任务和读取的内容交给另一服务商。
   配置统一端点时，跨服务商委派返回 failed，避免将另一份密钥交给该端点。

**边界** 仅支持前台、单层、串行委派，所有角色共享原有预算。角色配置启动时读取一次。
只使用可信的配置和启动环境。角色文件若在工作区可读范围内，仍可被搜索和读取。

**验证** 针对性角色和 CLI 测试通过。Node.js 20.20.2 和 22.23.1 均通过
`npm run typecheck`、`npm test`（14 个脚本）、`npm run eval`（10/10）。
新增评测让仅允许 glob 的角色尝试读取正文，验证能定位文件且读请求被拒绝。
CLI 在 fetch 边界模拟响应，未访问真实模型服务。

---
