import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';

import { runWithEnv } from '../src/context';
import { HttpError } from '../src/errors';
import { proxiedFetch, request } from '../src/http';
import { bridgeSettings, closeBridges, fetchProxy, proxyErrorMessage } from '../src/socks';

type Seen = { atyp: number; host: string; port: number; user?: string; pass?: string };

type FakeOptions = { user?: string; pass?: string; reply?: number; target: number };

/** A SOCKS5 server for tests: it records what the client asked and relays every CONNECT to a local port. */
const fakeSocks = async (options: FakeOptions) => {
    const seen: Seen[] = [];
    const server: Server = createServer((client) => {
        client.on('error', () => client.destroy());
        let step: 'hello' | 'auth' | 'request' | 'open' = 'hello';
        let user: string | undefined;
        let pass: string | undefined;
        let upstream: Socket | undefined;
        client.on('data', (chunk: Buffer) => {
            if (step === 'open') {
                upstream?.write(chunk);
                return;
            }
            if (step === 'hello') {
                const methods = [...chunk.subarray(2, 2 + chunk[1]!)];
                if (options.user !== undefined) {
                    if (!methods.includes(2)) {
                        client.end(Buffer.from([5, 0xff]));
                        return;
                    }
                    client.write(Buffer.from([5, 2]));
                    step = 'auth';
                } else {
                    client.write(Buffer.from([5, 0]));
                    step = 'request';
                }
                return;
            }
            if (step === 'auth') {
                const ulen = chunk[1]!;
                user = chunk.subarray(2, 2 + ulen).toString();
                const plen = chunk[2 + ulen]!;
                pass = chunk.subarray(3 + ulen, 3 + ulen + plen).toString();
                if (user !== options.user || pass !== options.pass) {
                    client.end(Buffer.from([1, 1]));
                    return;
                }
                client.write(Buffer.from([1, 0]));
                step = 'request';
                return;
            }
            const atyp = chunk[3]!;
            let host: string;
            let offset: number;
            if (atyp === 3) {
                host = chunk.subarray(5, 5 + chunk[4]!).toString();
                offset = 5 + chunk[4]!;
            } else if (atyp === 1) {
                host = [...chunk.subarray(4, 8)].join('.');
                offset = 8;
            } else {
                host = chunk.subarray(4, 20).toString('hex');
                offset = 20;
            }
            seen.push({ atyp, host, port: chunk.readUInt16BE(offset), user, pass });
            if (options.reply) {
                client.end(Buffer.from([5, options.reply, 0, 1, 0, 0, 0, 0, 0, 0]));
                return;
            }
            upstream = connect({ host: '127.0.0.1', port: options.target });
            upstream.on('error', () => client.destroy());
            upstream.on('connect', () => {
                client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
                step = 'open';
            });
            upstream.on('data', (data: Buffer) => client.write(data));
            upstream.on('close', () => client.destroy());
            client.on('close', () => upstream?.destroy());
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { port: (server.address() as { port: number }).port, seen, close: () => server.close() };
};

let origin: ReturnType<typeof Bun.serve>;
let servers: Array<{ close: () => void }> = [];

beforeAll(() => {
    origin = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (req) => new Response(`origin saw ${new URL(req.url).pathname} host=${req.headers.get('host')} proxy-auth=${req.headers.get('proxy-authorization') ?? 'none'}`) });
});

afterAll(async () => {
    await closeBridges();
    origin.stop(true);
    for (const server of servers) {
        server.close();
    }
});

const socks = async (options: Partial<FakeOptions> = {}) => {
    const fake = await fakeSocks({ target: origin.port as number, ...options });
    servers.push(fake);
    return fake;
};

const through = <T>(proxy: string, fn: () => T) => runWithEnv({ PROXY_URI: proxy }, fn);

describe('SOCKS proxy through the local bridge', () => {
    test('socks5 without login reaches the origin and resolves the name locally', async () => {
        const fake = await socks();
        const response = await through(`socks5://127.0.0.1:${fake.port}`, () => request(`http://localhost:${origin.port}/plain`, { retries: 0 }));
        expect(response.status).toBe(200);
        expect(await response.text()).toContain('origin saw /plain');
        expect(fake.seen).toHaveLength(1);
        // socks5 (not socks5h): the client sent an address, not a name
        expect(fake.seen[0]!.atyp).not.toBe(3);
        expect(fake.seen[0]!.port).toBe(origin.port as number);
    });

    test('socks5h leaves the name to the proxy', async () => {
        const fake = await socks();
        const response = await through(`socks5h://127.0.0.1:${fake.port}`, () => request(`http://origin.invalid:${origin.port}/remote`, { retries: 0 }));
        expect(await response.text()).toContain('origin saw /remote host=origin.invalid');
        expect(fake.seen[0]).toMatchObject({ atyp: 3, host: 'origin.invalid', port: origin.port as number });
    });

    test('user and password (percent-encoded) are presented to the proxy and never to the origin', async () => {
        const fake = await socks({ user: 'alice', pass: 'p@ss:w/rd' });
        const response = await through(`socks5h://alice:p%40ss%3Aw%2Frd@127.0.0.1:${fake.port}`, () => request(`http://origin.invalid:${origin.port}/auth`, { retries: 0 }));
        const text = await response.text();
        expect(text).toContain('origin saw /auth');
        expect(text).toContain('proxy-auth=none');
        expect(fake.seen[0]).toMatchObject({ user: 'alice', pass: 'p@ss:w/rd' });
    });

    test('proxiedFetch (libraries) goes through the bridge too', async () => {
        const fake = await socks();
        const response = await through(`socks5h://127.0.0.1:${fake.port}`, () => proxiedFetch(`http://origin.invalid:${origin.port}/lib`));
        expect(await response.text()).toContain('origin saw /lib');
        expect(fake.seen).toHaveLength(1);
    });

    test('an http proxy is still handed to fetch untouched', async () => {
        const seen: string[] = [];
        const proxy = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            fetch: (req) => {
                seen.push(`${req.method} ${req.url}`);
                return new Response('via http proxy');
            },
        });
        try {
            expect(await fetchProxy('http://u:p@h.example:8080')).toBe('http://u:p@h.example:8080');
            expect(await fetchProxy(undefined)).toBeUndefined();
            const response = await through(`http://127.0.0.1:${proxy.port}`, () => request('http://origin.invalid/x', { retries: 0 }));
            expect(await response.text()).toBe('via http proxy');
            expect(seen[0]).toContain('origin.invalid/x');
        } finally {
            proxy.stop(true);
        }
    });

    test('one bridge per proxy URI, on loopback, with its own password', async () => {
        const fake = await socks();
        const uri = `socks5h://127.0.0.1:${fake.port}`;
        const first = await fetchProxy(uri);
        expect(await fetchProxy(uri)).toBe(first!);
        const other = await fetchProxy(`socks5h://other:pw@127.0.0.1:${fake.port}`);
        expect(other).not.toBe(first);
        const url = new URL(first!);
        expect(url.protocol).toBe('http:');
        expect(url.hostname).toBe('127.0.0.1');
        expect(url.password.length).toBeGreaterThanOrEqual(32);
        expect(first).not.toContain(String(fake.port) + '@');
    });

    describe('the bridge refuses strangers', () => {
        const send = (port: number, payload: string, host = '127.0.0.1') =>
            new Promise<string>((resolve) => {
                const socket = connect({ host, port });
                let data = '';
                socket.on('connect', () => socket.write(payload));
                socket.on('data', (chunk: Buffer) => {
                    data += chunk;
                    // A tunnel stays open: the first line is the answer
                    if (data.includes('\r\n\r\n')) {
                        socket.destroy();
                    }
                });
                socket.on('error', () => resolve(`error`));
                socket.on('close', () => resolve(data));
            });

        test('no password or a wrong one gets 407 and never reaches the proxy', async () => {
            const fake = await socks();
            const url = new URL((await fetchProxy(`socks5h://127.0.0.1:${fake.port}`))!);
            const connectLine = `CONNECT origin.invalid:${origin.port} HTTP/1.1\r\nHost: origin.invalid\r\n`;
            expect(await send(Number(url.port), `${connectLine}\r\n`)).toStartWith('HTTP/1.1 407');
            const wrong = `Proxy-Authorization: Basic ${Buffer.from('socialgate:nope').toString('base64')}\r\n`;
            expect(await send(Number(url.port), `${connectLine}${wrong}\r\n`)).toStartWith('HTTP/1.1 407');
            expect(fake.seen).toHaveLength(0);
        });

        test('the right password opens a CONNECT tunnel', async () => {
            const fake = await socks();
            const url = new URL((await fetchProxy(`socks5h://127.0.0.1:${fake.port}`))!);
            const auth = `Proxy-Authorization: Basic ${Buffer.from(`socialgate:${url.password}`).toString('base64')}\r\n`;
            const reply = await send(Number(url.port), `CONNECT origin.invalid:${origin.port} HTTP/1.1\r\nHost: x\r\n${auth}\r\n`);
            expect(reply).toStartWith('HTTP/1.1 200');
            expect(fake.seen[0]).toMatchObject({ atyp: 3, host: 'origin.invalid' });
        });

        test('it does not listen on a non-loopback address', async () => {
            const fake = await socks();
            const url = new URL((await fetchProxy(`socks5h://127.0.0.1:${fake.port}`))!);
            const external = Object.values(networkInterfaces())
                .flat()
                .find((entry) => entry && entry.family === 'IPv4' && !entry.internal);
            if (!external) {
                return;
            }
            expect(await send(Number(url.port), 'GET / HTTP/1.1\r\n\r\n', external.address)).toBe('error');
        });
    });

    describe('failures stay clean', () => {
        const secret = 'hunter2-very-secret';

        test('a login the proxy rejects on a plain http target: the bridge answers 502', async () => {
            const fake = await socks({ user: 'alice', pass: 'right-password' });
            const proxy = `socks5h://alice:${secret}@127.0.0.1:${fake.port}`;
            const error = (await through(proxy, () => request(`http://origin.invalid:${origin.port}/x`, { retries: 0 }).then((r) => r.status))) as unknown;
            // The plain http path answers 502 itself
            expect(error).toBe(502);
        });

        test('a refused tunnel (https) throws a 502 that names the reason and holds no credentials', async () => {
            const fake = await socks({ user: 'alice', pass: 'right-password' });
            const proxy = `socks5h://alice:${secret}@127.0.0.1:${fake.port}`;
            const failure = await through(proxy, () => request('https://origin.invalid/x', { retries: 0 })).catch((error: unknown) => error);
            expect(failure).toBeInstanceOf(HttpError);
            const { status, message } = failure as HttpError;
            expect(status).toBe(502);
            expect(message).toContain('origin.invalid');
            expect(message).toContain('rejected the login');
            for (const text of [message, JSON.stringify(failure)]) {
                expect(text).not.toContain(secret);
                expect(text).not.toContain('alice');
                expect(text).not.toContain('socialgate:');
            }
        });

        test('the proxy refuses the destination', async () => {
            const fake = await socks({ reply: 5 });
            const failure = await through(`socks5h://127.0.0.1:${fake.port}`, () => request('https://origin.invalid/x', { retries: 0 })).catch((error: unknown) => error);
            expect((failure as HttpError).status).toBe(502);
            expect((failure as HttpError).message).toContain('connection refused');
        });

        test('the proxy is down', async () => {
            const down = createServer();
            await new Promise<void>((resolve) => down.listen(0, '127.0.0.1', resolve));
            const { port } = down.address() as { port: number };
            await new Promise<void>((resolve) => down.close(() => resolve()));
            const proxy = `socks5h://alice:${secret}@127.0.0.1:${port}`;
            const failure = await through(proxy, () => request('https://origin.invalid/x', { retries: 0 })).catch((error: unknown) => error);
            expect((failure as HttpError).status).toBe(502);
            expect((failure as HttpError).message).toContain('could not reach the SOCKS proxy');
            expect((failure as HttpError).message).not.toContain(secret);
            expect((failure as HttpError).message).not.toContain('alice');
        });

        test('proxiedFetch errors hold no credentials either', async () => {
            const fake = await socks({ user: 'alice', pass: 'right-password' });
            const proxy = `socks5h://alice:${secret}@127.0.0.1:${fake.port}`;
            const failure = await through(proxy, () => proxiedFetch('https://origin.invalid/x')).catch((error: unknown) => error);
            expect(failure).toBeInstanceOf(Error);
            expect((failure as Error).message).not.toContain(secret);
            expect((failure as Error).message).not.toContain('alice');
        });

        test('proxyErrorMessage takes credentials out of any message', () => {
            const proxy = 'http://bob:s3cr3t-pw@proxy.example:8080';
            const message = proxyErrorMessage(new Error(`cannot use ${proxy}, login bob:s3cr3t-pw@ failed (s3cr3t-pw) via http://x:y@z`), proxy);
            expect(message).not.toContain('s3cr3t-pw');
            expect(message).not.toContain('bob');
            expect(message).not.toContain('http://x:y@z');
            expect(proxyErrorMessage(new Error('plain'), undefined)).toBe('plain');
        });
    });

    test('a bridge that stays unused is closed and a later request opens a new one', async () => {
        const fake = await socks();
        const uri = `socks5h://idle:pw@127.0.0.1:${fake.port}`;
        const before = bridgeSettings.idleMs;
        bridgeSettings.idleMs = 50;
        try {
            const first = await fetchProxy(uri);
            await Bun.sleep(300);
            const port = Number(new URL(first!).port);
            const refused = await new Promise<boolean>((resolve) => {
                const socket = connect({ host: '127.0.0.1', port });
                socket.on('connect', () => {
                    socket.destroy();
                    resolve(false);
                });
                socket.on('error', () => resolve(true));
            });
            expect(refused).toBe(true);
            const second = await fetchProxy(uri);
            expect(second).not.toBe(first!);
            const response = await through(uri, () => request(`http://origin.invalid:${origin.port}/again`, { retries: 0 }));
            expect(await response.text()).toContain('origin saw /again');
        } finally {
            bridgeSettings.idleMs = before;
        }
    });
});

