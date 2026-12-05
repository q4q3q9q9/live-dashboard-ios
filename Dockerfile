# Stage 1: Build frontend
# 前端产物是纯静态文件、与 CPU 架构无关：固定在构建机原生架构上只构建一次，
# 多架构构建（amd64 + arm64）时不必在 QEMU 模拟下再跑一遍 Next.js 构建
FROM --platform=$BUILDPLATFORM oven/bun:1-alpine AS frontend-build
WORKDIR /build
COPY packages/frontend/package.json packages/frontend/bun.lock* ./
RUN bun install --frozen-lockfile
COPY packages/frontend/ ./
RUN bun run build

# Stage 2: Run backend + serve static files
FROM oven/bun:1-alpine
WORKDIR /app

# Non-root user with writable home
RUN addgroup -S dashboard && adduser -S dashboard -G dashboard -h /home/dashboard

# Copy backend
COPY packages/backend/package.json packages/backend/bun.lock* ./
RUN bun install --frozen-lockfile
COPY packages/backend/ ./

# Copy frontend build output into backend's public dir
COPY --from=frontend-build /build/out ./public

# Data directory for SQLite (owned by non-root user)
RUN mkdir -p /data && chown dashboard:dashboard /data

ENV STATIC_DIR=/app/public
ENV DB_PATH=/data/live-dashboard.db
ENV PORT=3000
ENV NODE_ENV=production
ENV HOME=/home/dashboard

USER dashboard
EXPOSE 3000
CMD ["bun", "run", "src/index.ts"]
