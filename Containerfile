FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src/ src/
COPY config.toml ./
COPY tuning/ tuning/
ENV HOST=0.0.0.0
EXPOSE 8000
CMD ["node", "src/main.ts"]
