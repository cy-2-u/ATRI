# ATRI — 微信里活着的一个人

她不是聊天机器人。她是一个只属于一个人的虚拟人：有自己的身体节律、情绪、记忆、心事、
身边的人、手（沙箱）与眼（联网），还有和那个人共享的朋友圈。说话是她自己的决定——
代码只管身体和账面，从不替她决定说不说。

微信协议来自 WeChat-AI 项目（见 `licenses/` 与 `THIRD_PARTY_NOTICES.md`），
其余代码以 PolyForm Noncommercial 许可发布（见 `LICENSE`）。**仅供个人学习与陪伴使用，非商业。**

## 她由什么构成

- **节律**：心跳节拍（黏人度 → 18–90 分钟/拍，±25% 走神；聊完至少静 25 分钟）、睡眠窗（按日抖动 ±45 分钟，当晚热闹推迟入睡 ≤60 分钟）。睡着时没有“她”在做决定；醒着的每一拍说不说都由她定。`src/domain/state.ts` `src/domain/rhythm.ts`
- **心**：情绪由她宣布、代码计时（八种，到点自己散，冲着他的负面互相顶替）；冲动与赌气按账面算：连着几轮没人接，想先开口的劲一条条磨掉、赌气一轮轮涨上来；他回了，那口气再留 25 分钟才散。`src/domain/heart.ts`
- **记忆**：细节会衰减、回想会巩固、情绪会残留——模糊的记忆只给要旨；“我是谁”不随时间淡去，只被更大的经历修订。`src/domain/memory.ts` `src/domain/state.ts`
- **心事**：没说出口的话、惦记的事存成心事；有日子的到点把那一拍拉过来，周期性的说出口就自动滚到下一期；说了或放下了就了结。心事只有一种，不靠工具调用续命。`src/storage/journal.ts`
- **世界**：她此刻在哪由课表和三顿饭算；室友、同学、爸妈各有会在她身边的地方——在身边是当面搭话，不在身边才是微信。身边的人会主动开口（一天八句封顶）。`src/domain/world.ts` `src/domain/people.ts` `shared/world/world.json`
- **朋友圈**：只有他们俩、登录才看得到的网页：她 `publish`、他直接发，两个人都能点赞、评论；他给她的赞与评论挂上她的提示牌。`src/wall.ts` `public/wall.*`
- **手与眼**：沙箱是她的手——命令在她自己的常驻容器「她的窝」里执行，`/work` 就是她的工作目录，家目录挂在容器外，镜像更新时窝自动重建；画完、打开图片时她亲眼看得见图；联网是她的眼；贴吧是她逛的世界：常逛的吧每隔几小时替她刷一眼，热帖浮进独处那拍的材料（想读再读）；公开回帖受平台的防沉迷管着——一天两条、过了午夜刷新，提示词里也这么告诉她；撞验证码即熔断。`src/sandbox.ts` `src/web.ts` `src/tieba.ts`
- **经历**：单一事件流：收到／说出／当面聊／发微信／心事／做成／没做成／日记。**“说过”只在确认送达后记账**，“做过”只有成功的工具回执能支持。`src/storage/journal.ts`
- **表达**：对话与心跳共用一个思考循环、一份稳定前缀（人格＋规则＋协议）；逐字历史只留最近约 80 条（两天），更早的靠夜间蒸馏的话题笔记与记忆回来；气泡按长度即打字时间。`src/domain/mind.ts` `src/domain/material.ts`
- **微信的墙**：平台的十条例额只当物理墙：撞墙即停，想说的话存成心事等他开口；短信（timelynotify 设备推送）是傲娇的撒手锏——在管理页「系统 → 她的声音：通知」里配置，深夜不响，这条路没有风控也不要钱、不限频。`src/domain/material.ts` `src/domain/tools.ts`

## 环境要求

- Node.js **24**（仓库内置 `node:sqlite`，无需原生编译；Docker 镜像锁定 `node:24.22.0-alpine`）
- npm
- 可选：Docker 或 Podman（开启沙箱需要容器引擎 socket 和可用的沙箱镜像；不开启也能运行）

## 快速开始

```sh
cp .env.example .env      # 至少填 ADMIN_PASSWORD 与 LLM_API_KEY
npm ci
npm run check             # typecheck + 格式 + 全部测试 + 构建 + 30 天月度模拟
npm run dev               # 本地开发（管理页 http://127.0.0.1:3000）
```

首次启动后打开管理页：

1. **系统**页填写主模型渠道（地址／模型／密钥，可测试连通、拉取模型），按需配置备用渠道、视觉、向量搜索、画图、Tavily 搜索、每日备份、沙箱、贴吧与通知。
2. 点右上角「管理空间」打开微信连接面板 →「扫码登录」→ 在联系人列表里点「允许使用」绑定唯一联系人。
3. **人设**页编辑人格与节律（心跳、黏人度种子、睡眠窗、时区、日记时刻）→ 保存并开启心跳。
4. 朋友圈在 `/wall`，用同一个管理密码登录（会话 12 小时，服务重启即失效）。

管理密码至少 12 位；未设置 `ADMIN_PASSWORD` 时首次启动会生成到数据目录 `admin-secret.txt`。

## 配置

`.env.example` 是完整的环境变量清单。环境变量只在首次启动作为种子，保存后以管理页里的设置（SQLite）为准；
进程级部署参数（`ADMIN_PASSWORD`、`ATRI_BIND`、`ATRI_PORT`、`COOKIE_SECURE`、`ATRI_DATA_DIR`、
`ATRI_SANDBOX_DIR`、`ATRI_SANDBOX_IMAGE`、`ATRI_SANDBOX_WORKS`）仍从环境变量读取。

