import { randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { connect, createServer, isIP, type Server, type Socket } from 'node:net';

import { HttpError } from './errors';

/**
 * Bun's `fetch` speaks only HTTP(S) proxies. A `socks5://` or `socks5h://` PROXY_URI is served by a bridge inside the
 * process: an HTTP proxy (CONNECT, plus plain forwarding for http:// targets) bound to 127.0.0.1 on a random port that
 * relays every connection through the SOCKS5 proxy. One bridge per proxy URI, closed when it stays unused.
 *
 * The bridge is not a door into the proxy for other programs of the machine: it answers only loopback peers and only
 * those that present the random password of this bridge (Proxy-Authorization, which Bun sends from the `proxy` URL).
 */

/** Mutable so tests can shorten the idle time. */
export const bridgeSettings = { idleMs: 60_000 };
const handshakeMs = 15_000;
const maxBridges = 16;
const maxHeadBytes = 16 * 1024;

type Bridge = { url: string; server: Server; sockets: Set<Socket>; lastUse: number; timer?: ReturnType<typeof setTimeout> };
const bridges = new Map<string, Promise<Bridge>>();
/** Why the last connect through a proxy failed: `fetch` only reports "Proxy refused to open a tunnel". */
const failures = new Map<string, string>();

export const isSocksProxy = (proxy: string): boolean => /^socks5h?:\/\//i.test(proxy);

/** Thrown for a failed SOCKS exchange; the message never carries the proxy URI or its credentials. */
class SocksError extends Error {}

const replies: Record<number, string> = {
    1: 'general failure',
    2: 'connection not allowed by the proxy rules',
    3: 'network unreachable',
    4: 'host unreachable',
    5: 'connection refused',
    6: 'TTL expired',
    7: 'command not supported',
    8: 'address type not supported',
};

type Reader = { read: (length: number) => Promise<Buffer>; rest: () => Buffer; done: () => void };

/** Reads exact byte counts off a socket during the handshake, so leftover bytes are not lost. */
const reader = (socket: Socket): Reader => {
    let buffer = Buffer.alloc(0);
    let waiting: { length: number; resolve: (data: Buffer) => void; reject: (error: Error) => void } | undefined;
    const flush = () => {
        if (waiting && buffer.length >= waiting.length) {
            const { length, resolve } = waiting;
            waiting = undefined;
            const data = buffer.subarray(0, length);
            buffer = buffer.subarray(length);
            resolve(data);
        }
    };
    const onData = (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        flush();
    };
    const onEnd = () => waiting?.reject(new SocksError('the SOCKS proxy closed the connection during the handshake'));
    socket.on('data', onData);
    socket.on('close', onEnd);
    socket.on('error', (error) => waiting?.reject(error));
    return {
        read: (length) =>
            new Promise((resolve, reject) => {
                waiting = { length, resolve, reject };
                flush();
            }),
        rest: () => buffer,
        done: () => {
            socket.off('data', onData);
            socket.off('close', onEnd);
        },
    };
};

const field = (value: string, what: string) => {
    const bytes = Buffer.from(decodeURIComponent(value));
    if (bytes.length > 255) {
        throw new SocksError(`the SOCKS ${what} is longer than 255 bytes`);
    }
    return bytes;
};

const address = async (host: string, remoteDns: boolean): Promise<Buffer> => {
    const bare = host.startsWith('[') ? host.slice(1, -1) : host;
    const version = isIP(bare);
    let ip = bare;
    if (!version && !remoteDns) {
        ip = (await lookup(bare)).address;
    }
    const kind = isIP(ip);
    if (kind === 4) {
        return Buffer.concat([Buffer.from([1]), Buffer.from(ip.split('.').map(Number))]);
    }
    if (kind === 6) {
        const groups = ip.includes('::') ? expand6(ip) : ip.split(':');
        const out = Buffer.alloc(16);
        groups.forEach((group, index) => out.writeUInt16BE(Number.parseInt(group, 16), index * 2));
        return Buffer.concat([Buffer.from([4]), out]);
    }
    const name = Buffer.from(bare);
    if (name.length > 255) {
        throw new SocksError('the host name is longer than 255 bytes');
    }
    return Buffer.concat([Buffer.from([3, name.length]), name]);
};

const expand6 = (ip: string): string[] => {
    const [head, tail] = ip.split('::');
    const left = head ? head.split(':') : [];
    const right = tail ? tail.split(':') : [];
    return [...left, ...Array.from({ length: 8 - left.length - right.length }, () => '0'), ...right];
};

/**
 * SOCKS5 CONNECT (RFC 1928) with optional user/password (RFC 1929). Resolves with the connected socket and any bytes the
 * target sent already. `socks5h` leaves name resolution to the proxy, `socks5` resolves here.
 */
export const socksConnect = async (proxy: string, host: string, port: number): Promise<{ socket: Socket; early: Buffer }> => {
    const uri = new URL(proxy);
    const remoteDns = uri.protocol === 'socks5h:';
    const socket = connect({ host: uri.hostname.replace(/^\[|\]$/g, ''), port: Number(uri.port) || 1080 });
    socket.setNoDelay(true);
    const timer = setTimeout(() => socket.destroy(new SocksError('the SOCKS proxy did not answer in time')), handshakeMs);
    const input = reader(socket);
    try {
        await new Promise<void>((resolve, reject) => {
            socket.once('connect', resolve);
            socket.once('error', reject);
        });
        const hasAuth = uri.username !== '' || uri.password !== '';
        socket.write(Buffer.from(hasAuth ? [5, 2, 0, 2] : [5, 1, 0]));
        const choice = await input.read(2);
        if (choice[0] !== 5 || choice[1] === 0xff) {
            throw new SocksError(choice[1] === 0xff ? 'the SOCKS proxy accepts none of the offered login methods' : 'the proxy does not speak SOCKS5');
        }
        if (choice[1] === 2) {
            const user = field(uri.username, 'user name');
            const pass = field(uri.password, 'password');
            socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
            const status = await input.read(2);
            if (status[1] !== 0) {
                throw new SocksError('the SOCKS proxy rejected the login');
            }
        } else if (choice[1] !== 0) {
            throw new SocksError('the SOCKS proxy chose a login method that is not supported');
        }
        const target = await address(host, remoteDns);
        socket.write(Buffer.concat([Buffer.from([5, 1, 0]), target, Buffer.from([port >> 8, port & 0xff])]));
        const head = await input.read(4);
        if (head[0] !== 5) {
            throw new SocksError('the proxy does not speak SOCKS5');
        }
        if (head[1] !== 0) {
            throw new SocksError(`the SOCKS proxy could not connect to ${host}:${port}: ${replies[head[1]] ?? `error ${head[1]}`}`);
        }
        const bound = head[3] === 1 ? 4 : head[3] === 4 ? 16 : head[3] === 3 ? (await input.read(1))[0] : -1;
        if (bound < 0) {
            throw new SocksError('the SOCKS proxy answered with an unknown address type');
        }
        await input.read(bound + 2);
        const early = Buffer.from(input.rest());
        input.done();
        return { socket, early };
    } catch (error) {
        socket.destroy();
        if (error instanceof SocksError) {
            throw error;
        }
        // Network errors name the proxy address; keep only the code
        throw new SocksError(`could not reach the SOCKS proxy (${(error as NodeJS.ErrnoException).code ?? 'network error'})`);
    } finally {
        clearTimeout(timer);
    }
};

const isLoopback = (address: string | undefined) => !!address && (address === '::1' || address.startsWith('127.') || address.startsWith('::ffff:127.'));

const refuse = (socket: Socket, line: string, extra = '') => {
    socket.end(`HTTP/1.1 ${line}\r\nConnection: close\r\nContent-Length: 0\r\n${extra}\r\n`);
};

const authorized = (header: string | undefined, secret: string): boolean => {
    const match = header?.match(/^Basic\s+(\S+)/i);
    if (!match) {
        return false;
    }
    const given = Buffer.from(Buffer.from(match[1]!, 'base64').toString().split(':').slice(1).join(':'));
    const wanted = Buffer.from(secret);
    return given.length === wanted.length && timingSafeEqual(given, wanted);
};

const splitHostPort = (value: string, fallback: number): { host: string; port: number } | undefined => {
    const match = value.match(/^(\[[^\]]+\]|[^:]+)(?::(\d{1,5}))?$/);
    const port = match?.[2] ? Number(match[2]) : fallback;
    return match && port > 0 && port < 65536 ? { host: match[1]!, port } : undefined;
};

