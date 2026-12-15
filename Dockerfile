FROM oven/bun:1-slim AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1-slim
WORKDIR /app
# The browser features (src/browser.ts) run headed on the Xvfb display below: x.com refuses headless browsers with 403.
# No browser is in the image. Google Chrome (extension driver, TikTok posting) is downloaded into CHROME_DIR when the
# container starts, CloakBrowser (BROWSER_DRIVER=cloakbrowser) on its first launch: neither may be redistributed.
# Chrome's sandbox needs privileges a container does not have: CHROME_NO_SANDBOX=1.
ENV NODE_ENV=production PORT=3000 CLOAKBROWSER_CACHE_DIR=/home/bun/.cloakbrowser CHROME_DIR=/home/bun/.chrome CHROME_NO_SANDBOX=1
# The system libraries of both browsers
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates xvfb xauth wget xdg-utils \
    fonts-liberation fonts-noto-color-emoji fonts-freefont-ttf fonts-unifont fonts-ipafont-gothic fonts-wqy-zenhei \
    fonts-tlwg-loma-otf \
    libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 libcairo2 libcups2 libcurl4 libdbus-1-3 libdrm2 libexpat1 \
    libfontconfig1 libgbm1 libglib2.0-0 libgtk-3-0 libnspr4 libnss3 libpango-1.0-0 libudev1 libvulkan1 libx11-6 \
    libx11-xcb1 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 libxshmfence1 libxss1 \
    libxtst6 \
    && rm -rf /var/lib/apt/lists/*
# Keep the downloaded browsers when mounted as volumes. The policy folder is where the gateway (user bun) registers
# its Chrome extension
RUN install -d -o bun -g bun /home/bun/.cloakbrowser /home/bun/.chrome /etc/opt/chrome/policies/managed
VOLUME /home/bun/.cloakbrowser
VOLUME /home/bun/.chrome
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
USER bun
EXPOSE 3000
# The first start downloads Google Chrome before the server listens
HEALTHCHECK --interval=30s --timeout=5s --start-period=300s CMD ["bun", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/healthz`).then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
# A virtual screen so the browser runs headed (xvfb-run hangs as PID 1, so Xvfb is started by hand)
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
CMD ["/usr/local/bin/entrypoint.sh"]
