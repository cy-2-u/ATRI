# ATRI · Little Life

一个从零开始、可以长期运行的个人 AI 伙伴服务。它不是“聊天记录 + 人设提示词”：人格状态、情绪强度、关系熟悉度、需求、记忆衰减、计划、作品和模型用量都分开落在 SQLite 里；重启服务不会把生活清零。本版不导入旧 ATRI 数据库，也不保留旧人格、旧心事或历史投递的迁移兼容。

## 现在有什么

- **连续状态**：情绪按各自半衰期回落；亲近、好奇、自主和休息需求随时间变化；对话会影响关系熟悉度。
- **会记也会忘**：模型主动选择值得保留的事实；记忆按重要性和反复回想次数衰减；过淡的记忆退出召回，用户也能永久删除一条记忆。
- **真实工具边界**：记忆、情绪、画笔、提醒、微信、短信、沙箱、网页、贴吧和模拟世界都是独立器官。微信与短信没有主备关系；她可以只用一个、同时用两个、写不同内容，失败不会自动改道。画笔可接 GPT-compatible 或 NovelAI；未配置时会画一张本地 SVG 抽象画。
- **安全的手和眼睛**：应用镜像内置 bubblewrap，用户可在页面随时启动/停止命令；默认无网络、清空环境，只开放工作区和独立家目录，不需要额外沙箱镜像、Docker socket 或宿主路径。它使用与宿主同内核的 Linux namespace，不是独立虚拟机；内核不支持或未放行嵌套 mount 时明确失败，绝不回退宿主 shell（Linux 容器需先加载 `deploy/apparmor/little-life-bwrap`，见下文“云端容器”）。为避免继承外层容器进程环境及受限 procfs，命令使用独立 PID namespace 和空白 `/proc`，不支持 `ps` 等 procfs 进程查看。文件操作有目录、符号链接、容量和输出边界。网页读取走 IPv4 优先、公开地址校验、重定向和大小限制；贴吧默认关闭，公开浏览与账号能力分开，登录态加密保存，回帖/点赞/签到需要明确动作，不识别或绕过验证码。
- **低 token 与向量记忆**：默认零外部请求使用本地哈希 n-gram 向量召回；配置可选 Embedding 接口后，后台单飞滴灌补齐远端语义向量并与本地空间分开计算。结合重要性与显著度召回最相关的记忆；近期对话精简去重，稳定人格前缀与短动态状态分开；单轮输出默认 1024 tokens（含思考与工具参数，避免截断），工具轮数有上限并带防死循环收尾；后台默认每 90 分钟才允许一次自主思考，默认推理强度 low 兼顾真实反应与省 Token。醒来、入睡和每日日记时间可在页面设置，默认 08:00–00:00；停机不补写历史日记。模拟世界按天稳定生成，每轮最多观察一次并压缩进上下文，不额外调用模型。
- **可看见、可验证**：保留纸张视觉、导航、抽屉和作品墙样式，对话、内心、人设、表情、沙箱文件、模型渠道和贴吧开关均连接真实接口。没有实际能力的控件不会保留成空按钮；墙页（`/wall`）支持双方发布文字/图片便签、点赞与评论，独立作品页展示真实画作，互动均来自数据库，不伪造留言或点赞。
- **云端边界**：独立 Node 24 服务，带登录、短期内存会话、基础限速、同源写操作校验、安全响应头、Docker 最小权限配置。默认只监听 `127.0.0.1`；Compose 也只映射到本机。只有明确接受明文 HTTP 风险时，才直接把管理端口开放到公网。

## 本地运行

需要 Node.js 24 或更高版本。PowerShell 7 示例：

```powershell
Copy-Item .env.example .env
```

编辑 `.env`，至少设置一个长而唯一的 `ADMIN_PASSWORD`。建议另外设置长期不变的 `SETTINGS_KEY`，用于加密页面中保存的模型、画笔、搜索和短信密钥；未设置时会从 `ADMIN_PASSWORD` 兼容派生，修改其中任意有效密钥来源都会使已保存密文无法解密。然后：

```powershell
npm install
npm run dev
```