const hasOpenssl = spawnSync('openssl', ['version']).status === 0;

describe.skipIf(!hasOpenssl)('https through a SOCKS proxy (CONNECT tunnel)', () => {
    test('a TLS origin is reached through socks5h and the proxy sees only the name and port', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'socialgate-socks-'));
        try {
            const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem'), '-days', '1', '-subj', '/CN=localhost']);
            expect(made.status).toBe(0);
            const tls = Bun.serve({ hostname: '127.0.0.1', port: 0, tls: { key: readFileSync(join(dir, 'k.pem'), 'utf8'), cert: readFileSync(join(dir, 'c.pem'), 'utf8') }, fetch: (req) => new Response(`tls origin ${new URL(req.url).pathname}`) });
            const fake = await fakeSocks({ target: tls.port as number, user: 'alice', pass: 'pw' });
            servers.push(fake);
            const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
            process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
            try {
                const response = await through(`socks5h://alice:pw@127.0.0.1:${fake.port}`, () => request(`https://secure.invalid:${tls.port}/hello`, { retries: 0 }));
                expect(await response.text()).toBe('tls origin /hello');
                expect(fake.seen[0]).toMatchObject({ atyp: 3, host: 'secure.invalid', port: tls.port as number, user: 'alice' });
            } finally {
                if (previous === undefined) {
                    delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
                } else {
                    process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
                }
                tls.stop(true);
            }
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
