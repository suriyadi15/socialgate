/**
 * The extension driver: an ordinary Google Chrome process (no remote debugging port, no chrome.debugger, no
 * Playwright) whose tab is driven by the extension in ./extension, over a WebSocket on 127.0.0.1. The gateway serves,
 * the extension connects, and every command is one JSON message; no script is ever sent to the extension.
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { ServerWebSocket } from 'bun';

import { createProfile, isHeaded, removeProfile, type BrowserCookie, type BrowserOptions, type BrowserPage, type NetworkEvent } from '../browser';
import { HttpError } from '../errors';
import { fetchProxy } from '../socks';
import { extensionPort, installPolicy, prepareExtension, updateXml, type Extension } from './extension';
import { chromeBinary, installChrome } from './install';

export type ElementState = { visible: boolean; enabled: boolean; text: string };
export type UploadFile = { name: string; type: string; bytes: Uint8Array };

/** What only this driver offers, on top of the surface every driver has (posting to TikTok needs it). */
export interface ExtensionPage extends BrowserPage {
    press(key: 'Enter' | 'Escape'): Promise<void>;
    /** Like click(), but a lost answer (the click navigated away, say) throws instead of reading as "not there". */
    clickStrict(selectors: string[]): Promise<boolean>;
    setCookies(cookies: (BrowserCookie & { path?: string; secure?: boolean })[]): Promise<void>;
    /** The first element `selector` matches, visible or not; null when there is none. */
    inspect(selector: string): Promise<ElementState | null>;
    upload(selector: string, file: UploadFile): Promise<void>;
    /** Replaces the text of a contenteditable editor. */
    editText(selector: string, text: string): Promise<void>;
    /** Reports the answers of the page's POST requests whose path matches, on pages of `matches` loaded from now on. */
    watchJson(matches: string[], pattern: RegExp, listener: (url: string, body: string) => void): Promise<void>;
}

const uploadChunk = 3 * 1024 * 1024;
const helloPath = '/socialgate-hello';

type Session = {
    socket?: ServerWebSocket<{ token: string }>;
    ready: () => void;
    calls: Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>;
    responses: ((event: NetworkEvent) => void)[];
    failed: ((event: NetworkEvent) => void)[];
    json: ((url: string, body: string) => void)[];
    url: string;
};

const sessions = new Map<string, Session>();
let server: ReturnType<typeof Bun.serve> | undefined;

/** Test hooks: the pieces that need a real Chrome. */
export const driverHooks = {
    connectMs: 45_000,
    prepare: async (): Promise<{ binary: string; extension: Extension }> => {
        if (!chromeBinary() && process.env.CHROME_DIR) {
            await installChrome().catch((error) => {
                throw new HttpError(502, `Google Chrome could not be downloaded: ${(error as Error).message.slice(0, 200)}`);
            });
        }
        const extension = await prepareExtension();
        installPolicy(extension.id);
        return { binary: chromeBinary()!, extension };
    },
    spawn: (binary: string, args: string[]) => {
        const chrome = spawn(binary, args, { stdio: 'ignore', env: { ...process.env, LANGUAGE: 'en_US', LANG: 'en_US.UTF-8' } });
        const exited = new Promise<void>((resolve) => chrome.once('exit', () => resolve()).once('error', () => resolve()));
        return { kill: (signal: 'SIGTERM' | 'SIGKILL') => void chrome.kill(signal), exited };
    },
};

const onMessage = (session: Session, raw: string): void => {
    const message = JSON.parse(raw);
    if (message.event === 'network') {
        const { event: _, ...network } = message;
        for (const listener of network.errorText ? session.failed : session.responses) listener(network);
    } else if (message.event === 'json') {
        for (const listener of session.json) listener(message.url, message.body);
    } else if (message.event === 'url') {
        session.url = message.url;
    } else {
        const call = session.calls.get(message.id);
        session.calls.delete(message.id);
        if (message.error) call?.reject(new Error(message.error));
        else call?.resolve(message.result);
    }
};

