FROM oven/bun:1-slim AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1-slim
WORKDIR /app
# Every browser feature (src/browser.ts) drives CloakBrowser, headed on the Xvfb display below: x.com refuses headless
# browsers with 403. Only its system libraries are installed here: the binary itself may not be redistributed, so it is
# downloaded on the first launch with the CLOAKBROWSER_LICENSE_KEY of whoever runs the container.
ENV NODE_ENV=production PORT=3000 CLOAKBROWSER_CACHE_DIR=/home/bun/.cloakbrowser TIKTOK_CHROMIUM_PATH=/usr/bin/chromium
# Posting to TikTok uses the plain Debian Chromium (src/platforms/tiktok-post.ts), never CloakBrowser
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates xvfb xauth chromium \
    fonts-liberation fonts-noto-color-emoji fonts-freefont-ttf fonts-unifont fonts-ipafont-gothic fonts-wqy-zenhei \
    fonts-tlwg-loma-otf \
    libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 libcairo2 libcups2 libdbus-1-3 libdrm2 libfontconfig1 \
    libgbm1 libglib2.0-0 libgtk-3-0 libnspr4 libnss3 libpango-1.0-0 libx11-6 libx11-xcb1 libxcb1 libxcomposite1 \
    libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 libxshmfence1 libxss1 libxtst6 \
    && rm -rf /var/lib/apt/lists/*
# Keeps the downloaded binary (~200 MB) when mounted as a volume
RUN install -d -o bun -g bun /home/bun/.cloakbrowser
VOLUME /home/bun/.cloakbrowser
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
USER bun
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD ["bun", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/healthz`).then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
# A virtual screen so the browser runs headed (xvfb-run hangs as PID 1, so Xvfb is started by hand)
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
CMD ["/usr/local/bin/entrypoint.sh"]
