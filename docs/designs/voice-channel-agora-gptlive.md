# 实时语音 channel：声网（Agora RTC）+ GPT-Live

- 类型：设计方案（提案，尚未实现）
- 日期：2026-12-09
- 关联：语音 Orchestrator #4152（本方案是该 issue「第 1 步 · 纯对话 MVP」的一种前端实现，并预留其第 2 步的交付节奏）

## 1. 需求

用户原话：「声网 + GPT Live 可以作为一个独立的 disclaude channel 加入」。

即：**手机浏览器打开一个页面，用语音和同一个 disclaude agent 对话。** 实时听说由一个语音到语音的实时模型（GPT-Live）承担；需要查证、推理、动手的请求以「委派」的形式交给 disclaude agent 执行，结果回到语音链路里说出来。

要求与场景：

- 用户只有嘴、没有键盘和光标——确认只能靠说和听；
- 手机在局域网外也能用（能上外网即可），宿主机**不向公网开放任何入站端口**；
- 和 `feishu` / `wechat` / `rest` 一样是**独立 channel**：可单独启用/关闭、可指定 agent preset，会话、workspace、skills 与其它 channel 一致；
- 支持打断（barge-in）、挂断；刷新页面能接着同一通电话；
- 能干活：agent 有 workspace、skills、工具——今天语音后端委派没有工具，模型会答应「帮你查新闻」却查不了，这个 channel 直接解决它；
- 长任务：先说一句应对/预计时间，结果就绪后择机说，不在干活时碎碎念（#4152 第 2 步）。

非目标：

- 不在 core 里实现 RTC/音频；
- 不做外呼（SIP / 电话网）；
- MVP 不做多 agent 并发（留给 voice-orchestrator 的 FREEZE → 扇出）；
- 不替代 Feishu / WeChat / REST。

## 2. 方案摘要

```
手机浏览器（通话页，声网 Web SDK）
  │  https：页面 + 签发 token + 状态/字幕 WS
  ▼
声网桥（媒体与语音前端；独立容器/进程，可选组件）
  │  ▲
  │  └── 声网 RTC 云：双向 24 kHz PCM，**出站连接**（不需要公网 IP、不开入站端口）
  │
  ├── GPT-Live 会话（语音到语音；经 OpenAI 原生 WS 走本地模型网关）
  │       └─ session.delegation.created ──────► 任务交给 disclaude（本提案新增）
  │       ◄──── session.commentary.append / thinking.append（结果与进展）
  │
  ▼  仅回环/compose 内网的 HTTP（共享 token）
disclaude service ── voice channel 适配器 ── ChatAgent（Claude / Codex / …，workspace + skills）
```

三个决定，以及理由：

1. **媒体与语音前端放在独立桥里，不放进 core。** RTC 要 native SDK、PCM 腿、页面 TLS、模型 WS 重连，这些在 core 里既重又杂；桥已经实现并实测可用，channel 适配器只保留「任务进、结果出」的一小层，符合项目的极简原则。桥对 core 只是又一个「平台」，和 Feishu 的 WebSocket 长连接同级。
2. **语音前端选用 GPT-Live（语音到语音），而不是 #4152 第 1 步写的 ASR→LLM→TTS 级联。** 实测好处：原生 barge-in、无需维护三段管线、结果说出的首字延迟 0.9–1.2 s（健康轮次）。代价：按会话秒计费、可控性/可观测性弱于级联、依赖单一上游。channel 契约对前端是无关的（只要求任务进、结果出、能控制播放），日后若要换级联前端，不影响接线。
3. **委派走 client delegation，不走 Responses delegation。** Responses 委派的后端是模型，必须自带工具与指令；client 委派把任务交给「客户端应用」，正是让 disclaude agent 接手的位置。

## 3. 已跑通的部分（2026-12-08 / 09 实测）

**范围说明：语音前端（页面 + 桥 + 声网服务端 SDK + GPT-Live 直连）已实现、计费实测并接过真手机；它今天委派给的是一台纯文本后端模型，还没有和 disclaude 接线。** 第 4 节是本提案要新增的部分。

### 3.1 现有组件与行为