const serve = (extension: Extension): void => {
    if (server) {
        return;
    }
    const port = extensionPort();
    try {
        server = Bun.serve<{ token: string }>({
            hostname: '127.0.0.1',
            port,
            fetch(request, self) {
                const url = new URL(request.url);
                if (url.pathname === '/ws') {
                    const token = url.searchParams.get('token') ?? '';
                    if (sessions.has(token) && request.headers.get('origin') === `chrome-extension://${extension.id}` && self.upgrade(request, { data: { token } })) {
                        return undefined;
                    }
                    return new Response('refused', { status: 403 });
                }
                if (url.pathname === helloPath) {
                    // Reloads until the extension has connected and moved the tab on
                    return new Response('<!doctype html><meta http-equiv="refresh" content="3"><title>socialgate</title>Waiting for the extension…', { headers: { 'content-type': 'text/html; charset=utf-8' } });
                }
                if (url.pathname === '/ext/update.xml') {
                    return new Response(updateXml(extension, port), { headers: { 'content-type': 'text/xml' } });
                }
                if (url.pathname === '/ext/extension.crx') {
                    return new Response(readFileSync(extension.crx), { headers: { 'content-type': 'application/x-chrome-extension' } });
                }
                return new Response('not found', { status: 404 });
            },
            websocket: {
                open(socket) {
                    const session = sessions.get(socket.data.token);
                    if (session) {
                        session.socket = socket;
                        session.ready();
                    }
                },
                message(socket, raw) {
                    const session = sessions.get(socket.data.token);
                    if (session) onMessage(session, String(raw));
                },
                close(socket) {
                    const session = sessions.get(socket.data.token);
                    for (const call of session?.calls.values() ?? []) call.reject(new Error('The extension disconnected.'));
                    session?.calls.clear();
                },
            },
        });
    } catch (error) {
        throw new HttpError(502, `The extension driver cannot listen on 127.0.0.1:${port} (BROWSER_EXTENSION_PORT): ${(error as Error).message.slice(0, 200)}`);
    }
    server.unref();
};

