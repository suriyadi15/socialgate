import { existsSync, mkdtempSync, mkdirSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'bun:test';

import { createProfile, launchChrome, launchPage, removeProfile, resetBrowserPool, setBrowserLauncher, sweepProfiles } from '../src/browser';
import type { BrowserPage } from '../src/browser';
import { HttpError } from '../src/errors';

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('browser pool', () => {
    afterEach(() => {
        resetBrowserPool();
        setBrowserLauncher(launchChrome);
        delete process.env.BROWSER_POOL;
        delete process.env.BROWSER_POOL_WAIT;
    });

    /** A launcher whose pages only count how many are open. */
    const counting = () => {
        const state = { open: 0, peak: 0, launches: 0, closes: 0 };
        setBrowserLauncher(async () => {
            state.launches++;
            state.open++;
            state.peak = Math.max(state.peak, state.open);
            return {
                close: async () => {
                    state.open--;
                    state.closes++;
                },
            } as unknown as BrowserPage;
        });
        return state;
    };

    test('at most BROWSER_POOL browsers at once; the next launch waits for a close', async () => {
        process.env.BROWSER_POOL = '1';
        const state = counting();
        const first = await launchPage({});
        let secondReady = false;
        const second = launchPage({}).then((page) => ((secondReady = true), page));
        await tick();
        expect(secondReady).toBe(false);
        expect(state.launches).toBe(1);
        await first.close();
        const page = await second;
        expect(state.launches).toBe(2);
        expect(state.peak).toBe(1);
        await page.close();
    });

    test('two slots run two browsers side by side', async () => {
        process.env.BROWSER_POOL = '2';
        const state = counting();
        const pages = await Promise.all([launchPage({}), launchPage({})]);
        expect(state.peak).toBe(2);
        await Promise.all(pages.map((page) => page.close()));
    });

    test('the default pool is 2', async () => {
        const state = counting();
        const pages = await Promise.all([launchPage({}), launchPage({})]);
        let third = false;
        const waiting = launchPage({}).then((page) => ((third = true), page));
        await tick();
        expect(third).toBe(false);
        await pages[0]!.close();
        await (await waiting).close();
        await pages[1]!.close();
        expect(state.peak).toBe(2);
    });

    test('429 when no browser frees up within BROWSER_POOL_WAIT', async () => {
        process.env.BROWSER_POOL = '1';
        process.env.BROWSER_POOL_WAIT = '0.02';
        counting();
        const first = await launchPage({});
        const error = await launchPage({}).catch((e) => e);
        expect(error).toBeInstanceOf(HttpError);
        expect((error as HttpError).status).toBe(429);
        await first.close();
        // the timed-out waiter left no claim behind: the freed slot is usable at once
        await (await launchPage({})).close();
    });

    test('a failed launch frees its slot for the next one', async () => {
        process.env.BROWSER_POOL = '1';
        let calls = 0;
        setBrowserLauncher(async () => {
            if (calls++ === 0) {
                throw new HttpError(502, 'no chrome');
            }
            return { close: async () => undefined } as unknown as BrowserPage;
        });
        expect(await launchPage({}).catch((e) => (e as HttpError).status)).toBe(502);
        await (await launchPage({})).close();
        expect(calls).toBe(2);
    });

    test('closing a page twice frees one slot only', async () => {
        process.env.BROWSER_POOL = '1';
        const state = counting();
        const first = await launchPage({});
        await first.close();
        await first.close();
        const a = await launchPage({});
        let b = false;
        const waiting = launchPage({}).then((page) => ((b = true), page));
        await tick();
        expect(b).toBe(false); // a second close did not hand out an extra slot
        await a.close();
        await (await waiting).close();
        expect(state.peak).toBe(1);
    });
});

describe('throwaway profiles', () => {
    const withRoot = (run: (root: string) => void) => {
        const root = mkdtempSync(`${tmpdir()}/socialgate-profiles-`);
        try {
            run(root);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    };

    test('every launch gets a new folder, removed afterwards', () => withRoot((root) => {
        const a = createProfile(root);
        const b = createProfile(root);
        expect(a).not.toBe(b);
        expect(existsSync(a) && existsSync(b)).toBe(true);
        removeProfile(a);
        expect(existsSync(a)).toBe(false);
        removeProfile(a); // twice is harmless
    }));

    test('leftovers older than an hour are swept, fresh ones and other folders kept', () => withRoot((root) => {
        const old = join(root, 'socialgate-chrome-old');
        const fresh = join(root, 'socialgate-chrome-new');
        const other = join(root, 'something-else');
        for (const dir of [old, fresh, other]) {
            mkdirSync(dir);
        }
        const twoHoursAgo = (Date.now() - 2 * 60 * 60_000) / 1000;
        utimesSync(old, twoHoursAgo, twoHoursAgo);
        utimesSync(other, twoHoursAgo, twoHoursAgo);
        sweepProfiles(root);
        expect(existsSync(old)).toBe(false);
        expect(existsSync(fresh)).toBe(true);
        expect(existsSync(other)).toBe(true);
    }));
});
