# 亚托莉（v7）

住在微信里的 AI 伙伴：自带情绪半衰期、长期记忆与向量语义召回、心事/约定提醒、夜间日记、世界作息，以及受配额与路径守卫保护的独立 Docker 沙箱。

## 运行要求

- Node.js **>= 24**（使用 `node:sqlite` 与原生 `fetch`）
- 微信侧使用 iLink / OpenClaw 微信 Bot 会话（扫码登录后自动轮询收消息）
- 可选：Docker 或 Podman（兼容 `docker` CLI 引擎 socket）用于启用「沙箱电脑」；不启用沙箱也能正常聊天、写日记与记心事
- 可选：OpenAI 兼容的向量服务（用于语义记忆召回；不配则自动退化为词面召回）、Tavily 搜索、NAI / GPT 画图、timelynotify 设备推送、贴吧 BDUSS（需 `curl`）

## 快速开始

```bash
npm ci
npm run build
npm start            # 运行 dist/index.js（默认 http://127.0.0.1:3000）
```

开发模式（TypeScript 直跑）：

```bash
npm run dev
```

首次启动会在数据目录生成管理员密码文件 `admin-secret.txt`（权限 0600）。浏览器打开管理页登录后，在「系统」页填写主模型渠道（Base URL、API Key、模型名），在右上角连接抽屉里扫码绑定微信。所有模型与密钥只保存在你自己的数据目录里。

## 常用环境变量

| 变量                                    | 说明                                                                        | 默认                       |
| --------------------------------------- | --------------------------------------------------------------------------- | -------------------------- |
| `ATRI_DATA_DIR`                         | 数据库、配置与媒体存放目录                                                  | `./data`（镜像内 `/data`） |
| `ATRI_SANDBOX_DIR`                      | 沙箱挂载工作目录（容器内 `/work`）                                          | `<数据目录>/sandbox`       |
| `ATRI_PORT` / `ATRI_BIND`               | 监听端口 / 地址（Docker 镜像默认 `0.0.0.0`）                                | `3000` / `127.0.0.1`       |
| `ATRI_SANDBOX_IMAGE`                    | 沙箱常驻容器镜像（须自带 `node` 用户，如 `node:24-slim`）；不设则不能跑命令 | 未设置                     |
| `ATRI_SANDBOX_WORKS`                    | 主程序在容器内运行时，工作目录在**宿主机**上的绝对路径                      | 未设置（宿主直跑无需填）   |
| `ADMIN_PASSWORD`                        | 初始管理员密码（至少 12 位；设置后不读 `admin-secret.txt`）                 | 自动生成写入文件           |
| `COOKIE_SECURE`                         | 置 `1`/`true` 时登录 Cookie 加 `Secure`（HTTPS 反代时开）                   | 关                         |
| `ATRI_PRIMARY_URL` / `ATRI_PRIMARY_KEY` | 首次启动预填的主模型 Base URL / API Key（仅当数据库 config 里未保存时生效） | 空                         |
| `TAVILY_API_KEY`                        | 首次启动预填的网页搜索密钥（配置保存后以数据库内值为准）                    | 空                         |
| `ATRI_SMS_KEY`                          | 未保存过 notify 配置时预填 timelynotify 推送密钥并开启该通道                | 空                         |
| `MIGRATE_FROM` / `MIGRATE_SANDBOX_DIR`  | `npm run migrate` 的源数据目录与源沙箱目录环境变量替代参数                  | 未设置                     |

## Docker 部署

```bash
docker build -t atri-v7 .
# 先在宿主机创建数据目录并给容器内 node 用户（uid 1000）授权，否则挂载后写库会 EACCES：
mkdir -p /srv/atri && chown -R 1000:1000 /srv/atri

docker run -d --name atri --restart unless-stopped \
  -p 3000:3000 \
  -v /srv/atri:/data \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -e ATRI_SANDBOX_IMAGE=node:24-slim \
  -e ATRI_SANDBOX_WORKS=/srv/atri/sandbox \
  atri-v7
```

- 只需挂 `/data` 一个卷：数据库、`admin-secret.txt`、媒体、沙箱工作目录 `/data/sandbox` 与沙箱家目录 `/data/nest-home` 全在里面，升级重建容器不丢。
- 公网暴露时务必通过 `ADMIN_PASSWORD` 环境变量设置强管理员密码（至少 12 位；当前版本没有网页改密码入口，改环境变量或数据目录下 `admin-secret.txt` 后重启生效），并在 HTTPS 反代后开启 `COOKIE_SECURE=1`；`docker.sock` 等同于宿主机 root 权限，仅在可信主机上挂载给沙箱使用。

## 沙箱说明

