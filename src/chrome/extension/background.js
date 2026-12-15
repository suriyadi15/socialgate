// Dormant until a tab opens the driver's handshake page: then it connects to the local driver and runs its commands on
// that one tab. No chrome.debugger, no remote debugging port.
let socket;
let tabId;
let proxyAuth;
let jsonPattern;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const send = (message) => socket?.readyState === WebSocket.OPEN && socket.send(JSON.stringify(message));

// Requests of the driven tab still in flight: the "network idle" of goto
const inflight = new Set();
let lastActivity = Date.now();
let mainError;
const filter = { urls: ['http://*/*', 'https://*/*'] };
chrome.webRequest.onBeforeRequest.addListener((d) => {
    if (d.tabId === tabId) inflight.add(d.requestId), (lastActivity = Date.now());
}, filter);
const finished = (d, extra) => {
    if (d.tabId !== tabId) return;
    inflight.delete(d.requestId);
    lastActivity = Date.now();
    const resourceType = { xmlhttprequest: 'xhr', main_frame: 'document' }[d.type] ?? d.type;
    send({ event: 'network', url: d.url, method: d.method, resourceType, ...extra });
};
chrome.webRequest.onCompleted.addListener(
    (d) => finished(d, { status: d.statusCode, headers: Object.fromEntries((d.responseHeaders ?? []).map((h) => [h.name.toLowerCase(), h.value])) }),
    filter,
    ['responseHeaders'],
);
chrome.webRequest.onErrorOccurred.addListener((d) => {
    if (d.tabId === tabId && d.type === 'main_frame' && d.error !== 'net::ERR_ABORTED') mainError = d.error;
    finished(d, { errorText: d.error });
}, filter);

// A proxy with a password: answered once per request, so a wrong password ends in an error instead of a loop
const answered = new Set();
chrome.webRequest.onAuthRequired.addListener(
    (d, respond) => {
        if (!d.isProxy || !proxyAuth || answered.has(d.requestId)) return respond({});
        answered.add(d.requestId);
        respond({ authCredentials: proxyAuth });
    },
    { urls: ['<all_urls>'] },
    ['asyncBlocking'],
);

const goto = async ({ url }) => {
    inflight.clear();
    mainError = undefined;
    await chrome.tabs.update(tabId, { url });
    const until = Date.now() + 45_000;
    await sleep(500);
    while (Date.now() < until) {
        if (mainError) throw new Error(mainError);
        if ((await chrome.tabs.get(tabId)).status === 'complete') break;
        await sleep(200);
    }
    if (mainError) throw new Error(mainError);
    if ((await chrome.tabs.get(tabId)).status !== 'complete') throw new Error('timeout');
    const idle = Date.now() + 15_000;
    while (Date.now() < idle && (inflight.size > 0 || Date.now() - lastActivity < 1_000)) await sleep(200);
};

// The content script goes in on demand (a navigation removes it), into the top frame only
const inPage = async (message) => {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    const reply = await chrome.tabs.sendMessage(tabId, message, { frameId: 0 });
    if (reply?.error) throw new Error(reply.error);
    return reply?.result;
};

// Answers of the page's own POST requests: read in the page's world (watch-main.js), relayed by watch-relay.js
const watchJson = async ({ matches, pattern }) => {
    jsonPattern = new RegExp(pattern);
    await chrome.scripting.unregisterContentScripts().catch(() => undefined);
    await chrome.scripting.registerContentScripts([
        { id: 'watch-main', matches, js: ['watch-main.js'], runAt: 'document_start', world: 'MAIN' },
        { id: 'watch-relay', matches, js: ['watch-relay.js'], runAt: 'document_start' },
    ]);
};
chrome.runtime.onMessage.addListener(({ json }, sender) => {
    if (json && sender.tab?.id === tabId && jsonPattern?.test(new URL(json.url).pathname)) send({ event: 'json', ...json });
});

const commands = {
    goto,
    page: inPage,
    watchJson,
    url: async () => (await chrome.tabs.get(tabId)).url ?? '',
    cookies: async () => (await chrome.cookies.getAll({})).map(({ name, value, domain }) => ({ name, value, domain })),
    setCookies: async ({ cookies }) => {
        for (const { name, value, domain, path = '/', secure = true } of cookies) {
            await chrome.cookies.set({ url: `${secure ? 'https' : 'http'}://${domain.replace(/^\./, '')}${path}`, name, value, domain, path, secure });
        }
    },
    proxyAuth: async (credentials) => void (proxyAuth = credentials),
    ping: async () => true,
};

const connect = (port, token, id) => {
    if (socket && socket.readyState <= WebSocket.OPEN) return;
    tabId = id;
    socket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
    socket.onmessage = async ({ data }) => {
        const { id: call, cmd, args } = JSON.parse(data);
        try {
            send({ id: call, result: (await commands[cmd](args)) ?? null });
        } catch (error) {
            send({ id: call, error: String(error.message ?? error) });
        }
    };
};

const hello = /^http:\/\/127\.0\.0\.1:(\d+)\/socialgate-hello\?token=([\w-]+)$/;
const check = (tab) => {
    const match = tab.url?.match(hello);
    if (match) connect(match[1], match[2], tab.id);
};
chrome.tabs.onUpdated.addListener((id, change, tab) => {
    if (id === tabId && change.url) send({ event: 'url', url: change.url });
    check(tab);
});
// The extension can be installed after the handshake tab is already open
const scan = () => chrome.tabs.query({ url: 'http://127.0.0.1/socialgate-hello*' }).then((tabs) => tabs.forEach(check));
chrome.runtime.onInstalled.addListener(scan);
chrome.runtime.onStartup.addListener(scan);
chrome.alarms.create('scan', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(scan);
scan();
