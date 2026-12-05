FROM oven/bun:1-slim AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1-slim
WORKDIR /app
ARG TARGETARCH
ENV NODE_ENV=production PORT=3000
# Every browser feature (src/browser.ts) drives the real Google Chrome, headed on the Xvfb display below: x.com refuses
# headless Chrome with 403. Google ships no arm64 Linux build, so arm64 images use Debian's Chromium (found by path).
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl gnupg xvfb xauth fonts-liberation \
    && if [ "$TARGETARCH" = "arm64" ]; then \
        apt-get install -y --no-install-recommends chromium; \
    else \
        install -d -m 0755 /etc/apt/keyrings \
        && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor -o /etc/apt/keyrings/google.gpg \
        && echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/google.gpg] http://dl.google.com/linux/chrome/deb/ stable main" > /etc/apt/sources.list.d/google-chrome.list \
        && apt-get update && apt-get install -y --no-install-recommends google-chrome-stable; \
    fi \
    && apt-get purge -y curl gnupg && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*
# The sandbox needs user namespaces a container lacks
ENV CHROME_NO_SANDBOX=1
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
USER bun
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD ["bun", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/healthz`).then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
# xvfb-run gives the process a DISPLAY, so the browser runs headed on a virtual screen
CMD ["xvfb-run", "--auto-servernum", "--server-args=-screen 0 1280x900x24", "bun", "src/index.ts"]
