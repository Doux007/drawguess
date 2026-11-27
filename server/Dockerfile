# 你画我猜 · 服务端镜像（同时托管前端静态页）
FROM node:20-alpine

WORKDIR /app

# 先装依赖，利用层缓存
COPY server/package*.json ./server/
RUN cd server && npm install --omit=dev --no-audit --no-fund

# 拷贝业务代码与前端
COPY server ./server
COPY client ./client

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:'+(process.env.PORT||3000)+'/health',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

CMD ["node", "server/index.js"]
