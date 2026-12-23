# 错误学习日志

> 每次遇到错误都记录在此：现象 → 原因 → 解决 → 延伸（面试考点）。

---

## ERR-001 | 2026-09-25 | LLM HTTP 404（端点拼接错误）

**现象**

```
你: 你好，介绍一下你自己
出错: LLM HTTP 404:
```

**具体内容**

请求 `POST https://api.deepseek.com`（域名根路径）返回 `404 Not Found`，且响应体为空。
当时 `.env` 配置为 `LLM_BASE_URL=https://api.deepseek.com`（少了 `/chat/completions` 路径），
代码里 `fetch(baseURL)` 直接用了这个值，于是打到了根路径上。

**错误原因**

- 直接原因：base URL 只有域名、没有 API 路径，请求 404。
- 根本原因：**"如何从 base URL 得到完整端点"这一知识被留给了用户**，代码没有封装。
  端点路径属于 provider 协议的一部分，谁实现协议谁负责拼接。

**怎么解决**

在 `src/ai/index.ts` 增加 `resolveEndpoint()`：base URL 末尾去掉多余 `/`，
若已含 `/chat/completions` 则原样使用，否则自动拼接。用户现在配
`https://api.deepseek.com` 或完整路径都能跑通。

**延伸 / 面试考点**

1. **404 与 401 的区别**：404 = 路径不存在（先查 URL），401 = 认证失败（先查 Key）。
   排查 HTTP 错误先看状态码类别：4xx 客户端错（配置/参数），5xx 服务端错（重试）。
2. **配置的职责边界**：好的 SDK 只让用户配 `baseURL` + `apiKey`，路径、header、
   重试都封装掉。pi 的做法：每个 API 协议一个适配器（`packages/ai/src/api/`），
   适配器内部拼完整端点，用户层永远不知道路径细节。
3. **为什么要兼容两种写法**：OpenAI 官方 SDK 习惯是 base URL 不带路径（`/v1`），
   但很多教程直接给完整 endpoint。输入归一化（normalization）是集成层的日常工作。
4. **相关坑**：DeepSeek 模型名只有 `deepseek-chat` / `deepseek-reasoner`，
   配了不存在的模型会报 400 `Model Not Exist`——与 404 是不同性质的错误。

---

## ERR-002 | 2026-09-25 | readline was closed（输入流 EOF 未处理）

**现象**

```
🤖 我是你的AI助手，随时为你提供帮助。
出错: readline was closed
```

（真实调用已成功，退出阶段却报错，退出码非 0）

**具体内容**

用管道喂输入（`echo "你好" | npm start`）时，第一轮对话正常完成；
stdin 流结束后 readline 接口触发 `close`，下一次 `rl.question()` 挂起的
Promise 直接 reject，错误消息为 `readline was closed`，被顶层 catch 当成了运行错误。

**错误原因**

- 直接原因：`question()` 的 Promise 在接口关闭时会 reject，代码没有捕获。
- 根本原因：把「输入流正常结束（EOF）」和「真的出错」混为一谈。
  EOF 是交互循环的**正常退出方式**之一（还有用户输 exit、Ctrl+D / Ctrl+C），
  应该归一化为"没有更多输入"，而不是异常。

**怎么解决**

`main.ts` 中把 `rl.question()` 包进 try/catch，reject 时返回 `null`，
让 agentLoop 走正常退出路径。恢复语义：null = 没有更多输入。

**延伸 / 面试考点**

1. **EOF 是事件不是异常**：处理 stdin/socket/流式输入时，"流结束"必须与
   "读写失败"区分开。Node 流的 `end`/`close` 事件 vs `error` 事件。
2. **Promise 化 API 的坑**：readline/promises 的 `question()` 在 close 时 reject，
   这类"资源关闭导致挂起 Promise 拒绝"的模式在数据库连接池、HTTP 长连接里同样出现
   （连接被对端关闭 → 挂起的请求 reject），处理思路一致：区分关闭原因。
3. **退出码约定**：CLI 程序正常退出 exit 0，错误退出非 0；脚本化调用方
   （CI、管道）依赖这个约定。本次 bug 的表象之一就是"成功执行却返回非 0"。
4. **对照 pi**：pi 的 `packages/tui` 自己实现了编辑器与输入循环，
   对 EOF/Ctrl+C 的处理是显式状态机，而不是依赖 Promise 的隐式拒绝。

---

## ERR-003 | 2026-09-26 | readline/promises 连续 question 丢行 + EOF 挂起不 settle

**现象**

管道喂入多行命令时，只有第一行被处理；其余行不投递，进程一直等到
stdin 关闭才以 exit 0 结束。另一变体：挂起中的 question 在 EOF 时 Promise
永不 settle，Node 报 `Detected unsettled top-level await` 后直接退出。