type Context = { proxy: string; secret: string; sockets: Set<Socket>; touch: () => void };

const serve = (context: Context) =>
    createServer((client) => {
        const { sockets, touch } = context;
        sockets.add(client);
        client.on('close', () => {
            sockets.delete(client);
            touch();
        });
        client.on('error', () => client.destroy());
        if (!isLoopback(client.remoteAddress)) {
            client.destroy();
            return;
        }
        touch();
        let head = Buffer.alloc(0);
        const onData = (chunk: Buffer) => {
            head = Buffer.concat([head, chunk]);
            const end = head.indexOf('\r\n\r\n');
            if (end < 0) {
                if (head.length > maxHeadBytes) {
                    client.destroy();
                }
                return;
            }
            client.off('data', onData);
            client.pause();
            void relay(context, client, head.subarray(0, end).toString('latin1'), head.subarray(end + 4)).catch(() => client.destroy());
        };
        client.on('data', onData);
    });

const relay = async ({ proxy, secret, sockets }: Context, client: Socket, head: string, rest: Buffer) => {
    const [requestLine = '', ...lines] = head.split('\r\n');
    const headers = new Map<string, string>();
    for (const line of lines) {
        const colon = line.indexOf(':');
        if (colon > 0) {
            headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
        }
    }
    if (!authorized(headers.get('proxy-authorization'), secret)) {
        refuse(client, '407 Proxy Authentication Required', 'Proxy-Authenticate: Basic realm="socialgate"\r\n');
        return;
    }
    const [method = '', target = '', version = 'HTTP/1.1'] = requestLine.split(' ');
    let hostPort: { host: string; port: number } | undefined;
    let outgoing: Buffer | undefined;
    if (method === 'CONNECT') {
        hostPort = splitHostPort(target, 443);
    } else {
        // Plain http:// target: forward the request in origin form, one request per connection
        let url: URL | undefined;
        try {
            url = new URL(target);
        } catch {
            url = undefined;
        }
        if (url?.protocol === 'http:') {
            hostPort = { host: url.hostname, port: Number(url.port) || 80 };
            const kept = lines.filter((line) => !/^(proxy-[a-z-]+|connection|keep-alive):/i.test(line));
            outgoing = Buffer.concat([Buffer.from([`${method} ${url.pathname}${url.search} ${version}`, ...kept, 'Connection: close'].join('\r\n') + '\r\n\r\n', 'latin1'), rest]);
        }
    }
    if (!hostPort) {
        refuse(client, '400 Bad Request');
        return;
    }
    let upstream: { socket: Socket; early: Buffer };
    try {
        upstream = await socksConnect(proxy, hostPort.host, hostPort.port);
    } catch (error) {
        const reason = (error as Error).message.replaceAll(/[^\x20-\x7e]/g, '');
        failures.set(proxy, reason);
        if (!client.destroyed) {
            refuse(client, '502 Bad Gateway', `X-Socks-Error: ${reason}\r\n`);
        }
        return;
    }
    failures.delete(proxy);
    const { socket, early } = upstream;
    if (client.destroyed) {
        socket.destroy();
        return;
    }
    // Tracked too, so closing the bridge also ends the tunnels in flight
    sockets.add(socket);
    socket.on('close', () => {
        sockets.delete(socket);
        client.destroy();
    });
    socket.on('error', () => client.destroy());
    client.on('close', () => socket.destroy());
    if (outgoing) {
        socket.write(outgoing);
    } else {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (rest.length > 0) {
            socket.write(rest);
        }
    }
    if (early.length > 0) {
        client.write(early);
    }
    client.pipe(socket);
    socket.pipe(client);
    client.resume();
};

