/**
 * Where Google Chrome comes from for the extension driver: `CHROME_PATH`, else the copy downloaded into `CHROME_DIR`,
 * else `google-chrome-stable` of the system. With `CHROME_DIR` set (the Docker image) the newest stable .deb is
 * downloaded from Google and unpacked there, no root needed: the image itself holds no Chrome (it may not be
 * redistributed). Run as a script at container start, it also packs the extension and writes the policy.
 */
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const repository = 'https://dl.google.com/linux/chrome/deb';
const downloadTimeoutMs = 240_000;

export const chromeDir = (): string => process.env.CHROME_DIR || join(homedir(), '.socialgate', 'chrome');

export const chromeBinary = (): string | undefined => {
    if (process.env.CHROME_PATH) {
        return process.env.CHROME_PATH;
    }
    const downloaded = join(chromeDir(), 'current', 'opt', 'google', 'chrome', 'chrome');
    return existsSync(downloaded) ? downloaded : (Bun.which('google-chrome-stable') ?? undefined);
};

/** The google-chrome-stable entry of the repository's Packages index. */
export const latestRelease = (index: string): { version: string; file: string; sha256: string } => {
    const stanza = index.split(/\n\n+/).find((entry) => /^Package: google-chrome-stable$/m.test(entry)) ?? '';
    const field = (name: string): string => stanza.match(new RegExp(`^${name}: (.+)$`, 'm'))?.[1]?.trim() ?? '';
    const release = { version: field('Version'), file: field('Filename'), sha256: field('SHA256') };
    if (!release.version || !release.file || !release.sha256) {
        throw new Error('The Google Chrome package index has no google-chrome-stable entry.');
    }
    return release;
};

const fetchOk = async (url: string): Promise<Response> => {
    const response = await fetch(url, { signal: AbortSignal.timeout(downloadTimeoutMs) });
    if (!response.ok) {
        throw new Error(`${url} answered ${response.status}`);
    }
    return response;
};

const download = async (): Promise<void> => {
    const root = chromeDir();
    const release = latestRelease(await (await fetchOk(`${repository}/dists/stable/main/binary-amd64/Packages`)).text());
    const target = join(root, release.version);
    if (!existsSync(join(target, 'opt', 'google', 'chrome', 'chrome'))) {
        console.log(`[chrome] downloading Google Chrome ${release.version}`);
        mkdirSync(root, { recursive: true });
        const deb = join(root, 'chrome.deb.part');
        const unpacked = `${target}.part`;
        try {
            await Bun.write(deb, await fetchOk(`${repository}/${release.file}`));
            const hash = new Bun.CryptoHasher('sha256');
            for await (const chunk of Bun.file(deb).stream()) {
                hash.update(chunk);
            }
            if (hash.digest('hex') !== release.sha256) {
                throw new Error('The downloaded Chrome package does not match its checksum.');
            }
            rmSync(unpacked, { recursive: true, force: true });
            const extract = Bun.spawn(['dpkg-deb', '-x', deb, unpacked], { stderr: 'pipe' });
            if ((await extract.exited) !== 0) {
                throw new Error(`dpkg-deb failed: ${(await new Response(extract.stderr).text()).slice(0, 200)}`);
            }
            renameSync(unpacked, target);
        } finally {
            rmSync(deb, { force: true });
            rmSync(unpacked, { recursive: true, force: true });
        }
    }
    const link = join(root, 'current.part');
    rmSync(link, { force: true });
    symlinkSync(release.version, link);
    renameSync(link, join(root, 'current'));
    for (const entry of readdirSync(root)) {
        if (/^\d+\./.test(entry) && entry !== release.version) {
            rmSync(join(root, entry), { recursive: true, force: true });
        }
    }
};

let running: Promise<void> | undefined;
/** Downloads or updates Chrome in `CHROME_DIR`; concurrent callers share one download. */
export const installChrome = (): Promise<void> => {
    running ??= download().finally(() => {
        running = undefined;
    });
    return running;
};

if (import.meta.main) {
    if (!process.env.CHROME_PATH && process.env.CHROME_DIR) {
        // An older copy in the volume keeps working when Google cannot be reached
        await installChrome().catch((error) => console.warn(`[chrome] download failed: ${(error as Error).message}`));
    }
    const { installPolicy, prepareExtension } = await import('./extension');
    const extension = await prepareExtension();
    installPolicy(extension.id);
    console.log(`[chrome] extension ${extension.version} ready (${extension.id})`);
}