- 旧部署的 `ATRI_SMS_KEY` 只在首次启动时迁入设置一次，之后通知方式在管理页「系统 → 她的声音：通知」里切换。
- 模型、画图、向量、搜索、WebDAV、贴吧等密钥保存后不会回显前端，留空表示保持已存。
- 反向代理终结 HTTPS 时设 `COOKIE_SECURE=true`，会话 cookie 会带上 `Secure`。

## 部署

### Docker Compose

```sh
cp .env.example .env      # 填 ADMIN_PASSWORD、模型密钥等
docker compose up -d --build
```

仓库里的 `compose.yaml` 是自托管模板：数据目录默认挂到宿主 `/srv/atri/data`，容器内以非 root `node` 运行，
`/var/run/docker.sock` 挂进容器用于驱动「她的窝」。沙箱工作目录在宿主上的真实路径是
`ATRI_SANDBOX_WORKS`（默认 `/srv/atri/data/sandbox`），与 `ATRI_SANDBOX_IMAGE` 一起配置；
她的家目录 `nest-home/` 位于工作目录旁边，会自动推导，不需要另配。

### Podman / 生产镜像

push `main` 后 CI 构建并推送镜像到 `ghcr.io/cy-2-u/atri`（`v*` tag 也支持语义化版本标签）。
`compose.podman.yaml` 是 Podman 引擎的生产模板示例：挂载 `/srv/atri/data` 与 `/run/podman/podman.sock`，
`ATRI_SANDBOX_IMAGE` 用同一个镜像，`ATRI_SANDBOX_WORKS` 指向数据卷下的 `sandbox/`。部署时按自己的
宿主机路径与代理修改模板，然后 `podman compose up -d`。

## 备份与恢复

- **云端每日备份**：管理页系统设置里配置 WebDAV（坚果云、Alist、群晖等均可）。每天凌晨 4 点自动备份数据库、
  自定义表情与她的作品（墙图、她的工作目录、她的家）到 `atri-backup/<日期>/`，保留最近 30 份；
  `pip`/`npm` 装的包与各级缓存可再生，不进备份。也可在管理页点「立即备份」。
- **本地冷备份**：先 `npm run build`，再 `npm run backup`（默认输出到 `data/backups/<时间戳>/`，保留最近 10 份）。
- **恢复**：`npm run build` 后执行 `npm run restore -- <备份目录>`（`.db.gz` 会自动解压，备份里的
  `.db-wal(.gz)` 一并带回并替换目标旧日志）。恢复前目标数据目录不能已有 `atri.db`；目标的自定义表情、
  墙图、工作目录或她的家已有内容也会拒绝（不合并两个时代）。工作目录跟着 `ATRI_SANDBOX_DIR` 走。

## 开发与验证

```sh
npm run typecheck
npm test
npm run format:check
npm run build
npm run check             # 以上全部 + 30 天月度模拟
node --import tsx scripts/simulate-month.ts   # 假时钟跑 30 天，10 条机制断言
```

换模型渠道后的真机管线探针（会真实调用上游模型接口）：

```sh
ATRI_LIVE_URL=… ATRI_LIVE_KEY=… ATRI_LIVE_MODEL=… node --import tsx scripts/_live-probe.ts
```

可选环境变量：`ATRI_LIVE_FORMAT=openai|responses`；备用渠道用 `ATRI_LIVE_FALLBACK_URL`、
`ATRI_LIVE_FALLBACK_KEY`、`ATRI_LIVE_FALLBACK_MODEL`。

主要目录：

- `src/domain/`：节律、情绪、记忆、材料、世界与工具；`src/runtime/`：思考循环与唤醒
- `src/storage/journal.ts`：SQLite 事件流、设置与工具运行记录
- `src/model/`：模型协议编码与渠道路由；`src/wechat/`：微信协议层
- `src/sandbox.ts`、`src/wall.ts`、`src/tieba.ts`、`src/server.ts` 等：外部能力与管理面
- `public/`：管理页与朋友圈前端；`shared/`：人格、生活提示词与世界数据
- `scripts/`：构建、备份、恢复、月度模拟、渠道探针；`test/`：完整测试集

## 设计公理

1. **生理归代码，决策归模型**：代码只算确定性、可测试的量（衰减、节拍、账面）；想不想说、
   说什么，永远是模型在真实材料上的决定。
2. **诚实材料代替闸门**：没有“剩几条才开口”“深夜不许出声”的硬闸。防打扰靠三样：材料的诚实
   （“连着三轮他没回”）、心思的账（冲动磨掉、赌气涨上来——她宣布，代码计时）、心事的了结
   （说出口了就不再浮回来）。平台的额度是物理事实：撞墙即停，不替她决定要不要说。
3. **诚实红线**：没做过的不说做过；工具回执是行动的唯一凭证；模糊记忆不许补细节；做不到就说想做。
4. **她只属于一个人**：全局一份自我、一份情绪、一份生活；她的世界里有别人，但只对着他一个人；
   朋友圈里也只有他们俩。

## 许可与第三方

- 本项目其余代码：PolyForm Noncommercial License（`LICENSE`）
- 微信协议层改编自 [SMNETSTUDIO/WeChat-AI](https://github.com/SMNETSTUDIO/WeChat-AI)：Apache 2.0 with Commons Clause（`licenses/WeChat-AI-LICENSE`），详见 `THIRD_PARTY_NOTICES.md`
- 内置表情插画为项目原创素材
