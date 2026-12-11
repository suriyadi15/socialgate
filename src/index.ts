import { createApp } from './app';

const accessKey = process.env.ACCESS_KEY;
if (!accessKey) {
    console.error('ACCESS_KEY is required.');
    process.exit(1);
}

const port = Number(process.env.PORT ?? 3000);
const app = createApp(accessKey);

Bun.serve({
    fetch(request, server) {
        // A TikTok upload stays silent for minutes: the flow has its own deadlines, an idle cut would lose the answer
        if (request.method === 'POST' && new URL(request.url).pathname === '/tiktok/post') {
            server.timeout(request, 0);
        }
        return app.fetch(request);
    },
    port,
    hostname: process.env.HOST ?? '0.0.0.0',
    idleTimeout: 120,
});
console.log(`socialgate listening on :${port}`);