打开 <http://127.0.0.1:3000>，登录后进入 **系统 → 模型渠道**，先填接口地址和 API 密钥（无需先保存）即可点“拉取列表”挑选模型名称（同地址下密钥框留空会沿用已保存密钥），再点“测试连接”真实验证工具调用与 system 提示词。系统页共分 **模型渠道、文件与沙箱、感官与世界、备份、模型实况、运行状态** 六个分区。模型服务需要支持 OpenAI-compatible Chat Completions 和工具调用；列表成功不等于聊天可用，连接测试会真实请求一次工具调用。未配置模型时不会假装已连接。

### 页面配置与部署环境

- 模型（含可选备用模型与推理强度）、人格提示词、时区、自主思考、醒来/入睡/日记时间、GPT/NAI 画笔、网页搜索、表情、向量服务、timelynotify、WebDAV 和贴吧均可在页面保存。名字与称呼取首次 `PERSONA_NAME` / `RELATIONSHIP_NAME`（页面只读展示）。环境变量提供首次默认值，**页面保存后以 SQLite 中的运行时值为准**，重启仍然保留，下一轮请求真实生效。备用模型需地址、名称、密钥填全才参与接管，只填一部分时视为未启用备用，不影响主模型调用。
- `HOST`、`PORT`、`DATA_DIR`、`ADMIN_PASSWORD`、`SETTINGS_KEY`、`COOKIE_SECURE` 属于部署边界，需要修改部署环境并重启；沙箱不需要额外镜像、宿主工作目录或容器控制面，工作区、联网、容量和超时的运行时开关可在页面修改，但不能绕过隔离。
- 密钥使用 AES-256-GCM 加密，接口和页面绝不回显明文。已保存的密钥输入框内显示占位小黑点（仅为占位提示，真实输入值仍为空），留空保存表示沿用原密钥，点旁边的“清除密钥”才会删除。地址改变后的模型测试不会自动携带旧地址的密钥。
- 没有 `SETTINGS_KEY` 或 `ADMIN_PASSWORD` 时禁止保存新密钥，不会退回 SQLite 明文。忘记或更换保护密钥后，需要重新填写相关服务密钥。

检查与构建：

```powershell
npm run check
```

生成的数据库和作品保存在 `DATA_DIR`（默认 `./data/`），不要把 `.env`、数据库或作品上传到公开仓库。

## 云端容器

先准备 `.env`，配置强密码和稳定的 `SETTINGS_KEY`；模型与可选工具可稍后在页面填写。`compose.yaml` 默认将服务端口绑定到 `127.0.0.1:3000`，推荐由同机 HTTPS 反向代理转发，并保留 `Host`。这种方式可使用默认的 `COOKIE_SECURE=true`。

如果明确选择不使用域名，也可以在防火墙仅允许指定来源 IP 的前提下，把宿主端口发布为 `0.0.0.0:3000:3000`，并设置 `HOST=0.0.0.0`、`COOKIE_SECURE=false`，通过 `http://服务器IP:3000/` 登录。**普通 HTTP 不提供传输加密，密码、会话和聊天内容可能被链路中的第三方读取或篡改；它不等于 HTTPS，也不应暴露给不受信的公共网络。** 若直连地址变化，登录限速只信任来自回环代理的 `X-Forwarded-For`，公网客户端不能伪造该头绕过限速。

```powershell
docker compose up -d --build
```

**Linux 沙箱前置条件（AppArmor）**：Docker 默认的 `docker-default` AppArmor 策略会拦截 bubblewrap 的嵌套挂载（报错 `Failed to make / slave: Permission denied`）。未额外配置时容器照常启动，页面文件管理可用，但隔离命令沙箱不可用（系统页会如实提示未就绪）。需要启用命令沙箱的宿主，先执行：

```bash
sudo cp deploy/apparmor/little-life-bwrap /etc/apparmor.d/little-life-bwrap
sudo apparmor_parser -r /etc/apparmor.d/little-life-bwrap
```