**具体内容**

`rl.question()` 连续调用 + 管道输入 `a\nb\nc\nexit\n`：第一次拿到 `a`，
第二次要等到 EOF 才返回。用最小复现脚本验证，去掉 `Promise.race` 的
对照版本行为完全一致——排除我们自身逻辑，是 Node 22.23 的
`readline/promises` 行为：**question() 第一次 resolve 后，缓冲区中剩余的行
不会投递给后续的 question 调用**。

**错误原因**

- `question()` 是为"一次一问"的交互设计的，不是通用的逐行读取 API；
  它内部与 prompt 机制耦合，连续调用时对已缓冲数据的投递不可靠。
- 教训：**选型时要区分"交互一次"和"流式逐行"两种需求**，前者用
  question，后者必须用 `line` 事件。

**怎么解决**

`main.ts` 用 `line` 事件自建 `LineQueue`（缓冲队列 + 单一 waiter +
close 置 done），pull 语义与 agentLoop 的 `getUserMessage` 对齐；
prompt 改为 `process.stdout.write`（仅 TTY 时显示）。
最小复现验证：4 行全部按序投递、EOF 干净退出。

**延伸 / 面试考点**

1. **Promise API vs 事件 API**：Promise 表达"一次等待"，事件表达"持续到达"。
   把持续到达的数据塞进一次性 Promise（question）是范畴错误；
   正确模式是"事件 → 队列 → 异步迭代器/pull 接口"。
2. **缓冲与背压**：readline 内部已有行缓冲，自建队列要处理
   "数据先到、等待后到"（进缓冲）与"等待先到、数据后到"（直接唤醒）
   两种时序——本质是单生产者/单消费者队列。
3. **最小复现的价值**：先用 10 行脚本证明是平台行为而非业务 bug，
   再决定绕过方案；排查时"去掉可疑层做对照"（本次去掉 race）能快速定位。
4. **对照 pi**：`packages/tui` 的编辑器完全自建输入处理，
   不依赖 readline/promises 的高层封装——工业级 CLI 都会自己管终端原始输入。

---

## ERR-004 | 2026-09-27 | 无校验的参数边界：String(undefined) / [object Object]（主动踩坑实验）

**现象（实验复现，非线上事故）**

| 实验 | 输入 | 实际结果 |
|---|---|---|
| write_file 漏传 path | `{ content: "hello" }` | **在当前工作目录真的创建了名为 `undefined` 的文件** |
| content 传对象 | `{ path: "...", content: {nested:true} }` | 文件内容变成字面量 `[object Object]`，静默成功 |
| path 传数字 | `{ path: 12345 }` | `String(12345)` → 去打开名为 `12345` 的路径 |
| arguments 为空串/坏 JSON | `JSON.parse("")` | 抛 `Unexpected end of JSON input`（被 isError 回填兜住） |
| read_file 读二进制 | `/usr/bin/ls` | ELF 乱码直接进入对话上下文 |

**错误原因**

- `String(x)` 对任何输入都"成功"，把类型错误变成了**静默的荒谬行为**：
  `undefined` 变成字面量路径、对象变成 `[object Object]`。没有校验层时，
  这些垃圾参数直达文件系统，最坏情况（本次实验）是在真实目录里创建垃圾文件。
- `JSON.parse` 失败虽然被错误回填兜住（模型能自救），但每次都是一轮浪费的往返。
- 读二进制文件没有嗅探/拒绝，浪费上下文且可能让模型困惑。

**怎么解决（2026-09-28 已修复，见 DEVLOG F4）**

1. ✅ 工具参数用 typebox schema 校验（对照 pi：`validateToolArguments`，
   在执行前拦截并生成 isError 结果，不再直达文件系统）。
2. ✅ 拒绝静默强转：类型不匹配走 `Value.Convert` 显式强转（"123"→123），
   无法转换的在校验层拦截，`String(x)` 式静默转换不再可达 execute。
3. JSON.parse 失败仍由 isError 回填兜底（受约束解码保护，实际极少发生）。

**延伸 / 面试考点**

1. **静默强转 vs 快速失败**：`String(undefined)` 能跑通 == 最危险的 bug 类型。
   边界层（工具参数）宁可抛错也不将就。
2. **错误成本不对称**：校验失败的成本是一次模型往返；校验缺失的成本是
   破坏用户文件系统。agent 能动手之后，参数错误从"难看"升级成"危险"。
3. **对照 pi**：`prepareToolCall`（agent-loop.ts:703）在执行前做
   prepareArguments + validateToolArguments + beforeToolCall 钩子三道关，
   我们跳过的每一道都对应上面一类事故。

---

## ERR-005 | 2026-09-27 | 模型方言：reasoner 的工具支持与被丢弃的 reasoning_content（主动踩坑实验）

**现象**

