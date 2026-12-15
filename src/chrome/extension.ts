/**
 * Installing the driver extension without a click. Branded Chrome ignores `--load-extension`, so the extension is
 * packed into a .crx (the signing key is made once, in `CHROME_DIR`) and force-installed by a managed policy from the
 * driver's local server.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { HttpError } from '../errors';
import { chromeBinary, chromeDir } from './install';

export type Extension = { id: string; version: string; crx: string };

export const extensionPort = (): number => Number(process.env.BROWSER_EXTENSION_PORT) || 17345;
/** Where Google Chrome reads managed policies on Linux (`CHROME_POLICY_FILE` for tests and Chromium builds). */
export const policyFile = (): string => process.env.CHROME_POLICY_FILE || '/etc/opt/chrome/policies/managed/socialgate.json';

/** Chrome's extension id: the first 32 hex digits of the public key's SHA-256, written with the letters a to p. */
export const extensionId = (privateKeyPem: string): string => {
    const der = createPublicKey(createPrivateKey(privateKeyPem)).export({ type: 'spki', format: 'der' });
    return [...createHash('sha256').update(der).digest('hex').slice(0, 32)].map((h) => String.fromCharCode(97 + parseInt(h, 16))).join('');
};

export const updateXml = ({ id, version }: Extension, port: number): string =>
    `<?xml version="1.0" encoding="UTF-8"?><gupdate xmlns="http://www.google.com/update2/response" protocol="2.0"><app appid="${id}"><updatecheck codebase="http://127.0.0.1:${port}/ext/extension.crx" version="${version}"/></app></gupdate>`;

export const policyText = (id: string, port: number): string =>
    `${JSON.stringify({ ExtensionSettings: { [id]: { installation_mode: 'force_installed', update_url: `http://127.0.0.1:${port}/ext/update.xml`, override_update_url: true } } }, null, 4)}\n`;

/** Writes the policy unless it is there already; without the right to, says which command does it. */
export const installPolicy = (id: string): void => {
    const target = policyFile();
    const text = policyText(id, extensionPort());
    if (existsSync(target) && readFileSync(target, 'utf8') === text) {
        return;
    }
    try {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, text);
    } catch {
        mkdirSync(chromeDir(), { recursive: true });
        const staged = join(chromeDir(), 'policy.json');
        writeFileSync(staged, text);
        throw new HttpError(502, `The Chrome extension is not installed. Run once: sudo install -D -m 644 ${staged} ${target}`);
    }
};

const pack = async (): Promise<Extension> => {
    const binary = chromeBinary();
    if (!binary) {
        throw new HttpError(502, 'Google Chrome is not installed (set CHROME_PATH or CHROME_DIR).');
    }
    const root = join(chromeDir(), 'extension');
    const build = join(root, 'build');
    const keyFile = join(root, 'key.pem');
    mkdirSync(root, { recursive: true });
    if (!existsSync(keyFile)) {
        const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
        writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    }
    const id = extensionId(readFileSync(keyFile, 'utf8'));
    const manifest = JSON.parse(readFileSync(join(import.meta.dir, 'extension', 'manifest.json'), 'utf8'));
    rmSync(build, { recursive: true, force: true });
    rmSync(`${build}.crx`, { force: true });
    cpSync(join(import.meta.dir, 'extension'), build, { recursive: true });
    writeFileSync(join(build, 'manifest.json'), JSON.stringify({ ...manifest, update_url: `http://127.0.0.1:${extensionPort()}/ext/update.xml` }));

    const profile = mkdtempSync(join(tmpdir(), 'socialgate-pack-'));
    try {
        const run = Bun.spawn([binary, `--user-data-dir=${profile}`, `--pack-extension=${build}`, `--pack-extension-key=${keyFile}`, '--no-message-box', '--no-sandbox', '--headless=new'], { stdout: 'ignore', stderr: 'pipe', timeout: 60_000 });
        const stderr = await new Response(run.stderr).text();
        await run.exited;
        // Chrome writes <folder>.crx beside the folder
        if (!existsSync(`${build}.crx`)) {
            throw new HttpError(502, `Packing the Chrome extension failed: ${stderr.slice(-200)}`);
        }
    } finally {
        rmSync(profile, { recursive: true, force: true });
    }
    return { id, version: manifest.version, crx: `${build}.crx` };
};

let prepared: Promise<Extension> | undefined;
/** Packs the extension once per process (so a new release of the gateway brings its own extension). */
export const prepareExtension = (): Promise<Extension> => {
    prepared ??= pack().catch((error) => {
        prepared = undefined;
        throw error;
    });
    return prepared;
};
