# Charm voice gateway — 小智协议 WebSocket 服务
#
# 所有密钥都在运行时通过环境变量注入，镜像里不含任何凭证。
# 本地没有 Docker 时可以直接 `npm start`，两者的行为一致。

FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# 只装运行时依赖，并让 npm ci 严格按锁文件安装
RUN npm ci --omit=dev

FROM node:22-bookworm-slim
WORKDIR /app

ENV NODE_ENV=production \
    PORT=8790

# 以非 root 运行；镜像里不写业务数据，所以不需要额外卷
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src

RUN useradd --create-home --uid 10001 charm \
 && chown -R charm:charm /app
USER charm

EXPOSE 8790

# 网关启动时会先做配置自检，缺关键变量会直接退出而不是半死
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8790)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# exec 形式：SIGTERM 能直达 node，容器能干净关闭
CMD ["node", "src/server.mjs"]
