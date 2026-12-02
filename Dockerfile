# 「她的窝」经容器引擎 socket（生产挂 podman.sock，Docker API 兼容）驱动
# 宿主引擎起沙箱容器，镜像只差一个 docker CLI——沙箱命令执行链的关键件
# （审查实测：容器内嵌套 nsjail 的 mount 被内核结构性拒绝，镜像不再携带
# nsjail；宿主直跑的开发者 apt install nsjail 即可）。
FROM docker:cli AS docker-cli

FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run typecheck && npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production ATRI_PORT=3000
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/package.json ./package.json
COPY shared/prompts ./shared/prompts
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