/** Test hook. */
export const stopDriverServer = (): void => {
    server?.stop(true);
    server = undefined;
    sessions.clear();
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const between = (min: number, max: number) => min + Math.floor(Math.random() * (max - min + 1));

export const launchExtension = async ({ proxy }: BrowserOptions): Promise<ExtensionPage> => {
    // SOCKS becomes the loopback bridge of ../socks.ts; the password of either kind is answered by the extension
    const proxyUrl = proxy ? new URL((await fetchProxy(proxy))!) : undefined;
    const { binary, extension } = await driverHooks.prepare();
    serve(extension);

    const token = crypto.randomUUID();
    let ready!: () => void;
    const connected = new Promise<boolean>((resolve) => (ready = () => resolve(true)));
    const hello = `http://127.0.0.1:${extensionPort()}${helloPath}?token=${token}`;
    const session: Session = { ready, calls: new Map(), responses: [], failed: [], json: [], url: hello };
    sessions.set(token, session);

    const dir = createProfile();
    const headed = isHeaded();
    const chrome = driverHooks.spawn(binary, [
        `--user-data-dir=${dir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--password-store=basic',
        // Login steps match the sites' English labels
        '--lang=en-US',
        // Chrome in Docker crashes easily without a large /dev/shm
        '--disable-dev-shm-usage',
        ...(headed ? [] : ['--headless=new']),
        ...(process.env.CHROME_NO_SANDBOX === '1' ? ['--no-sandbox'] : []),
        ...(proxyUrl ? [`--proxy-server=${proxyUrl.protocol}//${proxyUrl.host}`] : []),
        hello,
    ]);

    let seq = 0;
    const call = <T>(cmd: string, args?: unknown, timeoutMs = 120_000): Promise<T> =>
        new Promise<T>((resolve, reject) => {
            const id = ++seq;
            const timer = setTimeout(() => {
                session.calls.delete(id);
                reject(new Error(`${cmd}: no answer from the extension`));
            }, timeoutMs);
            session.calls.set(id, {
                resolve: (value) => (clearTimeout(timer), resolve(value as T)),
                reject: (error) => (clearTimeout(timer), reject(error)),
            });
            session.socket!.send(JSON.stringify({ id, cmd, args }));
        });
    const inPage = <T>(action: string, args: object = {}) => call<T>('page', { action, ...args });

    let keepAlive: ReturnType<typeof setInterval> | undefined;
    const close = async () => {
        clearInterval(keepAlive);
        sessions.delete(token);
        chrome.kill('SIGTERM');
        await Promise.race([chrome.exited, sleep(5_000).then(() => chrome.kill('SIGKILL'))]);
        removeProfile(dir);
    };

    const timeout = sleep(driverHooks.connectMs).then(() => false);
    if (!(await Promise.race([connected, timeout, chrome.exited.then(() => false)]))) {
        await close();
        throw new HttpError(502, 'Chrome started but its extension did not connect.');
    }
    if (proxyUrl?.username) {
        await call('proxyAuth', { username: decodeURIComponent(proxyUrl.username), password: decodeURIComponent(proxyUrl.password) });
    }
    // An idle service worker is stopped after 30 s; an unused SOCKS bridge is closed after a minute
    keepAlive = setInterval(() => {
        void call('ping').catch(() => undefined);
        void fetchProxy(proxy).catch(() => undefined);
    }, 20_000);
    console.log(`[browser] Chrome with the extension driver, ${headed ? 'headed' : 'headless (x.com may refuse it with 403)'}`);

    const clickStrict = (selectors: string[]) => inPage<boolean>('click', { selectors });

    return {
        async goto(url) {
            try {
                await call('goto', { url });
            } catch (error) {
                throw new HttpError(502, `${new URL(url).host} refused to load the page (${(error as Error).message.slice(0, 200)}).`);
            }
        },
        async fill(selectors, value) {
            if (!(await inPage<boolean>('fill', { selectors, value }))) {
                throw new HttpError(503, 'The page changed: an expected field is missing.');
            }
        },
        clickStrict,
        click: (selectors) => clickStrict(selectors).catch(() => false),
        async press(key) {
            await sleep(between(300, 900));
            await inPage('press', { key });
        },
        async submit(buttons) {
            await sleep(between(400, 1_100));
            // A lost answer means the click navigated away: pressing Enter then would submit twice
            if (!(await clickStrict(buttons).catch(() => true))) {
                await inPage('press', { key: 'Enter' });
            }
        },
        pause: sleep,
        async wander(ms) {
            await inPage('wander', { ms }).catch(() => undefined);
        },
        async waitForAny(targets, { url, timeoutMs }) {
            const until = Date.now() + timeoutMs;
            while (Date.now() < until) {
                session.url = await call<string>('url').catch(() => session.url);
                if (url?.test(session.url)) {
                    return 'url';
                }
                // The page can be between two documents: nothing visible then
                const found = await inPage<string | null>('probe', { targets }).catch(() => null);
                if (found) {
                    return found;
                }
                await sleep(between(500, 800));
            }
            return undefined;
        },
        text: (selector) => inPage<string | null>('text', { selector }).then((text) => text ?? '').catch(() => ''),
        inspect: (selector) => inPage<ElementState | null>('inspect', { selector }),
        async upload(selector, { name, type, bytes }) {
            const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            const total = Math.max(1, Math.ceil(data.length / uploadChunk));
            for (let index = 0; index < total; index++) {
                const chunk = data.subarray(index * uploadChunk, (index + 1) * uploadChunk).toString('base64');
                if (!(await inPage<boolean>('upload', { selector, name, type, chunk, index, total }))) {
                    throw new HttpError(503, 'The page changed: the file field is missing.');
                }
            }
        },
        async editText(selector, text) {
            if (!(await inPage<boolean>('editText', { selector, text }))) {
                throw new HttpError(503, 'The page changed: the text editor is missing.');
            }
        },
        setCookies: (cookies) => call('setCookies', { cookies }),
        async watchJson(matches, pattern, listener) {
            session.json.push(listener);
            await call('watchJson', { matches, pattern: pattern.source });
        },
        onResponse: (listener) => void session.responses.push(listener),
        onRequestFailed: (listener) => void session.failed.push(listener),
        cookies: () => call<BrowserCookie[]>('cookies'),
        url: () => session.url,
        close,
    };
};
