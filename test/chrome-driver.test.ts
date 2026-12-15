// The extension driver without a Chrome: the choice of driver, the packaging texts, and the protocol against a stand-in
// extension that connects like the real one.
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';

import { driverLauncher, launchCloak } from '../src/browser';
import { driverHooks, launchExtension, stopDriverServer } from '../src/chrome/driver';
import { extensionId, installPolicy, policyText, updateXml } from '../src/chrome/extension';
import { latestRelease } from '../src/chrome/install';

const dir = mkdtempSync(join(tmpdir(), 'socialgate-driver-test-'));
const port = 17999;
const id = 'abcdefghijklmnopabcdefghijklmnop';
const realHooks = { ...driverHooks };
const saved = { ...process.env };

beforeAll(() => {
    process.env.BROWSER_EXTENSION_PORT = String(port);
    process.env.CHROME_DIR = dir;
});
afterAll(() => {
    process.env = saved;
    Object.assign(driverHooks, realHooks);
    rmSync(dir, { recursive: true, force: true });
});

describe('choosing the driver', () => {
    afterEach(() => void delete process.env.BROWSER_DRIVER);

    test('the extension by default, CloakBrowser on request, anything else is an error', () => {
        expect(driverLauncher()).toBe(launchExtension);
        process.env.BROWSER_DRIVER = 'cloakbrowser';
        expect(driverLauncher()).toBe(launchCloak);
        process.env.BROWSER_DRIVER = 'firefox';
        expect(() => driverLauncher()).toThrow('BROWSER_DRIVER');
    });
});

describe('packaging', () => {
    afterEach(() => void delete process.env.CHROME_POLICY_FILE);

    test('the id comes from the key, the update manifest and policy point at the local server', () => {
        const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
        expect(extensionId(pem)).toMatch(/^[a-p]{32}$/);
        expect(extensionId(pem)).toBe(extensionId(pem));
        expect(updateXml({ id, version: '1.2.3', crx: '' }, port)).toContain(`<app appid="${id}"><updatecheck codebase="http://127.0.0.1:${port}/ext/extension.crx" version="1.2.3"/>`);
        expect(JSON.parse(policyText(id, port)).ExtensionSettings[id]).toEqual({ installation_mode: 'force_installed', update_url: `http://127.0.0.1:${port}/ext/update.xml`, override_update_url: true });
    });

    test('the policy is written; where it cannot be, the error names the command', () => {
        process.env.CHROME_POLICY_FILE = join(dir, 'managed', 'socialgate.json');
        installPolicy(id);
        expect(readFileSync(process.env.CHROME_POLICY_FILE, 'utf8')).toBe(policyText(id, port));
        writeFileSync(join(dir, 'a-file'), '');
        process.env.CHROME_POLICY_FILE = join(dir, 'a-file', 'socialgate.json');
        expect(() => installPolicy(id)).toThrow(/sudo install -D -m 644 .*policy\.json/);
    });

    test('the newest release is read from the package index', () => {
        const index = 'Package: google-chrome-beta\nVersion: 2\n\nPackage: google-chrome-stable\nVersion: 159.0.1-1\nFilename: pool/x.deb\nSHA256: abc\n';
        expect(latestRelease(index)).toEqual({ version: '159.0.1-1', file: 'pool/x.deb', sha256: 'abc' });
        expect(() => latestRelease('')).toThrow();
    });
});

/** Connects to the driver as the extension would, answering every command with `answer`. */
const standIn = (answer: (cmd: string, args: any) => unknown) => {
    const seen = { commands: [] as { cmd: string; args: any }[], killed: 0, args: [] as string[], socket: undefined as WebSocket | undefined };
    driverHooks.prepare = async () => ({ binary: 'chrome', extension: { id, version: '1', crx: join(dir, 'x.crx') } });
    driverHooks.spawn = (_binary, args) => {
        seen.args = args;
        const token = new URL(args.at(-1)!).searchParams.get('token');
        let exit!: () => void;
        const exited = new Promise<void>((resolve) => (exit = resolve));
        const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`, { headers: { origin: `chrome-extension://${id}` } } as any);
        seen.socket = socket;
        socket.onmessage = ({ data }) => {
            const { id: call, cmd, args: input } = JSON.parse(String(data));
            seen.commands.push({ cmd, args: input });
            socket.send(JSON.stringify({ id: call, result: answer(cmd, input) ?? null }));
        };
        return { kill: () => void (seen.killed++, socket.close(), exit()), exited };
    };
    return seen;
};