- **通话页**（浏览器）：声网 Web SDK（随包，不依赖 CDN）；一个「开始通话」按钮、字幕、静音、挂断。页面同源调桥的接口，用户不碰声网 App ID/证书。
- **桥**（常驻进程）：一通电话 = 一个声网频道 + 一个 GPT-Live 会话。
  - 建通话 `POST /api/calls`：建频道、签 token、开模型会话（握手 0.6–10 s，偶有更久）、进频道；
  - 频道里的声音混成一路 → **每 100 ms 一块**送模型（输入必须连续；按「块填满才送」会慢性掉速，实测模型只跑真实时间的 1/3）；
  - 模型的 24 kHz PCM → 抖动缓冲 → 每 10 ms 一帧推回频道；
  - 招呼在「会话开好 + 这一路通了」之后才打；用户先开口就不打；
  - 挂断 → 宽限 20 s（页面关掉 sendBeacon 缩到 5 s）内回来可沿用同一会话，不重新招呼；
  - 没人进频道 60 s、单通超 30 分钟、模型会话出错结束 → 收摊：先关模型会话（计费停止），再退频道；
  - 并发上限 3 路（对应网关 key 的并发）；超出 429。
- **恢复与重连**：刷新页面 → `POST /api/calls/{id}/token` 用同一通电话继续；模型 WS 断线 → 带对话记录重连；会话到期前 60 s 换新会话（带历史）。
- **接口**（均与页面同源）：`POST/GET /api/calls`、`GET /api/calls/{id}`、`POST /api/calls/{id}/token|leave|depart`、`GET /ws?call=`（状态/字幕）、`GET /healthz`、静态页面。
- **运维形态**：单容器，只读根文件系统、`cap_drop ALL`、nobody 运行、tmpfs；TLS 用自签证书；不开放任何入站 RTC 端口。
- **隐私**：默认日志只记时间、帧数、能量，不记内容。原始音频录制与文字转写都是**默认关闭**的可选项（只落容器的内存盘），开启需用户同意、用完即关。

### 3.2 已验证（计费 / 真机）

| 项目 | 结果 |
| --- | --- |
| 无公网 IP 主动进声网频道 | ≈0.1 s；双向 24 kHz、单声道、16 位 PCM |
| 一轮问答（含后端委派） | 1.4–2.0 s 说出首字 |
| 模型把难题交给后端、回答送回 | 正常；招呼、多轮、挂断 → 关会话 ≈1 s |
| 刷新页面 | 同一通电话、同一模型会话继续 |
| 限额与超时 | 第 4 通 429；无人进频道 60 s 收摊；AI-QoS 回退 |
| 真实手机两通（85 s、505 s） | 进房、对话、挂断均正常 |
| barge-in（干净音频） | 0.4–1 s 停止当前话轮 |
| 弱网（40±25 ms 抖动、1% 丢包） | 0 缺帧 |

client delegation 协议另用原生 WS 探针实测（不经页面）：

| 项目 | 结果 |
| --- | --- |
| `session.delegation.created` | 只有元数据（id、offset_ms、target），任务文本要靠转写重建 |
| 自动承认句 | 委派后 ≈1 s 出现；在它之前发空 `thinking.append` 可取消（另有 `acknowledgement_delay_ms` 可留出窗口） |
| 结果说出 | 健康轮次：发送 → 回执 0.7–0.9 s → 开口 0.9–1.2 s |
| 同一委派 ID 分多次送 | 支持；每条回执单独到（`client_event_id` + 时间轴 `start_ms/end_ms`） |
| 连着送三段（间隔 0.7 s） | 每段独立回执；模型收到首段 0.9 s 就开口，三段按序连续说完，无重复 |
| 逐段送（等上一段说完 3 s 再送） | 每段仍被接受并按序说出；**但模型不知道后面还有，会用已有内容自行补全**（实测把下一步算了出来）；内容重叠会重复说 |
| 取消后送到的结果 | 用户已取消、模型已回应，**过期结果仍会被完整念出** → 客户端必须丢弃 |
| 用户打断 | 停止当前话轮，回答新问题，不自行回到旧任务；旧任务结果要客户端另行交付 |
| 不送结果 | 模型不会自己回到任务（45 s 无新委派），客户端完全负责「等」 |

### 3.3 已知限制与未验证（诚实清单）