- 沙箱以固定名常驻容器 `atri-sandbox` 运行（`docker exec ... setsid sh -c`），工作目录挂载到 `/work`、家目录挂载到 `/home/node`。
- 主程序直接在宿主机运行时，自动把本机沙箱目录挂进沙箱；主程序在 Docker 内运行时，bind 挂载发生在**宿主引擎**，因此必须同时配置 `ATRI_SANDBOX_IMAGE` 与指向同一宿主目录的 `ATRI_SANDBOX_WORKS`（缺后者时会拒绝跑命令并在沙箱页给出说明，避免挂错空目录）。
- 文件管理器目录类型统一为 `'directory'`；删除非空文件夹需显式 `recursive`（管理页目录后的「删」按钮自动带 `recursive: true` 并弹确认）。
- 窝内执行命令时注入 `HOME=/home/node`、`PIP_USER=1`、`PIP_BREAK_SYSTEM_PACKAGES=1`：镜像里若装有 `pip`，`pip install` 会把包落到 `/home/node/.local`（即宿主 `nest-home`，换镜像重建不丢）；未装 `pip` 的纯 `node:*-slim` 镜像自带 `node` 但没有 `python`/`bash`，工具回执会明确提示换用 `node` 或换带 Python 的镜像。
- 命令超时会按唯一 `ATRI_RUN_ID` 扫描 `/proc` 杀整个进程组，并在超时/取消后兜底 5 秒强制收尾本地管道，防止逃逸子进程卡住后续所有轮次。
- **表情语义目录与内联优先**：32 个内置表情按 7 个场景组（撒娇贴贴/想念要哄/委屈示弱/生气闹别扭/认错捧场/开心得意/吐槽摸鱼）静态排布，模型看到的是中文短代号（如「委屈」「哄我」「得意」）而非 `cat002`。在正文那句话后写 `[表情：代号]` 即可原位发送，无需额外工具往返；`send_sticker` 传代号或口语含义/场景词也能按多信号打分匹配（自定义代号精确优先）。当前主情绪会在动态资料区给出 5 个心情贴合代号，不污染稳定前缀缓存。
- **作品复用与自制表情包**：`draw_image` 的画自动登记进作品名册（存于 `kernel_settings`，随数据库备份/迁移一起走），模型可随时用 `find_works` 按主题搜回旧作再 `send_photo`/`publish`；`keep_work` 可给 `write_file`/`run_command` 做出的成品写说明入册；`save_sticker` 能把工作目录里的梗图直接收进她自己的表情包目录（按图片内容哈希去重，自动生成不冲突的中文代号），之后在正文写 `[表情：代号]` 或调 `send_sticker` 传代号即可召回。聊天上下文按当前话题自动联想相关旧作。

## 数据备份、恢复与迁移

数据完全兼容 v6 的 `kernel_*` 表结构与 `kernel_settings` 键名（只会幂等增量加列）。

- **备份**：`ATRI_DATA_DIR=... npm run backup -- [输出目录]`（只读连接执行 `VACUUM INTO` 导出在线一致性数据库快照——服务运行中也能安全备份，不会撕裂；同时复制 `custom`/`wall`/`media`（聊天图片原件）/`sandbox`/`nest-home` 五个目录）。WebDAV 每日自动备份同样包含 `media` 图片。
- **恢复**：`ATRI_DATA_DIR=<全新空目录> npm run restore -- <备份目录>`。目标已有 `atri.db` 或非空作品目录会整体预检拒绝，绝不覆盖半套数据。
- **从 v6 目录迁移**：`npm run migrate -- <v6数据目录> <新数据目录>`。通过只读连接 `VACUUM INTO` 导出一致性快照（即使源库有未 checkpoint 的 WAL 也不撕裂），再拷贝附属目录。

## 测试与验证

```bash
npm run typecheck      # TypeScript 严格类型检查
npm test               # 单元与集成测试（tsx + node:test）
npm run simulate       # 30 天人生模拟（验证情绪、投递、日记、记忆与排期稳定性）
npm run check          # typecheck + prettier 格式检查 + 单测 + 打包
```

## 常见报错排查

- **`沙箱未就绪：当前运行在容器内，需配置 ATRI_SANDBOX_WORKS…`**：主程序在容器里，`docker.sock` 由宿主引擎解析 bind 路径；给主程序设 `-e ATRI_SANDBOX_WORKS=/srv/atri/sandbox`（与挂载 `/data` 的宿主目录一致），并确认宿主上该目录存在。
- **`沙箱未就绪 / docker 不可用 / cannot connect to the Docker daemon`**：容器没挂 `/var/run/docker.sock`，或 CLI 与引擎 socket 权限不匹配；检查 `-v /var/run/docker.sock:/var/run/docker.sock` 与 socket 属组权限。
- **`你的工作目录满了（… MB / … MB）`**：沙箱容量配额（默认 512 MB）已满；在「系统 → 沙箱」删除不需要的文件或调大「容量上限 MB」（0 为不限）。`node_modules`/`__pycache__` 也计入配额，但备份时会自动跳过。
- **`ret -14` / `微信门暂时关着`**：微信 Bot 单轮主动消息额度耗尽或会话窗口关闭；等她收到你的下一条消息后自动开门，期间想说的话会攒在「心事」里。
- **`管理密码` 忘记**：停服后删除（或改写）`<数据目录>/admin-secret.txt` 为至少 12 位的新密码再启动；若环境变量设了 `ADMIN_PASSWORD`，以环境变量为准。
