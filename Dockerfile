# 「她的窝」经容器引擎 socket（Docker /var/run/docker.sock 或 Podman docker-compatible socket）驱动
# 宿主引擎起沙箱容器，镜像只差一个 docker CLI——沙箱命令执行链的关键件。
FROM docker:cli AS docker-cli

# 锁精确 patch（node:24-alpine 浮动 tag 曾有 autoSelectFamily 竞速事故）
FROM node:24.22.0-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
RUN npx tsc --noEmit && npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:24.22.0-alpine
WORKDIR /app
# 容器内必须监听 0.0.0.0，端口映射/反代才进得来；数据与 nest-home 统一放 /data 便于单卷持久化
ENV NODE_ENV=production ATRI_PORT=3000 ATRI_BIND=0.0.0.0 ATRI_DATA_DIR=/data
RUN apk add --no-cache tzdata curl python3 py3-pip \
  && mkdir -p /data/sandbox /data/nest-home \
  && chown -R node:node /data
# 主容器自身的 pip 默认落点（窝的环境由 sandbox.ts dockerSpec/exec 单独注入 HOME 与 PIP_USER）
ENV PATH=/home/node/.local/bin:$PATH PIP_USER=1 PIP_BREAK_SYSTEM_PACKAGES=1
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./package.json
COPY shared/prompts ./shared/prompts
COPY shared/world ./shared/world
COPY assets ./assets
COPY public ./public
COPY LICENSE THIRD_PARTY_NOTICES.md ./
COPY licenses ./licenses
USER node
VOLUME ["/data"]
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.ATRI_PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]