const close = (key: string, bridge: Bridge) => {
    bridges.delete(key);
    failures.delete(key);
    clearTimeout(bridge.timer);
    bridge.server.close();
    for (const socket of bridge.sockets) {
        socket.destroy();
    }
};

const open = async (key: string): Promise<Bridge> => {
    const secret = randomBytes(24).toString('hex');
    const sockets = new Set<Socket>();
    const bridge: Bridge = { url: '', server: undefined as unknown as Server, sockets, lastUse: Date.now() };
    const arm = () => {
        clearTimeout(bridge.timer);
        bridge.timer = setTimeout(() => {
            if (sockets.size > 0 || Date.now() - bridge.lastUse < bridgeSettings.idleMs) {
                arm();
            } else {
                close(key, bridge);
            }
        }, bridgeSettings.idleMs);
        // An idle bridge must never keep the process alive
        bridge.timer.unref();
    };
    const server = serve({
        proxy: key,
        secret,
        sockets,
        touch: () => {
            bridge.lastUse = Date.now();
        },
    });
    bridge.server = server;
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen({ host: '127.0.0.1', port: 0 }, resolve);
    });
    server.unref();
    const { port } = server.address() as { port: number };
    bridge.url = `http://socialgate:${secret}@127.0.0.1:${port}`;
    arm();
    return bridge;
};