然后在 `.env` 中加一行 `APPARMOR_PROFILE=little-life-bwrap` 再启动（或重启）`docker compose up -d --build`。`compose.yaml` 的 `security_opt` 通过 `${APPARMOR_PROFILE:-docker-default}` 读取该值，避免在未加载 profile 的宿主机上因找不到 profile 导致容器无法启动。非 Linux 或未支持 AppArmor 的系统不支持命令沙箱，不会降级到宿主 shell。

数据在命名卷 `life-data`。登录后可在 **系统 → 备份 → 本地快照下载** 点击“下载本地快照”，下载 `VACUUM INTO` 生成的 SQLite 在线一致性快照；它含加密配置和关系记录，不含明文密钥，也不含作品/工作区文件，后两者需另行备份。同一分区也可配置 WebDAV 每日自动备份。页面不提供覆盖现有数据库的恢复按钮。若直接复制数据库文件，先停服务并一并处理 WAL 文件。此仓库不会自动部署或启动该容器。

## 环境变量

| 变量 | 用途 | 默认 |
| --- | --- | --- |
| `HOST`, `PORT` | 监听地址与端口 | `127.0.0.1`, `3000` |
| `DATA_DIR` | SQLite 与画作目录 | `./data` |
| `ADMIN_PASSWORD` | 登录密码；未设置时禁止登录；也是页面密钥的兼容保护来源 | 无 |
| `SETTINGS_KEY` | 推荐的独立页面密钥保护来源；须长期稳定保存 | 无 |
| `COOKIE_SECURE` | HTTPS 下启用 Secure Cookie；Compose 默认 `true` | 本地 `false`，Compose `true` |
| `TIME_ZONE` | 自主作息的首次默认时区 | `Asia/Shanghai` |
| `PERSONA_NAME`, `RELATIONSHIP_NAME` | 首次默认名字与称呼 | `小栖`, `你` |
| `MODEL_BASE_URL`, `MODEL_NAME`, `MODEL_API_KEY` | OpenAI-compatible 模型首次默认值 | 默认官方 API 地址；模型/key 无默认值 |
| `MODEL_TIMEOUT_MS` | 单次模型请求超时（毫秒） | `60000` |
| `MAX_COMPLETION_TOKENS` | 单次最大输出 tokens（思考 + 工具参数 + 正文共享） | `1024` |
| `MAX_TOOL_ROUNDS` | 一轮工具调用上限 | `2` |
| `AUTONOMOUS_INTERVAL_MINUTES` | 自主思考最短间隔（分钟） | `90` |
| `IMAGE_ENGINE`, `IMAGE_BASE_URL`, `IMAGE_MODEL`, `IMAGE_API_KEY` | GPT-compatible 画笔 | `gpt`；未配置时本地 SVG |
| `NAI_BASE_URL`, `NAI_MODEL`, `NAI_API_KEY`, `NAI_STEPS` | NovelAI-compatible 画笔 | 未配置 |
| `WEB_SEARCH_API_KEY` | Tavily-compatible 公开网页搜索 | 未配置；网页打开仍可独立使用 |
| `TIEBA_ENABLED` | 贴吧公开浏览与账号器官总开关；回帖许可与每日上限在 **系统 → 感官与世界** 单独设置 | `false` |
| `APPARMOR_PROFILE` | Compose 容器使用的 AppArmor profile；设为 `little-life-bwrap` 前须先在宿主加载该 profile | `docker-default`（沙箱不可用） |
| `SANDBOX_ENABLED` | 文件工作区首次默认开关；命令仍须使用 Linux 镜像内置 bubblewrap 及上述 AppArmor 放行 | `true` |
| `SANDBOX_NETWORK`, `SANDBOX_SIZE_LIMIT_MB`, `SANDBOX_TIMEOUT_SECONDS` | 隔离命令网络、工作区容量上限和单条命令时限的首次默认值 | `false`, `512`, `600`；容量检测不冒充命令期间硬磁盘配额 |
| `SMS_ENDPOINT`, `SMS_TOKEN` | 可选短信出站 POST webhook | 未配置时绝不发送 |
| `SMS_INBOUND_TOKEN`, `SMS_INBOUND_SENDER` | 可选短信入站 webhook 凭证与发送方校验 | 未配置时拒绝入站 |