- **短句弱**：2 个字以内的短应答在「Patience」规则下可能只得到填充词（实测）；
- **背景人声**会被混进转写（「听错意思」的主要来源之一）；
- 句中停顿 ≥1.2 s 时模型可能抢话（换 prompt 后明显减少，但未根除）；
- **时间轴间歇漂移**：8 次探针中 5 次出现转写时间轴越跑越靠前、对应回答变慢（上游 `input_audio_rate_limit_exceeded` 出现过一次）；探针发送节奏核实为严格实时，**位置未定位，与委派无关**；
- 后端委派今天没有工具（hosted `web_search` 已验证可用但未部署）；
- 通话页无鉴权、自签证书；8444 上谁能开页面谁就能打（计费的）电话；
- 声网服务端 SDK 收音频有一个已知毛病（采样率/帧率需核对并重新订阅），现桥里有绕法。

## 4. 与 disclaude 的接线（本提案的增量）

### 4.1 channel 形状

- 新 channel 类型 **`voice`**：配置在 `channels.voice`（或自定义名 `channels.<name>.type: voice`，路由身份 `voice:<name>:`，与 Feishu 命名 channel 同一套规则）。
- 适配器落 `packages/service/src/channels/voice/`，在 `wired-descriptors.ts` 注册；默认 `enabled: false`，不启用则零成本。
- 能力声明（草案）：`supportsStreaming: true`（逐条结果）、`supportsMarkdown: false`、`supportsCard/File/Thread/Mention: false`。
- 媒体、页面、声网、GPT-Live 全在桥里；service 只见「任务文本进、结果文本出」和一份很小的控制契约。
- **不直接用 `POST /api/push`**：它只完成投递，没有把 agent 输出流式送回本地客户端、也没有委派绑定；REST channel 的 `/api/chat` 面向请求-响应，不适合「一通电话多轮 + 可打断」。所以新增一个窄接口（4.4）。

### 4.2 会话映射

- 一通电话 = 一个 chatId：`voice:<callId>`。`callId` 在刷新页面后不变（已验证），所以刷新不丢 agent 会话；挂断即结束该会话（按临时会话清理）。
- 任务消息（桥 → channel）映射为：

```ts
{
  messageId: `voice:${callId}:${delegationId}`, // 幂等键
  chatId: `voice:${callId}`,
  userId: caller?.userId,                       // M1 匿名；M3 接入身份后填
  content: delegatedTaskText,                   // 从 offset_ms 前后的转写重建
  messageType: 'text',
  metadata: {
    callId, delegationId, offsetMs,
    transcript: [{ role, text, startMs, endMs }], // 附近窗口，供 agent 消歧
    language: 'zh-CN',
  },
}
```

- agent preset 可指定（如 `agent: assistant`），与其它 channel 一致；workspace、skills、scheduled tools 全部复用。

### 4.3 结果回流

- agent 的文本输出 → 桥 → **`session.commentary.append`**（模型自行口语化）。进度/事实 → `session.thinking.append`（不说出来，但影响后续回答）。
- **分段**：每条 ≤500 token（协议上限），按句切；首段尽快送。一段结果的多个分段**连续送**（实测：间隔 0.7 s 三条按序说完、无重复；逐段等播完再送会让模型自行补全缺口，见 3.2）。
- **送达确认**：桥按 `session.*.appended` 的 `client_event_id` 回执（含时间轴起止）；service 以 `messageId`/`updateId` 幂等重试。
- **结束语义**：没有「任务完成」协议事件。channel 用 `done`（或电话结束）自行决定不再追加；桥对已结束通话的更新返回 410。
- **语音输出风格**：agent 的长报告不适合逐字念——默认先给 1–3 句结论（commentary），细节可落 workspace 文件/卡片的后续渠道（M2 讨论）。

### 4.4 桥 ↔ service 契约（草案，仅回环/compose 内网，共享 token）

