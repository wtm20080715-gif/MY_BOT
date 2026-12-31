FROM node:22-slim
ENV REFRESH=2027-01-01
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-pip ffmpeg git ca-certificates \
  && pip install --break-system-packages -U "yt-dlp[default]" \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY . .
CMD ["node", "index.js"]