/**
 * The proxy URL `fetch` can use: http and https proxies as they are, a SOCKS5 proxy as the loopback bridge for it.
 */
export const fetchProxy = async (proxy: string | undefined): Promise<string | undefined> => {
    if (!proxy || !isSocksProxy(proxy)) {
        return proxy;
    }
    let pending = bridges.get(proxy);
    if (!pending) {
        if (bridges.size >= maxBridges) {
            const idle = [...bridges.entries()];
            const settled = await Promise.all(idle.map(async ([key, value]) => [key, await value] as const));
            const victim = settled.filter(([, bridge]) => bridge.sockets.size === 0).toSorted(([, a], [, b]) => a.lastUse - b.lastUse)[0];
            if (!victim) {
                throw new HttpError(503, 'Too many different proxies are in use at the same time.');
            }
            close(victim[0], victim[1]);
        }
        pending = open(proxy);
        bridges.set(proxy, pending);
        pending.catch(() => bridges.delete(proxy));
    }
    const bridge = await pending;
    bridge.lastUse = Date.now();
    return bridge.url;
};

const redact = (message: string, proxy: string): string => {
    let result = message;
    try {
        const uri = new URL(proxy);
        const secrets = [proxy, uri.username && `${uri.username}${uri.password ? `:${uri.password}` : ''}@`, uri.password.length >= 4 && uri.password, uri.password.length >= 4 && decodeURIComponent(uri.password)];
        for (const secret of secrets) {
            if (secret) {
                result = result.replaceAll(secret, '[proxy]');
            }
        }
    } catch {
        // not a URL: nothing to take out beyond the whole string
        result = result.replaceAll(proxy, '[proxy]');
    }
    return result.replaceAll(/\/\/[^/\s:@]*:[^/\s@]*@/g, '//[proxy]@');
};

/**
 * The message of an error of a request that went through `proxy`, safe to show: the proxy URI and its credentials are
 * taken out, and for a SOCKS proxy the reason the bridge saw is added ("Proxy refused to open a tunnel" alone says nothing).
 */
export const proxyErrorMessage = (error: unknown, proxy: string | undefined): string => {
    const message = String((error as Error)?.message ?? error);
    if (!proxy) {
        return message;
    }
    const reason = isSocksProxy(proxy) && (error as { code?: string })?.code === 'ERR_PROXY_TUNNEL' ? failures.get(proxy) : undefined;
    return redact(reason ? `${message} (${reason})` : message, proxy);
};

/**
 * Newer Bun releases hand back the bridge's answer to a refused CONNECT as an ordinary response instead of throwing.
 * Turns it into the same error as before, so an https call never takes the proxy's 502 for the site's own answer.
 */
export const assertTunnelOpened = (url: string, response: Response, proxy: string | undefined): void => {
    if (proxy && isSocksProxy(proxy) && url.startsWith('https:') && response.status === 502 && response.headers.has('x-socks-error')) {
        throw Object.assign(new Error('Proxy refused to open a tunnel'), { code: 'ERR_PROXY_TUNNEL' });
    }
};

/** Closes every bridge (tests and shutdown). */
export const closeBridges = async (): Promise<void> => {
    for (const [key, pending] of [...bridges]) {
        close(key, await pending);
    }
};
