# ATRI · Little Life

一个从零开始、可以长期运行的个人 AI 伙伴服务。它不是“聊天记录 + 人设提示词”：人格状态、情绪强度、关系熟悉度、需求、记忆衰减、计划、作品和模型用量都分开落在 SQLite 里；重启服务不会把生活清零。本版不导入旧 ATRI 数据库，也不保留旧人格、旧心事或历史投递的迁移兼容。

## 现在有什么

- **连续状态**：情绪按各自半衰期回落；亲近、好奇、自主和休息需求随时间变化；对话会影响关系熟悉度。
- **会记也会忘**：模型主动选择值得保留的事实；记忆按重要性和反复回想次数衰减；过淡的记忆退出召回，用户也能永久删除一条记忆。
- **真实工具边界**：记忆、情绪、画笔、提醒、微信、短信、沙箱、网页、贴吧和模拟世界都是独立器官。微信与短信没有主备关系；她可以只用一个、同时用两个、写不同内容，失败不会自动改道。画笔可接 GPT-compatible 或 NovelAI；未配置时会画一张本地 SVG 抽象画。
- **安全的手和眼睛**：命令只允许进入配置好的 Docker 隔离沙箱，没有镜像就拒绝碰宿主 shell；文件操作有目录、符号链接、容量和输出边界。网页读取走 IPv4 优先、公开地址校验、重定向和大小限制；贴吧默认关闭，公开浏览与账号能力分开，登录态加密保存，回帖/点赞/签到需要明确动作，不识别或绕过验证码。
- **低 token**：不用 embedding；按关键词和记忆显著度召回最多 4 条；近期对话最多 8 条；稳定人格前缀与短动态状态分开；单轮输出默认 700 tokens，工具最多 3 轮；后台默认每小时才允许一次自主思考，并在 08:00 前不运行。模拟世界按天稳定生成，每轮最多观察一次并压缩进上下文，不额外调用模型。
- **可看见、可验证**：保留纸张视觉、导航、抽屉和作品墙样式，聊天、内心、人设、真实投递、沙箱文件与贴吧管理均连接新版真实接口。没有实际能力的控件不会保留成空按钮；作品墙展示真实画作，不伪造留言或点赞。
- **云端边界**：独立 Node 24 服务，带登录、短期内存会话、基础限速、同源写操作校验、安全响应头、Docker 最小权限配置。默认只监听 `127.0.0.1`；Compose 也只映射到本机。只有明确接受明文 HTTP 风险时，才直接把管理端口开放到公网。

## 本地运行

需要 Node.js 24 或更高版本。PowerShell 7 示例：

```powershell
Copy-Item .env.example .env
```

编辑 `.env`，至少设置一个长而唯一的 `ADMIN_PASSWORD`，并填写 `MODEL_API_KEY` 与 `MODEL_NAME`。模型服务需要支持 OpenAI-compatible Chat Completions 和工具调用。然后：

```powershell
npm install
npm run dev
```

打开 <http://127.0.0.1:3000>。若未配置模型，登录和状态面板仍可打开，但聊天会明确报出模型未配置；不会假装模型已连接。

检查与构建：

```powershell
npm run check
```

生成的数据库和作品保存在 `DATA_DIR`（默认 `./data/`），不要把 `.env`、数据库或作品上传到公开仓库。

## 云端容器

先准备 `.env`，配置强密码、模型和可选工具服务。`compose.yaml` 默认将服务端口绑定到 `127.0.0.1:3000`，推荐由同机 HTTPS 反向代理转发，并保留 `Host`。这种方式可使用 `COOKIE_SECURE=true`。

如果明确选择不使用域名，也可以在防火墙仅允许指定来源 IP 的前提下，把宿主端口发布为 `0.0.0.0:3000:3000`，并设置 `HOST=0.0.0.0`、`COOKIE_SECURE=false`，通过 `http://服务器IP:3000/` 登录。**普通 HTTP 不提供传输加密，密码、会话和聊天内容可能被链路中的第三方读取或篡改；它不等于 HTTPS，也不应暴露给不受信的公共网络。** 若直连地址变化，登录限速只信任来自回环代理的 `X-Forwarded-For`，公网客户端不能伪造该头绕过限速。

```powershell
docker compose up -d --build
```

数据在命名卷 `life-data`。备份 SQLite 时优先使用 SQLite 在线备份 API/工具；若直接复制数据库文件，先停服务并一并处理 WAL 文件。此仓库不会自动部署或启动该容器。

