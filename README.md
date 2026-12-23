# mini-pi

[![CI](https://github.com/xje233/mini-pi/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/xje233/mini-pi/actions/workflows/ci.yml)

从 0 手写的极简 coding agent harness —— 对照 pi（生产级 agent 框架）源码逐层学习
agent 的工程实现方式。

不是"调 API 的聊天脚本"：agent 循环、工具调用、流式输出、上下文压缩、工具路由、
可观测性（trace）……每一层能力都亲手实现，每个关键设计决策都对照生产实现
（pi / Claude Code / Codex / OTel semconv）记录取舍与出处，并做真机端到端验证。

- 内核与 UI 解耦。运行时使用 TypeBox 校验参数、@vscode/ripgrep 搜索文件、picomatch 匹配路径。
- 14 个确定性测试文件（`npm test`）+ 10 个评测场景（`npm run eval`）+ 类型检查
- 每层实现日志见 [DEVLOG.md](./DEVLOG.md)；故障复盘见 [ERRORS.md](./ERRORS.md)

## 持续集成

向 `main` 推送或提交目标分支为 `main` 的 PR 时，GitHub Actions 在 Ubuntu 上分别使用
Node.js 20 和 22 运行 `npm ci`、`npm run typecheck`、`npm test` 和 `npm run eval`。
测试和评测使用模拟模型，无需 API 密钥。点击上方徽章可查看运行记录或手动触发 CI。

## 能力总览

按实现顺序排列（对应 [DEVLOG.md](./DEVLOG.md) 的 F1–F19）：

| # | 能力 | 要点 |
|---|------|------|
| F1 | 一层 Agent Loop | 双层循环（外层等用户 / 内层跑工具直到模型不再要工具）；哑内核 + 事件流，UI 逻辑全在会话层 |
| F2 | 多模型切换 | 声明式注册 `deepseek / glm / kimi`，`provider/modelId` 二级寻址，`/model` 运行时切换（auth 预检） |
| F3 | 工具调用 | `read_file` / `write_file` / `list_dir` / `run_command`；工具错误回填为结果，让模型自愈 |
| F4 | 参数校验 | typebox 先 Convert 强转、再 Check 严校；错误文本是写给模型的提示词，坏参数进不了文件系统 |
| F5 | 截断保护 | `finish_reason=length` 时本轮所有 tool_calls 一律不执行、逐个回填错误（协议配对不破） |
| F6 | Steering | 执行期间的用户输入缓存在队列，在回合边界注入（one-at-a-time FIFO） |
| F7 | Abort + 迭代上限 | `/stop` → AbortSignal 贯穿流式读取与子进程；`MAX_TURNS` 超限时柔性收尾 |
| F8 | 流式输出 | 手工 SSE 解析逐 delta 渲染；连接阶段失败指数退避重试（流开始后不重试） |
| F9 | 记忆 | JSONL 会话底账 + `--resume` 重放；超阈值自动压缩（结构化摘要 + 保留近期，底账不删） |
| F10 | 质量 | 以 DEVLOG 行为为基准的代码审查（修复 2 个高危缺陷）+ 项目内回归测试套件 |
| F11 | 工具路由 | `ToolRegistry` + `DENY_TOOLS`（暴露过滤）/ `ENFORCE_RULES`（参数级执行门控）双层权限 + `search_tools` 软路由 |
| F12 | 可观测性 | 旁听事件流重建 span → JSONL 落盘 → `/trace` 树展示；默认脱敏，内容门控 opt-in |
| F13 | 护栏审计 | `tool_decision` 事件（source 归因：config/rule/hook/user_*）→ JSONL 审计账本 + `/audit`；暴露层隐藏启动留痕 |
| F14 | 交互式审批 | `ASK_TOOLS` 命中时暂停询问（y/a/n），EOF/中止 fail-closed；人工决策归因入审计 |
| F15 | Eval | 脚本化模型 + 真实工具 + trace 断言的确定性 eval 套件；基线对比，失败 exit 1 |
| F16 | 界面 | 极简 TUI：组件化行级 diff、底部活动区、raw mode 编辑器（历史/光标）、单键审批；非 TTY 自动降级纯文本 |
| F17 | 代码工具 | `glob` 发现文件、`grep` 搜索内容、`edit` 精确替换。详见 [实现日志](./DEVLOG.md) |
| F18 | 前台子代理 | 可选的 `subagent` 工具。只读 explorer 使用独立上下文，父级收到带证据的简报 |
| F19 | 子代理角色配置 | 通过 JSON 文件声明角色提示、可选模型和只读工具范围 |

## 快速开始

**环境要求**：Node.js >= 20

```bash
npm install
cp .env.example .env    # 至少填入一个 provider 的 API Key
npm start
```

运行方式：

```bash
npm start                    # 交互模式：自动选第一个配了 Key 的模型
npm start glm/glm-4.6        # 指定初始模型（provider/modelId 二级寻址）
npm start -- --resume        # 恢复上次会话（-- 之后是脚本参数）
```

内置模型（均走 OpenAI 兼容端点）：

| provider/modelId | Key 环境变量 | 上下文窗口 |
|---|---|---|
| `deepseek/deepseek-chat` | `DEEPSEEK_API_KEY` | 128k |
| `deepseek/deepseek-reasoner` | `DEEPSEEK_API_KEY` | 128k |
| `glm/glm-4.6` | `GLM_API_KEY` | 200k |
| `kimi/kimi-k2` | `MOONSHOT_API_KEY` | 256k |

## 使用

### 交互式界面（TTY）

启动后是 pi 风格的极简 TUI：底部固定输入框与状态栏，历史输出追加进终端
scrollback，流式回复在活动区原地更新。

- 输入历史：↑ / ↓；光标：← / →、Home / End；行编辑：Ctrl+A / E / U / K / W
- Enter 提交；执行期间的提交 = steering（回合边界生效，one-at-a-time）
- Ctrl+C：空闲时退出、执行中中止；Ctrl+D（空行）退出
- 管道 / CI（非 TTY）自动降级为纯文本输出，不初始化 TUI

### 代码工具

以下为模型调用参数。路径相对启动目录，搜索结果相对指定的搜索目录。
用 npm 安装时请保留可选依赖，以便自动安装当前平台的 ripgrep。

| 工具 | 参数示例 | 行为 |
|---|---|---|
| `glob` | `{"pattern":"src/**/*.ts"}` | 列出路径，无斜线的模式匹配文件名 |
| `grep` | `{"pattern":"MAX_TURNS","glob":"*.ts","literal":true,"context":2}` | 返回路径、行号与内容，默认正则，可设 ignoreCase |
| `edit` | `{"path":"src/main.ts","oldString":"MAX_TURNS ?? 30","newString":"MAX_TURNS ?? 50"}` | 区分大小写和换行，默认唯一匹配，批量替换需 replaceAll |

搜索支持目录 `path` 和行数 `limit`（默认 100，上限 500），最多 32 KiB 正文，10 秒超时。
已有按工具名配置的权限需要分别考虑新工具，例如 `ASK_TOOLS=write_file,edit,run_command`。
只限制 `write_file` 不会自动限制 `edit`。`glob`、`grep`、`edit` 均属于 `fs:*`，`run_command` 属于 `shell:*`。

### 只读子代理

默认关闭。在项目目录下用以下命令启用，示例同时开启委派审批。

```bash
MINI_PI_SUBAGENT=1 ASK_TOOLS=subagent npm start
```

启动后输入「请委派 explorer 在 src 和 evals 中追踪审批拒绝后的消息流，列出文件、符号和未验证项」。
模型调用 `subagent({"agent":"explorer","task":"…"})` 时，按 `y` 批准本次委派。
工具说明要求模型仅按用户明确指示委派，是否发起由模型判断。需要人工把关时请保留审批。

- 主循环等子任务结束。子级只接收角色提示、通用简报要求和任务，默认使用委派时的父模型。父会话只保存委派调用和简报。
  `/trace` 可展开查看同一任务下的子级请求和工具，`/audit` 可按简报的 `childRunId` 对照拒绝记录。
- 子级只用父级当前已暴露的 `glob`、`grep`、`read_file`，不能写入、执行命令、动态加载工具或再次委派。
  路径限制在工作区，跳过隐藏项、node_modules 和 dist。子级读文件只取前 16 KiB。
  子调用沿用 `ENFORCE_RULES`，命中 `ASK_TOOLS` 直接拒绝，不继承父级曾批准的操作。
  文件路径检查无法隔离并发替换，也不能保证普通文件中没有敏感信息。
- 每个用户任务最多委派两次，失败也计入。每项最多 4 轮加 1 次收尾，共 60 秒，简报最多 4,000 字符。
  子模型请求另行计费，底层连接重试另计。`/stop` 同时中止父子任务，子级超时后父级仍可继续回答。
  简报的 `status` 区分完成、触限、超时、中止与失败，证据由子模型提供，重要结论应按出处复核。

#### 添加角色

先查看[角色示例](./docs/subagent-roles.example.json)，确认信任文件内容后在项目根目录运行

```bash
MINI_PI_SUBAGENT=1 MINI_PI_SUBAGENT_ROLES_FILE=docs/subagent-roles.example.json ASK_TOOLS=subagent npm start
```

输入「请委派 reviewer 检查 src/main.ts 读取角色配置时如何处理错误」。
父模型可以调用 `subagent({"agent":"reviewer","task":"检查 src/main.ts 读取角色配置时如何处理错误"})`。
示例中的 `reviewer` 仅能搜索和读取文件，`planner` 禁用全部工具并固定使用 DeepSeek Chat。

配置文件是 UTF-8 JSON 数组，每项声明一个角色。可复制示例到工作区外，改用绝对路径。
程序只在启用委派时读取指定文件一次，相对路径按启动目录解析。未指定文件时仅有内置 `explorer`。
`npm start` 会读取当前目录的 `.env`，请先核对其中的设置。角色文件、提示和描述都不要包含密钥。

- `name` 必填，以小写字母开头，只含小写字母、数字、下划线或连字符，最长 32 字符，不能重名或覆盖 `explorer`。
- `description` 和 `systemPrompt` 是必填的非空文本。父模型通过工具说明看到名称和描述。
  子模型收到所选角色的提示，程序统一追加工作区约束与 JSON 简报要求。
- `tools` 可省略，默认允许上述三种只读工具。列表不可重复，实际权限取列表与父级当前可见工具的交集。
  `[]` 表示无工具。各角色共享每个用户任务的两次委派额度。
- `model` 可省略，随父级 `/model` 切换。指定时使用 `/model` 列出的全名或唯一的短名。
  跨服务商委派会将子任务及其读取的内容发往所选服务商，需配置对应密钥。
  缺少密钥或设置了统一端点 `LLM_BASE_URL` 却跨服务商委派时，子任务返回 `failed`，不会回退到父模型。

文件无法读取、JSON 无效、字段多余、模型未知或声明不符合上述要求时，启动报错并退出。
模型调用时只能指定已注册的角色和任务，不能临时修改配置。

### 斜杠命令

| 命令 | 说明 |
|---|---|
| `/model` | 列出全部模型与当前模型 |
| `/model <provider/modelId>` | 切换模型（先做 auth 预检，下一轮生效） |
| `/compact` | 手动排程上下文压缩（下一次 LLM 请求前执行） |
| `/stop` | 立即中止当前任务（流式输出与工具执行同时中断） |
| `/trace` | 查看最近任务的 trace 树（带 ttft、耗时、事件标注） |
| `/audit` | 查看权限决策审计（拦截/放行归因、规则证据、trace 关联） |
| `exit` | 退出（`--resume` 可恢复会话） |

执行期间输入普通文本 = steering（缓存在队列、回合边界注入）；输入 `exit` = 当前回合结束后退出。

### 环境变量

全部旋钮（默认值见括号）：

| 变量 | 说明 |
|---|---|
| `DEEPSEEK_API_KEY` / `GLM_API_KEY` / `MOONSHOT_API_KEY` | 每个 provider 一个 Key，共存互不影响 |
| `LLM_BASE_URL` | 任何 OpenAI 兼容端点（默认 provider 自带地址，路径自动补全） |
| `LLM_TIMEOUT_MS` | 请求超时，含流式读取全程（120000） |
| `LLM_MAX_RETRIES` | 连接阶段失败重试次数（3） |
| `LLM_MAX_TOKENS` | 输出 token 上限（provider 默认） |
| `MINI_PI_SUBAGENT` | 设为 1 时注册前台只读探索工具（默认关闭） |
| `MINI_PI_SUBAGENT_ROLES_FILE` | 启用委派时加载的角色 JSON 文件路径（默认不加载） |
| `MAX_TURNS` | 单任务最大 LLM 回合数，防失控（30） |
| `COMPACT_RESERVE_TOKENS` | 压缩触发线预留空间（16384） |
| `COMPACT_KEEP_RECENT_TOKENS` | 压缩时必保留的近期 token（20000） |
| `DENY_TOOLS` | 暴露过滤：命中的工具从请求中移除，模型看不见（逗号分隔，`shell:*` 形式） |
| `DEFER_TOOLS` | 软路由：命中的工具延迟加载，模型经 `search_tools` 按需召回 |
| `ENFORCE_RULES` | 执行门控：参数级 `argsRegex` 规则（如禁 `rm`） |
| `ASK_TOOLS` | 交互审批：命中的工具在执行前询问（y=本次 / a=本会话总是 / n=拒绝） |
| `SYSTEM_PROMPT` | 覆盖默认 system prompt |
| `MINI_PI_TRACE_CONTENT` | 置 1 时 trace/audit 记录正文（截断 200 字符）；默认只记长度/计数 |
| `AUDIT_ALLOW` | 置 1 时审计记录自动放行决策；默认只记拦截与人工决策 |

## 架构

### 分层视角

项目沿通用 agent 分层视角（L1 推理 → L6 界面）自内向外推进：先打牢推理与上下文
底座，再向上补动作（工具/路由）与观测（Trace / 审计 / 审批 / Eval），最后是极简
TUI 界面。当前实现覆盖 L1–L3 主体、L5 的完整观测链路与 L6，完整形态见下图：

![agent 分层参考](docs/structure.png)

### 目录结构

```
src/
├── main.ts                  # 会话层：TUI/纯文本分流、斜杠命令、审批（循环不感知 UI）
├── ai/                      # LLM 层
│   ├── index.ts             #   StreamFn 契约、流式实现、连接重试、消息 ↔ wire 转换
│   ├── sse.ts               #   手工 SSE 解析（TextDecoder 跨 chunk 多字节）
│   └── models.ts            #   模型注册表 + 二级寻址 + Key 解析
├── agent/                   # Agent 内核（哑内核：不打印、不读 env、只发事件）
│   ├── agent-loop.ts        #   双层循环、事件流、steering / abort / 迭代上限
│   ├── subagent.ts          #   前台只读探索、权限收窄和简报
│   ├── tools.ts             #   注册 7 个内置工具
│   ├── search.ts            #   glob 与 grep 共用搜索进程管理
│   ├── edit.ts              #   唯一匹配与原子替换
│   ├── workspace-path.ts    #   三个新工具共用的路径检查
│   ├── validation.ts        #   参数校验（Convert → Check → 错误格式化）
│   ├── compaction.ts        #   自动压缩（估算 / 阈值 / 安全切点 / 摘要 prompt）
│   ├── tool-registry.ts     #   工具路由：registry + 暴露过滤 + 执行门控
│   └── soft-routing.ts      #   search_tools 元工具 + 活跃集差分声明
├── session/                 # 持久化：append-only JSONL 底账 + 重放投影
├── telemetry/               # L5 观测：事件流重建 span / JSONL store / 树视图 / 护栏审计
├── eval/                    # L5 eval：脚本化模型 harness + 基线对比 runner
└── ui/                      # L6 界面：ANSI/宽度/组件/编辑器/终端/App（极简 TUI）
tests/                       # 确定性回归测试（npm test）
evals/                       # eval 用例 + 基线（baseline.json）
docs/                        # 调研存档（对照 pi / Claude Code / Codex / OTel）
```

### 核心设计原则

贯穿全部实现的五条原则（每条在 DEVLOG 中都有对照 pi 源码的出处）：

1. **哑内核 + 事件流**：循环只发 `AgentEvent`、不做任何打印；UI 与 trace 都是事件的旁路消费者
2. **systemPrompt 与对话历史分离**：仅在 LLM 调用边界拼接，历史保持 provider 中立
3. **调用边界转换**：内部统一消息格式，出网时才转成 wire 格式——换协议只改一处
4. **投影变、底账不变**：压缩与恢复只追加条目（compaction / model_change），历史底账永不改写
5. **观测旁路**：trace 收集器整体吞错、落盘失败静默——观测失败绝不影响主流程

## 测试与质量

```bash
npm run typecheck   # tsc --noEmit
npm test            # 11 个测试文件，覆盖代码工具：控制流 / 审查回归 / 路由 / 会话与压缩 / 软路由 / 流式 / trace / 审计 / 审批 / UI
npm run eval        # 确定性 eval（脚本化模型 + 真实工具 + trace 断言），与基线对比；失败 exit 1
npm run eval -- --update-baseline   # 更新 eval 基线
```

## 文档

| 文档 | 内容 |
|---|---|
| [DEVLOG.md](./DEVLOG.md) | 每层实现日志：做了什么、关键设计决策（对照 pi 源码位置）、验证结果、排障与踩坑 |
| [ERRORS.md](./ERRORS.md) | 6 个典型故障复盘（404 / EOF / readline 丢行 / 无校验参数 / 模型方言 / TTY 回显） |
| [docs/memory-research.md](./docs/memory-research.md) | 上下文记忆调研（对照 pi 实证） |
| [docs/tool-routing-research.md](./docs/tool-routing-research.md) | 工具路由调研（Claude Code 双层权限 / Tool Search / pi loader 模式） |
| [docs/observability-research.md](./docs/observability-research.md) | 可观测性调研（pi callback / Codex rollout / OTel semconv） |

## License

[MIT](./LICENSE)