桥 → service（voice channel 的本地入口；`channels.voice.ingressToken`）：

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/voice/ingress` | `{channelId, callId, delegationId, offsetMs, task, transcript, caller}` → 202；按 delegationId 幂等 |
| `POST` | `/api/voice/events` | `{channelId, callId, type: "ended" \| "user-leave" \| "superseded", delegationId?}` |

service → 桥（桥现有的控制口扩两项）：

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/calls/{id}/say` | `{updates: [{id, kind: "commentary"\|"thinking"\|"instructions", text, delegationId}]}` → 202，回执稍后回传 |
| `POST` | `/api/calls/{id}/cancel-task` | `{delegationId}`：丢弃该任务的待发更新；可追加一条 instructions 告知模型取消 |
| `GET` | `/api/calls/{id}` | （已有）通话状态、是否已结束 |

约束：

- 只绑定回环或 compose 内网地址，Bearer token 校验；token 只经环境变量注入，不进命令行、不进日志；
- 桥对「已结束的通话 / 未知委派」一律拒绝（避免过期结果被念出，3.2 已实测这条必须由客户端把关）；
- 任一侧重启都不丢账：桥重连模型时带对话历史；service 侧以 chatId 恢复会话。

### 4.5 取消、过期与打断

- 新委派替代旧委派、用户说「算了」、挂断 → service 取消对应 agent run，丢弃其后所有结果。
- 用户打断只停「说」，不停「后端干活」（与 #4152 一致）；被打断任务的结果进交付队列，择机再说（5 节）。
- 电话结束：service 结束会话（临时会话清理）；桥关闭模型会话与频道（计费停止）。顺序固定为先停计费再退频道。

### 4.6 配置（草案）

```yaml
channels:
  voice:
    enabled: false                 # 默认关闭；媒体/页面在桥侧，另需部署桥
    bridgeUrl: http://agora:8444   # 仅内网
    ingressToken: $VOICE_INGRESS_TOKEN
    # agent: assistant
    # 以下为桥侧参数（桥自己读），列在这里说明全貌：
    # maxCalls: 3          joinTimeoutSeconds: 60
    # graceSeconds: 20     maxCallSeconds: 1800
```

声网的 App ID / 主要证书只在桥侧（服务端签 token 用，不下发页面）；模型网关地址与 key 也只在桥侧。

### 4.7 代码落点（增量估算）

| 位置 | 内容 | 量级 |
| --- | --- | --- |
| `packages/service/src/channels/voice/` | channel 适配器：本地 ingress（含 token 校验）、IncomingMessage 构造、OutgoingMessage → 桥 `say`、通话事件、幂等与重试 | 小（数百行以内） |
| `packages/service/src/channels/wired-descriptors.ts` | 注册 descriptor（factory + 能力 + wiring） | 数行 |
| 文档 | 本文件 + 部署说明 | — |
| 桥（可选是否一并入本仓库） | 现有 Python 实现；本提案只依赖其控制口契约 | 引号外 |

## 5. 交付节奏（对齐 #4152 第 2 步）

#4152 定稿的节奏是**一条规则 + 一个循环**，内联在交付调用点：

> 队列有货 && 用户静默（VAD） && 播放空闲 → 取出 → 播；FIFO（maxsize=5，溢出即丢）；冻结即报一次 ETA，之后沉默；barge-in 停播复用既有能力。

本 channel 的实现方式：

- 结果先进 channel 侧的队列，**不直接 append**；桥只负责「现在能不能播」（用户是否在说、模型是否在说话）；
- 实测支撑：模型收到更新就开口（首段 0.9 s），**不压就做不到「择机」**；而逐条压住再送又会让模型自行补全（3.2）——所以一次交付应当**整段连续送**，只有跨任务/打断后的重投才进队列；
- 过期结果必须客户端丢弃（实测取消后仍会念）；
- ETA 用模型的自动承认句即可（≈1 s 出现）；结果能在 2 s 内到的任务，可在承认句之前用空 `thinking.append` 取消，避免说两遍。

## 6. 安全与隐私

- **页面鉴权必须补**（M3，建议紧跟 MVP）：妙搭/飞书身份或一次性口令，否则任何能打开页面的人都能消耗计费额度；接入身份后 chatId 可改为 `voice:<userId>` 以获得跨通话连续性（二选一，见第 9 节未决）。
- 证件与密钥：声网证书、模型网关 key、ingress token 均在服务端；不进页面、不进日志、不进命令行参数。
- 证书：当前自签；对外使用时换正式证书或内网 CA。
- 录音/转写：默认关闭，开启需用户同意，只落内存盘、用完即关；日志只记时间与计数。
- 并发与计费：maxCalls 与网关 key 的并发一致；单通最长时长可配。