用同一份带 `tools` 的请求实测两个模型：
- `deepseek-chat`：正常返回 tool_calls（`finish_reason: "tool_calls"`）。
- `deepseek-reasoner`：**也支持 tools**（F2 踩坑预告里"reasoner 不支持
  function calling"的历史结论在 2026-09 的 API 上已不成立），
  但响应里多一个我们完全没处理的字段 `reasoning_content`
  （模型完整的思考过程文本），mini-pi 静默丢弃。

**错误原因**

- 按模型能力写死假设（"reasoner 不支持工具"）而不实测——**模型能力是
  时变的**，provider 一个版本就翻转。
- 统一消息格式只映射了 `content`/`tool_calls`，对增量字段（如
  `reasoning_content`）没有"未知字段保留"策略，信息无声丢失。

**怎么解决**

1. 模型能力不写死、要实测：接入新模型时用冒烟脚本验证 tools/长上下文/
   多模态等关键能力（pi 的 `compat` 开关组就是这类实测结果的固化）。
2. `toWire`/响应解析对未知字段宽容：至少把 `reasoning_content` 提取出来
   作为 thinking 事件展示（pi 的流事件里专门有
   `thinking_start/delta/end` 一族，packages/ai/src/types.ts:732）。
3. 阶段 3 做 provider 层时，把"每家 API 独有的字段"列成显式清单。

**延伸 / 面试考点**

1. **兼容层的正确姿势**：内部统一格式是"超集"设计——各 API 的特有信息
   （thinking、usage、cache 命中）都要有位置存放，转换时只增不减。
2. **能力探测 vs 声明式配置**：运行时探测模型能力代价高且不稳定；
   pi 把能力写成模型元数据（contextWindow、reasoning、compat），
   目录数据化（F2 踩坑 5）的又一例证。
3. **实验方法论**：两个模型跑同一个 prompt 对照输出——方言差异必须
   双模型实测才能发现，看文档/猜都不可靠。

---

## ERR-006 | 2026-10-01 | TTY 回显失效：readline 缺 output 流（用户实测发现）

**现象**

交互模式下用户敲键盘：字符不显示（无回显），观感上"无法输入"。
但管道测试（`echo | npm start`）全部通过。

**具体内容**

ERR-003 修复时从 `readline/promises` 换到 `node:readline`，接口配置写成
`createInterface({ input: process.stdin, terminal: process.stdin.isTTY })`——
漏掉了 `output: process.stdout`。readline 在 terminal 模式下的回显与行编辑
是往 output 流写入实现的，缺省时回显链路断裂。管道测试不经过该路径
（isTTY=false，terminal 逻辑整体不激活），所以全绿是"假绿"。

**错误原因**

- 直接原因：readline 接口缺 output 流。
- 根本原因：**测试环境与真实使用环境的 I/O 语义不同**——管道是
  非终端路径，TTY 才是产品的真实路径；TERMIOS/raw mode/回显这些
  只在终端里激活的逻辑完全处于测试盲区。

**怎么解决**

`createInterface({ input, output: process.stdout, terminal: process.stdin.isTTY })`。
验证工具：`script -qec "cmd" /dev/null` 分配伪终端（pty），
让管道输入也能覆盖终端路径。

**延伸 / 面试考点**

1. **"假绿"测试**：测试通过 ≠ 覆盖了真实路径。环境相关的代码分支
   （TTY vs 管道、dev vs prod）必须有对应环境的测试手段。
2. **readline 的回显原理**：terminal 模式 = readline 把 stdin 置 raw mode、
   自己接管按键（行编辑/历史/回显），回显写到 output 流——input/output/
   terminal 三个参数是一个整体，缺一不可。
3. **伪终端测试工具**：`script -qec`（util-linux）、`pty.js`、CI 里的
   `script -c` 包装，是测 CLI 交互的标准手段。
4. **对照 pi**：pi 的 `packages/tui` 完全自建终端渲染层（差分渲染 +
   原始按键处理），不依赖 readline 的 terminal 模式——规避了这一整类
   配置敏感问题，代价是自己维护 TERM 转义、光标、宽字符等全部细节。

---




## ERR-007 | 2026-12-23 | 显式文件模式覆盖忽略规则

**现象** 在临时目录创建 ignored.ts 和 visible.ts，将前者加入 .gitignore。
rg --files --no-require-git --glob '**/*.ts' 仍返回两个文件。

**原因** ripgrep 的显式正向 glob 优先级高于忽略文件。直接把模型的模式传给 --glob 会改变搜索范围。

**修复与验证** 保留 rg 的默认忽略逻辑，只传固定排除项。使用 picomatch 对输出路径二次匹配。
代码工具测试覆盖通配符和 grep 的 glob 参数，确认 ignored.ts 不会重新出现。

