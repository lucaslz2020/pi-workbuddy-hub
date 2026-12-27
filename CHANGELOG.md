# Changelog

## [0.1.8] — 2026-12-27

### 修复

- **上游 429 失败被包成「Connection error.」，自动换号仍不触发**（[#5](https://github.com/lucaslz2020/pi-workbuddy-hub/issues/5) 续）：
  `src/provider/stream.ts` 的 fetch 包装在上游非 2xx 时 `throw new Error(failureMessage(...))`，openai SDK 会把
  fetch 抛出的非 `APIError` 一律重新包成 `APIConnectionError("Connection error.")`，HTTP 状态码与真正的失败文本
  （`（http 429）` / `code=6004` / 「使用量已超出频率限制」）全部丢失 —— 宿主只看到 `Connection error.`，
  于是不记 `failover.json`、不弹 🔀、不换号。现在改为**返回**一个带原状态码（`KIND_STATUS[kind]`）与
  `failureMessage(...)` 解释文本的 `Response`，让 SDK 走正常 HTTP 错误分支，`errorMessage` 保留
  `429 workbuddy 上游失败（http 429）：…`，`classifyError()` 可稳定判为限流并自动换号。
  新增回归测试 `test/issues-5-connection.test.mjs`（3 例）。

## [0.1.7] — 2026-12-27

### 修复

- **桌面端 5.13.1 迁移后的登录态读不到，签到/聊天仍用 vault 里的旧 token 报 401**：
  WorkBuddy 5.13.1（2026-12-14）把桌面端 live auth 迁到 `~/.workbuddy/auth/`，旧目录
  `<CodeBuddyExtension>/Data/Public/auth/` 从此不再更新。插件两处都还只扫旧目录：
  - `src/desktop.ts` 的 `defaultDesktopAuthDirs()` 新增现行目录 `$WORKBUDDY_CONFIG_DIR/auth`
    （默认 `~/.workbuddy/auth`），排在所有 `CodeBuddyExtension` 旧目录之前；Windows / Linux / macOS 一致，
    `WORKBUDDY_AUTH_FILE` 仍最高优先级；
  - `src/accounts.ts` 的来源优先级改为「账号簿 > 桌面端 live 文件 > vault」，`listAccounts()` 允许桌面端
    同 id 记录覆盖 vault 旧快照 —— 否则同一个号合并后仍会拿着 vault 里那份已被吊销的 token 去签到；
  - 回归测试覆盖 macOS / Linux / Windows 候选顺序、`WORKBUDDY_CONFIG_DIR` 覆盖、以及「旧目录幽灵快照不抢现行文件」。
- **自动换号未识别「使用量已超出频率限制」的 429 文案**（[#5](https://github.com/lucaslz2020/pi-workbuddy-hub/issues/5)）：
  - `RATE_WORDS` 补上上游实际文案的关键词（`超出频率限制` / `使用量已超出` / `频率限制`），并新增业务码
    `CODE_USAGE_RATE_LIMIT = 6004`；
  - 错误经 subagent / A2A 传回宿主只剩纯文本时，`classifyError()` 会从 `（http 429）` / `code=6004` /
    `"code":…` 里还原 HTTP 状态码与业务码兜底；
  - 修正关键词互相误判：上游忙（14003，对外也是 429）的解释文案写着「这不是账号被限流」，以前会被
    「限流」子串判成账号限流；反过来 `failureMessage` 给账号限流的解释里有「（与模型负载无关）」，
    又会被误判成上游忙。现在先擦掉否定式措辞，且结构化业务码优先于文本关键词。
- **缩进代码围栏导致后续正文被 `DsmlStreamBuffer` 截断并丢弃**（[#6](https://github.com/lucaslz2020/pi-workbuddy-hub/issues/6)）：
  - `dsml.ts` 的 `ignoredSpans()` 改为允许围栏前有前导空白（含列表项里的 `    ```bash` 缩进代码块），
    开围栏整行归入忽略区，闭围栏要求同字符、长度不短于开围栏且该行只有标记（CommonMark 口径）；
  - 行内代码 span 仅在遇到**同数量**反引号时闭合，3 个及以上反引号出现在行中且没有配对时按普通文本放行，
    不再把其后的整段回复标记成「永不闭合」扣留到 `flush()`；
  - `stream.ts` 的 `processFrame()` 在遇到 `finish_reason` 非空或 `data: [DONE]` 时**先** `flush()` 缓冲、
    把残余文本帧排在收尾帧之前；收尾帧自身带 content 时与缓冲尾文本按顺序合并成一帧；
    底层流结束时只兜底剩余尾帧/文本，且 `data: [DONE]` 不会重复发送。
- 新增回归测试 `test/issues-5-6.test.mjs`、`test/issues-5-hook.test.mjs`（14 个用例）。

## [0.1.6] — 2026-12-15

### 修复

- **Windows 版本化安装取不到 at-rest 密钥 / 提示只给 macOS 脚本**（[#2](https://github.com/lucaslz2020/pi-workbuddy-hub/issues/2)）：
  5.12.x 的 per-machine 安装把真正的 Electron 主进程放在 `%ProgramFiles%\WorkBuddy\versions\<ver>\WorkBuddy-app.exe`，
  根目录的 `WorkBuddy.exe` 是 .NET 启动器（无视 `ELECTRON_RUN_AS_NODE` / `-e`，只打印 `activation-log` 并返回 0），
  以前候选先命中了启动器、`JSON.parse` 抛错又被 `ensureAtRestKey()` 的 `catch {}` 吞掉，表现就是一句
  「本机还没有 at-rest 密钥」。
  - `appExecutableCandidates()` 现在先枚举 `versions\<ver>\` 下的 `WorkBuddy-app.exe` / `WorkBuddyAI-app.exe`
    （`activation.record` 指向的当前版本最前，其余按版本号倒序），再考虑 legacy 名字；
  - legacy `WorkBuddy.exe` / `WorkBuddyAI.exe` 必须同目录有 Electron 特征（`resources\app.asar` 或 `icudtl.dat`）才算候选，
    没有就跳过 —— .NET 启动器不会再抢占第一名；`WORKBUDDY_APP_EXECUTABLE` 仍然优先级最高；
  - 失败原因不再被吞：记录探到的 exe 以及 stdout/stderr 前 160 字节（如「输出不是 JSON（stdout 前 160 字节：activation-log launch …）」），
    `/wb key` 与 `/wb doctor` 可以查看密钥来源、探测过的候选路径、keyblob 是否匹配和上次失败原因（不含密钥本身）；
  - 加密凭据缺密钥的提示按平台给（Windows 提示 `WORKBUDDY_APP_EXECUTABLE` 指向 `*-app.exe`、`/wb key` 看详情），
    不再让 Windows/Linux 用户去跑一个只会退出说「仅用于 macOS」的脚本；
  - `bin/extract-at-rest-key.mjs` 补齐 Windows / Linux：走 `ELECTRON_RUN_AS_NODE=1` 自动探测并提取，
    输出不是 JSON 时明确报告，不再直接 `exit(1)`。
- **Linux 找不到桌面端凭据与可执行文件**（[#3](https://github.com/lucaslz2020/pi-workbuddy-hub/issues/3)）：
  - 新增 `src/desktop.ts` 作为桌面端凭据路径的**唯一一份**规则，账号层与 provider 共用；
    Linux 同时查 `$XDG_CONFIG_HOME`（默认 `~/.config`）和 `$XDG_DATA_HOME`（默认 `~/.local/share`），
    并保留 `WORKBUDDY_AUTH_FILE` 的最高优先级；
  - Linux 可执行文件候选加入 `/opt/WorkBuddy/workbuddy`（及 `/opt/WorkBuddyAI/workbuddy` 等），
    仍允许 `WORKBUDDY_APP_EXECUTABLE` 覆盖。
- **国际版（WorkBuddy AI）登录态文件 `workbuddy-desktop-ai.info` 未被识别**（[#4](https://github.com/lucaslz2020/pi-workbuddy-hub/issues/4)）：
  桌面端凭据候选同时包含 `workbuddy-desktop.info` 与 `workbuddy-desktop-ai.info`（所有平台目录 × 两个文件名），
  两个文件可同时存在：账号层合并列出全部，provider 按凭据自身 `domain`（`regionOf()`）区分国内/国际。
- **`/wb add` 之后 `/model` 里没有 WorkBuddy 模型**（[#2](https://github.com/lucaslz2020/pi-workbuddy-hub/issues/2) 附带问题）：
  pi 1.7+ 只列出在 `auth.json` 里有凭据的 provider，而 `/wb add` 只写账号簿（`multi/`），不写 `auth.json`。
  - `/wb add` 成功后的提示明确写出还要 `/wb use <id>`，并说清当前 `workbuddy` / `workbuddy-global` 槽位是空的还是另一个号；
    账号已经是激活号时提示已激活；
  - `/wb doctor` 新增「provider 准入」一节：检查两个 provider 的 `auth.json` 槽位，有账号但没槽位时明确写
    「pi 1.7+ 不会列出该 provider 的模型，执行 /wb use 激活」；
  - `/wb use` 成功后会尽力调用 pi 的 `modelRegistry.refresh({ providers })` 让当前会话的模型快照立刻更新；
  - `/wb logout [cn|global]` 现在会**删除对应区域在 `auth.json` 里的槽位**（先备份、只删本扩展的键，不动别的 provider）；
    登出后模型从列表消失是预期行为，界面提示里也这么写；
  - README「安装」「加账号」「账号从哪来」补全了 `/wb add` → `/wb use` → `/model` 的先后关系，以及三个平台的文件位置表、
    自动取密钥的候选顺序与 `WORKBUDDY_APP_EXECUTABLE` / `WORKBUDDY_AT_REST_KEY` / `WORKBUDDY_AUTH_FILE` 的用法。
- `WorkBuddyCredentialStore` 构造函数去掉 TS 参数属性，Node 22/24 下 `npm run unittest` 也能直接跑（以前会报
  `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`）。
- 新增回归测试 `test/issues-2-3-4.test.mjs`（15 个用例）：Linux 双 XDG 根与 `WORKBUDDY_AUTH_FILE` 优先级、
  国内/国际文件名与区域判定、Windows 版本化布局与 .NET 启动器过滤、Linux `/opt/WorkBuddy/workbuddy` 候选、
  探测失败可见、`/wb add` 提示、`/wb doctor` 准入检查、`/wb logout` 清槽位、`/wb key` 不含密钥。

## [0.1.5] — 2026-11-17

### 修复

- **调试日志与故障提示不再干扰别的 provider**（[#1](https://github.com/lucaslz2020/pi-workbuddy-hub/issues/1)）：
  hook 是全局的，以前 `after_provider_response` / `message_end` 无条件
  `console.warn` 事件 keys，并且对所有 provider 的 429/5xx/401 都会走 WorkBuddy 的
  故障判定 —— 于是用 anthropic 等模型时，TUI 上会冒出
  `[workbuddy-hub] hook after_provider_response 事件 keys: …`，还会弹
  「上游模型负载高，与账号无关；退避重试（不换号）」这种把别人的故障算到
  WorkBuddy 头上的提示，甚至可能把 WorkBuddy 的号记成故障/切走。
  - 三个 hook（`before_agent_start` / `after_provider_response` / `message_end`）现在
    只对 `workbuddy` / `workbuddy-global` 的请求生效；认不出 provider 一律不管（宁可少管一次）。
  - 归因用**发请求的那个 provider**：`message_end` 取 `assistant.provider`（异步切模型也不会误判），
    `after_provider_response` 的事件没有 provider 字段，取 `before_provider_request` 记下的那次请求；
    账号也从该 provider 的 `auth.json` 槽位反查，不再拿「随便第一个当前号」。
  - 自动换号限定在**同一个 provider** 内找备用号：模型绑在 provider 上，把国内号写进国际槽位
    并不会让下一次请求换号，只会报一个假的「已切换」。没有同区域备用号时如实提示。
- **调试日志默认关闭**：`[workbuddy-hub] hook …` 只在 `PI_WORKBUDDY_DEBUG=1`（或 `WORKBUDDY_DEBUG=1`）
  时输出，且同样只对本扩展的 provider 生效。
- 新增回归测试 `test/hook-scope.test.mjs`：非 WorkBuddy 请求无日志/无提示/不记账；
  WorkBuddy 请求照旧提示并按 provider 归因；`message_end` 以消息自带的 provider 为准；
  调试日志默认关闭、开了也只对本扩展输出。

## [0.1.4] — 2026-11-13

### 修复

- **切换账号后请求仍然是上一个号发出的**（「切了成功但还是失败」）：
  `/wb use` 与自动改号写的三处（vault、provider 刷新副本、`auth.json`）都是对的，
  但 provider 的 `WorkBuddyCredentialStore` 在**进程内缓存**着上一次解析结果，
  而用来丢缓存的那个「公开入口」一直是空转：
  - 旧实现读 `modelRegistry.getRegisteredNativeProvider(id).oauth.refreshToken()`；
  - 本包用 legacy 的 `pi.registerProvider(id, config)` 注册，它落在 registry 的
    `extensionProviders` 里，而 native getter 读的是 `nativeExtensionProviders` ——
    对这个 provider **永远返回 `undefined`**；
  - 于是回调静默 `return false`，缓存一点没动：界面报「已切换」，之后的请求
    继续用旧 token，新号一直「失败」。

  现在改为 provider 模块直接导出 `invalidateCredentialCache(providerId)`
  （`src/provider/register.ts`），由 `index.ts` 注入给 `switch.ts`，不再依赖上下文里
  有什么、也不再依赖 registry 的内部形态。失效真的失败时，`/wb use` 会明确说
  「请 `/reload` 或重启 pi」而不是含糊的「可能要 reload 才生效」。
  - 顺手修掉 `/wb logout` 清凭据后没有清目录时间戳（`catalogFetchedAt`）——
    登出后重新登录可能拿到旧的模型目录缓存。
  - **缓存改成了「会自己校对」的**：只修失效入口还不够——若写文件的是别的上下文
    （另一个 pi 窗口、hook、手改 `auth.json`），本进程的缓存还是旧的。现在
    `resolve()` 每次先比对一次磁盘上的 uid 指纹（刷新副本 + auth.json 槽位），
    变了就自动重解析。比较的是 uid 而不是 token，所以正常的 token 续期不会触发重读。
  - 新增回归测试 `test/switch-invalidate.test.mjs`（`npm test` 会跑）：
    验证「跨上下文改磁盘 → 缓存让位」、「同 uid 续期不重读」、
    「`invalidateCredentialCache()` → 下一次请求真的换号」以及
    「native getter 拿不到 legacy 注册的 provider」这个根因。

## [0.1.3] — 2026-11-12

### 新增

- **`/wb status` 显示积分与总积分**：新增「积分」列（账号当前可用余额），表尾一行「积分合计」。
  CLI 的 `wb-checkin` 同样显示单账号余额与合计，`--json` 多出 `credits: {total, accounts, known}` 与
  每个账号的 `balance`。余额与签到活动累计（`total_credits`）是两个口径，分开报，绝不加在一起。
  - 余额读 `/v2/billing/meter/get-user-resource`（企业成员走 `/billing/meter/get-enterprise-user-usage`），
    与 `provider/client.ts` 的 `fetchCredits()` 同一条路径，但只读且**日志不落 token**。
  - 读不到时显示 **`未知`**，合计行注明「（3/4 个账号读到余额）」—— 读不到不等于 0 分；
    余额查询失败不影响签到结论与退出码。
  - **没读到会告诉你为什么**：网关抽动/限流/非 JSON 重试一次再下结论，
    仍失败就在合计行下多一行「余额没读到：上游限流（http 429）」之类的原因。
    以前这一步静默返回 `undefined`，界面只剩下一个「未知」，看起来像功能没生效。
  - 余额查询限 **3 并发**（与批量签到一致）：上游对同 IP 并发敏感，
    十几个请求一口气发出去，回来的可能就是几个 429 和几个「未知」。

### 修复

- **昵称不再停在扫码那一刻**：`Alice199` → `Alice1999` 这类在客户端改名后，vault 里存的仍是旧昵称，
  列表里看着就像「这个号没加进来」。现在同一个号（区域 + uid 相同）合并时，**昵称取桌面端
  live 文件那条**（登录时现写、最新），id / token / 来源仍跟着原来的规则走，签到记录 key 不变。

## [0.1.2] — 2026-11-12

### 修复

- **同一个号不再出现两条**：账号 id 的口径是 `sha256(uin||uid)`，所以同一个号先是「只有 uid」、
  后来变成「带 uin」的登录态时，会算成两个 id —— `/wb status` 里两行一样的昵称和说明，
  `/wb sign` 的「需要处理」也跟着重复。现在按 `id` 去重之后再按「区域 + uid」合并，
  留 token 最新、来源更可信的那条（`book` > `vault` > `desktop`），id 跟着它走，
  切号与写回不会落回旧文件。

## [0.1.1] — 2026-11-11

### 新增

- **包名进 keywords**：npm / 市场搜索结果里按 `pi-workbuddy-hub` 名称可直接命中。

## [0.1.0] — 2026-11-10

### 命令入口合并为 /wb

- **provider 不再注册任何斜杠命令**：内置 provider 原本会注册
  `/workbuddy.status|sign|refresh|logout`，和多账号的 `/wb` 并列，容易分不清哪个
  管全部账号、哪个只管当前槽位。
  - `status` / `sign` 直接删除，由 `/wb status`、`/wb sign` 取代（多账号版）
  - `refresh` / `logout` 改成 `register.ts` 的导出函数，由 `/wb refresh`、
    `/wb logout` 调用（逻辑要用 provider 私有状态，不重复实现）
  - 现在 provider 只负责：注册 provider、拉模型目录、流式转发
  - **唯一命令入口是 `/wb`**

如果之前用过 `/workbuddy.status` 等命令，改用：

| 旧 | 新 |
|---|---|
| `/workbuddy.status` | `/wb status` |
| `/workbuddy.sign` | `/wb sign` |
| `/workbuddy.refresh` | `/wb refresh` |
| `/workbuddy.logout` | `/wb logout` |


### 内置 provider，单包安装

- **内置 provider，单包安装**：集成 `pi-provider-workbuddy` 0.2.0 全部代码到 `src/provider/`
  （MIT © 2026 lorlike，逐字保留，见 `src/provider/NOTICE.md`）。现在只装本包即可获得
  `workbuddy` / `workbuddy-global` 两套模型，不再需要单独安装 provider 包。
- 新增 peerDependency `@earendil-works/pi-ai`（provider 需要 `compat.registerApiProvider`）。

### 多账号中枢

- **多账号池**：聚合 vault（扫码登录）、账号簿（桌面端/手贴 token）、桌面端只读镜像三个来源，按 `sha256(uin||uid)` 去重
- **批量签到**：幂等、按北京时间划天、业务码分类（1001 已签 = 成功而非失败）
- **切换账号**：`/wb use`，写 vault + 刷新副本 + auth.json 并失效 provider 缓存
- **自动故障转移**：限流/额度用尽/会话失效自动换号；模型负载、5xx、网络错误**不换号**（换号解决不了，只会白烧所有号的冷却）
- **账号名脱敏**：非 TTY（管道/日志/CI）默认自动 mask，邮箱形式昵称降级为 hash
- **桌面端 at-rest 解密**：支持 macOS 的 `$wbEncrypted` 字段（AES-256-GCM + 自定义 AAD）
- **发布前隐私自检**：`bin/tidy.mjs` 只存本地（清单含作者标识原文，不进仓库不发包），发布前手动跑一遍

### 说明

- 同一区域只能挂一个账号（pi 的 provider 凭据是单槽位）；跨区域可并存
- 国际版（workbuddy.ai / codebuddy.ai）出厂没有签到活动，会如实报「无活动」