短信适配器只向配置的 HTTPS/HTTP webhook 发送 `POST` JSON：`{"text":"消息正文","channel":"sms","intentId":"..."}`，token 放在 `Authorization: Bearer ...` 请求头，不拼进 URL。另可接收 `POST /api/sms/inbound`（`Authorization: Bearer SMS_INBOUND_TOKEN`，JSON 至少含 `text`、稳定 `eventId` 和毫秒时间戳 `receivedAt`，`sender` 用于可选来源校验）；`eventId` 必须唯一且稳定，`receivedAt` 与服务端偏差不能超过 24 小时。入站去重后进入短信对话并自然回短信。模型失败且尚未产生副作用时，可用同一 `eventId` 安全重试（后台也会按 `inbound_work` 保留待办并指数退避自动恢复，微信断流恢复同样依赖它）；已产生副作用但结果未确认时返回 `409`，保留处理记录并等待人工核对，绝不自动重放副作用。完成和过期收据会周期清理。

网络断流记为 `unknown`，HTTP 非 2xx 记为 `failed`；两者都不会自动改发微信或自动重发。只有后续新的模型决定才能产生另一个渠道的动作。顶部“待处理事项”可人工核对入站、提醒和未知投递；明确“重新处理”可能再次产生现实动作，必须确认后才执行。提醒支持严格本地时间 `YYYY-MM-DD` / `YYYY-MM-DDTHH:mm`（按页面时区解释，不按服务器时区回退）或带 `Z`/`±HH:mm` 偏移的 ISO 时间，可选每日、每周、每月周期；周期完成一次才生成下一次，停机不补跑。贴吧凭证只在管理登录态下加密保存，前端不回显，验证码必须人工处理。

## 命令行备份、恢复与离线模拟

- 备份：`npm run backup`（或 `node scripts/backup.mjs --data-dir ./data --out ./backups`）。使用 `VACUUM INTO` 在线生成一致性快照并做 `integrity_check`，不阻塞运行中的服务。
- 恢复：`node scripts/restore.mjs ./backups/life-xxx.sqlite --data-dir ./data --yes`（先停止服务；脚本会校验源文件完整性、把当前库自动备份到 `backups/pre-restore-*.sqlite`、再原子替换并清理旧 WAL）。检测到本地 3000 端口服务仍在运行时脚本会拒绝执行，除非显式 `--force`。
- 离线人生模拟：`npm run simulate -- --days 7`。用假时钟与本地剧本模型在独立临时目录跑多天对话、记忆、情绪和日记，零外部网络请求，跑完自动清理。
- 容器内同样可用：`docker compose exec little-life node scripts/backup.mjs --data-dir /data`。

## 结构

- `src/domain.ts`：人格、多层情绪半衰期、真实回合想念/赌气、亲密度双向漂移与记忆显著度
- `src/store.ts`：Node 原生 SQLite 持久化与记忆向量表
- `src/memory-vectors.ts`：本地零成本哈希向量 + 可选远端 Embedding 后台滴灌混合检索
- `src/prompt.ts`、`src/llm.ts`：低 token 上下文、SSE 流式与能力自学习模型网关
- `src/life.ts`：对话/后台双泳道生命循环、防死循环收尾与视觉回执
- `src/tools.ts`：记忆、情绪、画笔、提醒、隔离沙箱、网页/贴吧/世界观察和现实通道工具
- `src/body/`：微信身体、短信通道、投递账本
- `src/environment/`：GPT/NAI 画笔、SandboxHand、WebSense、TiebaSense、完整贴吧器官和 WorldSim
- `src/server.ts`：本地 HTTP API、登录、受控静态资源、沙箱文件维护与状态接口
- `public/`：纸张视觉与资源的原生 ES module 前端；`js/` 按对话、内心、人设和系统分模块
- `test/`：假模型与临时 SQLite 的可重复测试

这是一套能持续运行的 AI 人格模拟，不是现实中的人；它可以表达情绪与形成记忆，但不能把模型生成的想法当作客观事实。