## ERR-008 | 2026-12-23 | 搜索断言的顺序与换行

**现象** 首次断言把 src/sub 放在 src/info.txt 之前，后续新用例又把换行写成字面量反斜杠和 n。
**原因** 预期按文件创建顺序编写，且生成测试时重复转义。
**修复与验证** 按路径排序和真实换行构造预期，保留严格相等断言，独立测试与全量回归均通过。

## ERR-009 | 2026-12-23 | WSL 调用环境与临时目录

**现象** 沙箱初始化失败，获准在 WSL 验证后默认 PATH 未找到 Linux Node。
跨 Shell 传递 PATH 时发生语法错误，另一次探测中目录变量提前展开，cd 进入主目录，
误建 .gitignore、ignored.ts、visible.ts，搜索命令未执行。

**原因** 多层命令解释导致变量在目标 Bash 执行前被替换，空目录参数触发 cd 默认行为。
**修复与验证** 使用已安装的 Linux Node 22 路径。核对三个文件均为探测时新建，按 inode 与内容
检查后删除并确认不存在。改用 TemporaryDirectory 和显式 cwd 重做探测。
回归测试用 mkdtemp 隔离，在 finally 恢复工作目录并清理。

---

## ERR-010 | 2026-12-23 | 探索路径的检查与读取必须使用同一目标

**现象** 复核时发现初稿对路径做 resolve 后校验，却用原始参数打开文件。路径形如
`link/../main.ts` 时，校验可能指向工作区内的同名文件，实际读取却走向链接外。

**原因** resolve 按文本折叠路径段，文件系统解析原始路径时会先跟随链接再处理上级目录。
**修复与防复发** 探索路径拒绝上级目录段和符号链接，读文件还拒绝多个硬链接。
执行门控把校验后的绝对路径交给工具。tests/subagent.test.mjs 用独立临时目录、内外同名文件
和链接覆盖此情况，并核对只有允许的文件前缀进入子上下文。

---

## ERR-011 | 2026-12-23 | 可解析的回复也可能已被截断

**现象** 初稿只校验最后一条无工具调用的 assistant 消息。模型以 length 结束时，
即使已有可解析 JSON，结论也可能不完整。
**原因** message_appended 只带历史消息，缺少流结束的 stopReason。
**修复与验证** 在子级流的 done 事件记录截断状态，舍弃被截断的最后一条简报。
tests/subagent.test.mjs 以合法 JSON 和 length 组合验证 failed，触限时继续保留 limited。

---

## ERR-012 | 2026-12-23 | WSL 验证命令启动失败

**现象与原因** 沙箱初始化报 setup refresh had errors。切换到获准的 WSL 后，
继承的 Windows PATH 中含空格，多层 shell 解释导致 Bash 解析命令失败。
**修复与验证** 在 WSL 中显式设置 Linux PATH，针对性测试、类型检查、全量测试及评测均通过。

---

## ERR-013 | 2026-12-23 | 测试依赖本地目录且可能误报成功

**现象与原因** 10 个旧脚本引用开发机绝对路径，在其他目录可能加载错误的源码或无法导入。
部分脚本只打印失败，review-fixes 的工具执行计数器也未实际递增。

**修复与验证** 改用相对导入和 ESM 包导入，压缩测试使用独立临时目录。补齐失败退出码、
执行计数和断言。两个 Node.js 版本在干净副本均通过全套检查，模拟失败输出和非零退出码
均会使工作流的测试步骤失败。

---

## ERR-014 | 2026-12-23 | 请求端点与模型服务商不一致

**现象与原因** 接入跨服务商角色时发现，未设置 `LLM_BASE_URL` 时，重试函数始终使用
DeepSeek 地址，密钥却按当前模型读取。这会把 GLM 或 Kimi 请求和凭证发送到错误的地址。
在代码检查中发现该问题，测试使用模拟凭证和拦截的请求。

**修复与验证** `src/ai/index.ts` 按每次请求选取同一模型的注册地址和凭证，沿用原来的
路径补全与重试。显式统一端点仍生效，此时禁止子任务跨服务商。CLI 测试逐次核对
DeepSeek → GLM → DeepSeek 的地址、模型和凭证标记，检查缺少子密钥和统一端点下的拒绝路径。

---

## ERR-015 | 2026-12-23 | 离线验证无法通过 npm exec 解析 Node 20

**现象与原因** WSL 沙箱初始化再次遇到 ERR-012，获准使用 WSL 后，`npm exec --offline`
缺少解析包所需的缓存元数据，即使本地已有对应版本的压缩包仍无法执行。

**修复与验证** 通过 `npm pack --offline` 直接使用已缓存的 node-linux-x64 20.20.2 包。
Node.js 20.20.2 和 22.23.1 的类型检查、14 个测试脚本和 10 个评测均通过。

---