describe('protocol', () => {
    afterEach(() => {
        stopDriverServer();
        Object.assign(driverHooks, realHooks);
    });

    test('commands, events and proxy credentials; close() ends the browser', async () => {
        const seen = standIn((cmd, args) => (cmd === 'url' ? 'https://x.com/home' : cmd === 'cookies' ? [{ name: 'a', value: 'b', domain: '.x.com' }] : args?.action === 'probe' ? 'field' : true));
        const page = await launchExtension({ proxy: 'http://user:p%40ss@10.0.0.1:8080' });
        expect(seen.args).toContain('--proxy-server=http://10.0.0.1:8080');
        expect(seen.args.join(' ')).not.toContain('p%40ss');
        expect(seen.commands[0]).toEqual({ cmd: 'proxyAuth', args: { username: 'user', password: 'p@ss' } });

        const statuses: number[] = [];
        const bodies: string[] = [];
        page.onResponse((event) => statuses.push(event.status!));
        await page.watchJson(['*://x.com/*'], /post/, (_url, body) => bodies.push(body));
        seen.socket!.send(JSON.stringify({ event: 'network', url: 'https://x.com/', method: 'GET', resourceType: 'document', status: 200 }));
        seen.socket!.send(JSON.stringify({ event: 'json', url: 'https://x.com/post', body: '{}' }));
        await page.goto('https://x.com/');
        expect(await page.waitForAny({ field: ['input'] }, { timeoutMs: 5_000 })).toBe('field');
        expect(await page.waitForAny({}, { url: /home/, timeoutMs: 5_000 })).toBe('url');
        expect(page.url()).toBe('https://x.com/home');
        expect(await page.cookies()).toEqual([{ name: 'a', value: 'b', domain: '.x.com' }]);
        expect(statuses).toEqual([200]);
        expect(bodies).toEqual(['{}']);

        await page.close();
        expect(seen.killed).toBe(1);
    });

    test('a file goes over in pieces', async () => {
        const seen = standIn(() => true);
        const page = await launchExtension({});
        const bytes = new Uint8Array(7 * 1024 * 1024).fill(7);
        await page.upload('input', { name: 'v.mp4', type: 'video/mp4', bytes });
        const pieces = seen.commands.filter((c) => c.args?.action === 'upload').map((c) => c.args);
        expect(pieces.map((p) => [p.index, p.total])).toEqual([[0, 3], [1, 3], [2, 3]]);
        expect(Buffer.concat(pieces.map((p) => Buffer.from(p.chunk, 'base64'))).equals(Buffer.from(bytes))).toBe(true);
        await page.close();
    });

    test('a wrong token or origin is refused; a Chrome whose extension never connects is 502', async () => {
        standIn(() => true);
        const page = await launchExtension({});
        const refused = (url: string, origin: string) =>
            new Promise<boolean>((resolve) => {
                const socket = new WebSocket(url, { headers: { origin } } as any);
                socket.onopen = () => resolve(false);
                socket.onerror = () => resolve(true);
            });
        expect(await refused(`ws://127.0.0.1:${port}/ws?token=guess`, `chrome-extension://${id}`)).toBe(true);
        expect(await refused(`ws://127.0.0.1:${port}/ws?token=guess`, 'https://evil.example')).toBe(true);
        await page.close();

        driverHooks.connectMs = 100;
        let killed = 0;
        driverHooks.spawn = () => {
            let exit!: () => void;
            const exited = new Promise<void>((resolve) => (exit = resolve));
            return { kill: () => void (killed++, exit()), exited };
        };
        await expect(launchExtension({})).rejects.toMatchObject({ status: 502 });
        expect(killed).toBe(1);
    });
});