## 环境变量

| 变量 | 用途 | 默认 |
| --- | --- | --- |
| `HOST`, `PORT` | 监听地址与端口 | `127.0.0.1`, `3000` |
| `DATA_DIR` | SQLite 与画作目录 | `./data` |
| `ADMIN_PASSWORD` | 登录密码；未设置时禁止登录 | 无 |
| `COOKIE_SECURE` | HTTPS 下启用 Secure Cookie | `false` |
| `TIME_ZONE` | 自主作息使用的时区 | `Asia/Shanghai` |
| `PERSONA_NAME`, `RELATIONSHIP_NAME` | 称呼 | `小栖`, `你` |
| `MODEL_BASE_URL`, `MODEL_NAME`, `MODEL_API_KEY` | OpenAI-compatible 模型 | 默认官方 API 地址；模型/key 无默认值 |
| `MODEL_TIMEOUT_MS` | 单次模型请求超时（毫秒） | `45000` |
| `MAX_COMPLETION_TOKENS` | 单次最大输出 tokens | `700` |
| `MAX_TOOL_ROUNDS` | 一轮工具调用上限 | `3` |
| `AUTONOMOUS_INTERVAL_MINUTES` | 自主思考最短间隔 | `60` |
| `IMAGE_ENGINE`, `IMAGE_BASE_URL`, `IMAGE_MODEL`, `IMAGE_API_KEY` | GPT-compatible 画笔 | `gpt`；未配置时本地 SVG |
| `NAI_BASE_URL`, `NAI_MODEL`, `NAI_API_KEY`, `NAI_STEPS` | NovelAI-compatible 画笔 | 未配置 |
| `WEB_SEARCH_API_KEY` | Tavily-compatible 公开网页搜索 | 未配置；网页打开仍可独立使用 |
| `TIEBA_ENABLED` | 贴吧公开浏览与账号器官总开关；回帖等还需在维护页单独打开 | `false` |
| `SANDBOX_ENABLED`, `SANDBOX_IMAGE`, `SANDBOX_WORKS` | Docker 隔离沙箱与宿主工作目录 | 关闭；无镜像不执行命令 |
| `SANDBOX_NETWORK`, `SANDBOX_SIZE_LIMIT_MB`, `SANDBOX_TIMEOUT_SECONDS`, `SANDBOX_MEMORY_MB` | 沙箱网络、容量、时限、内存边界 | `false`, `512`, `600`, `512` |
| `SMS_ENDPOINT`, `SMS_TOKEN` | 可选短信出站 POST webhook | 未配置时绝不发送 |
| `SMS_INBOUND_TOKEN`, `SMS_INBOUND_SENDER` | 可选短信入站 webhook 凭证与发送方校验 | 未配置时拒绝入站 |

短信适配器只向配置的 HTTPS/HTTP webhook 发送 `POST` JSON：`{"text":"消息正文","channel":"sms","intentId":"..."}`，token 放在 `Authorization: Bearer ...` 请求头，不拼进 URL。另可接收 `POST /api/sms/inbound`（`Authorization: Bearer SMS_INBOUND_TOKEN`，JSON 至少含 `text`、推荐含稳定 `eventId`）；入站去重后进入短信对话并自然回短信。网络断流记为 `unknown`，HTTP 非 2xx 记为 `failed`；两者都不会自动改发微信。贴吧凭证只在管理登录态下加密保存，前端不回显，验证码必须人工处理。

## 结构

- `src/domain.ts`：人格、情绪、需求与记忆显著度规则
- `src/store.ts`：Node 原生 SQLite 持久化
- `src/prompt.ts`、`src/llm.ts`：低 token 上下文与模型适配
- `src/life.ts`：串行生命循环、对话与自主思考
- `src/tools.ts`：记忆、情绪、画笔、提醒、隔离沙箱、网页/贴吧/世界观察和现实通道工具
- `src/body/`：微信身体、短信通道、投递账本
- `src/environment/`：GPT/NAI 画笔、SandboxHand、WebSense、TiebaSense、完整贴吧器官和 WorldSim
- `src/server.ts`：本地 HTTP API、登录、受控静态资源、沙箱文件维护与状态接口
- `public/`：纸张视觉与资源的原生 ES module 前端；`js/` 按对话、内心、人设和系统分模块
- `test/`：假模型与临时 SQLite 的可重复测试

这是一套能持续运行的 AI 人格模拟，不是现实中的人；它可以表达情绪与形成记忆，但不能把模型生成的想法当作客观事实。