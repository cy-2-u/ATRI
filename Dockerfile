# 「她的窝」经容器引擎 socket（生产挂 podman.sock，Docker API 兼容）驱动
# 宿主引擎起沙箱容器，镜像只差一个 docker CLI——沙箱命令执行链的关键件
# （审查实测：容器内嵌套 nsjail 的 mount 被内核结构性拒绝，镜像不再携带
# nsjail；宿主直跑的开发者 apt/apk install nsjail 即可）。
FROM docker:cli AS docker-cli

# alpine 底座：私属部署不背通用镜像的兼容包袱——依赖面纯 JS
# （fastify/qrcode/内置 node:sqlite，零原生编译），musl 下零风险，
# 底座 229MB → 55MB。沙箱命令环境随之从 debian 工具链变 busybox。
# node 锁精确 patch：24-alpine 是 floating tag，2026-12-02 一次 pull 悄悄
# 升进 24.23.0，其 autoSelectFamily 竞速在无 v6 路由环境死锁，CDN 上传全断
# （src/net.ts 有垫片兜底，但底座版本也该是显式决定，不是 pull 时掷骰子）。
FROM node:24.22.0-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run typecheck && npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:24.22.0-alpine
WORKDIR /app
ENV NODE_ENV=production ATRI_PORT=3000
# alpine 不带 zoneinfo：node 的 Intl 走内嵌 ICU 不受影响，但沙箱命令里的
# shell 时间工具（date 等）会错 8 小时——窝容器同镜像，tzdata 必须带上。
# curl 给她的小世界（贴吧抓取走 curl 子进程：node fetch 的 TLS 指纹会被
# 百度识别成未登录，dsh-tieba-dive 实锤）。
RUN apk add --no-cache tzdata curl
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/package.json ./package.json
COPY shared/prompts ./shared/prompts
COPY shared/world ./shared/world
COPY assets ./assets
COPY public ./public
COPY LICENSE THIRD_PARTY_NOTICES.md ./
COPY licenses ./licenses
RUN mkdir -p /data /sandbox && chown node:node /data /sandbox
USER node
VOLUME ["/data", "/sandbox"]
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.ATRI_PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]