## 7. 验收检查表（channel 落地时逐项跑）

1. 简单语音问答 → 首字 ≤2 s；
2. 需要 workspace 的任务（如「查一下仓库里 X」）→ agent 执行、结果说出、答案正确；
3. 同一委派返回 3 段 → 按序说完、无重复、无遗漏；
4. 长任务 → 只报一次 ETA，结果就绪后择机说，干活期间不碎碎念；
5. 用户打断 → 停止当前话轮；旧任务结果不抢新对话，下一拍再交付；
6. 用户取消 / 新任务替代 → 过期结果**不被念出**；
7. 挂断 → agent run 取消、模型会话关闭（计费停）、并发位释放；不残留通话与会话；
8. 刷新页面 → 同一通话、同一 agent 会话继续；
9. 第 maxCalls+1 通 → 429；无人在线 60 s → 收摊；
10. 桥或 service 重启 → 无泄漏的计费会话；重连后对话可继续；
11. 日志无内容、无密钥；转写/录音默认关闭；
12. 真手机（外网）全流程走一遍。

## 8. 里程碑

- **M0（已完成，独立于本仓库）**：语音前端（页面 + 桥 + 声网 + GPT-Live）跑通，含计费实测、真手机、断线重连、限额。
- **M1（本提案）**：`voice` channel 适配器 + 本地 ingress + 结果回流 + 配置 + 单测；bridge 增加 `say` / `cancel-task`；验收 1–3、7–9。
- **M2**：交付节奏（ETA、队列、静默+空闲才播）、取消/过期语义、长结果策略；验收 4–6、10。
- **M3**：身份与接入控制（妙搭/飞书）、命名 channel 多实例、正式证书、运维文档。
- **M4（可选）**：voice-orchestrator 的 FREEZE/扇出接入本 channel（意图快照 + ResultSink 已有实现）。

## 9. 风险与未决问题

风险：

- 上游依赖：语音模型与模型网关的可用性/并发/计费；时间轴间歇漂移来源未定位（5/8 探针），真实链路上未复测；
- 识别质量：短句、背景人声、抢话（3.3）；
- 声网 SDK 的已知接收毛病与原生库的版本耦合；
- 单机自签证书与无鉴权只适合内网试运行。

请 owner 决定：

1. 桥源码是否一并入库（Python；当前是独立工程），还是只作为外部依赖通过契约对接；
2. channel 类型名 `voice` 还是 `agora`；
3. chatId 用「一通电话一个」（默认，无跨通话记忆）还是「一个用户一个」（需身份）；
4. 是否顺带部署 hosted `web_search` 到桥的 Responses 委派（临时方案），还是在 M1 直接交给 agent；
5. 语音前端最终是否换成 #4152 第 1 步的 ASR→LLM→TTS 级联（channel 契约不变）。

## 10. 附录：现有桥的公开接口

| Method | Path | 说明 |
| --- | --- | --- |
| `GET` | `/` | 通话页（同源静态文件） |
| `POST` | `/api/calls` | 建通话 → `{id, appId, channel, uid, token}`；满 429 |
| `GET` | `/api/calls` | 进行中的通话（不含 token） |
| `GET` | `/api/calls/{id}` | 通话还在不在（刷新用） |
| `POST` | `/api/calls/{id}/token` | 同一通话再签 token（刷新回来接着打） |
| `POST` | `/api/calls/{id}/leave` | 挂断：立即收摊 |
| `POST` | `/api/calls/{id}/depart` | 页面关掉：宽限期缩到 5 s（sendBeacon） |
| `GET` | `/ws?call={id}` | `{type: state\|caption\|ended}` |
| `GET` | `/healthz` | 健康检查 |

复现（单机）：

```sh
cp .env.example .env && chmod 600 .env   # 声网 App ID/证书、模型网关地址与 key
./gateway/make-cert.sh                   # 自签证书（仅首次）
docker compose up -d --build             # 单容器
# 打开 https://<host>:8444/ ，点「开始通话」
curl -sk https://127.0.0.1:8444/healthz  # 健康
curl -sk https://127.0.0.1:8444/api/calls # 核对没有残留通话
```