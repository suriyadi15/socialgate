import { afterEach, describe, expect, test } from 'bun:test';

import { createApp } from '../src/app';
import { runWithEnv } from '../src/context';
import { profileOf as instagramProfile } from '../src/platforms/instagram';
import { profileOf as threadsProfile } from '../src/platforms/threads';
import { profileOf as tiktokProfile } from '../src/platforms/tiktok';
import { channelProfile, getChannelProfile } from '../src/platforms/youtube-api';
import { compactProfile, followersOf } from '../src/profile';

const realFetch = globalThis.fetch;
afterEach(() => {
    globalThis.fetch = realFetch;
});

describe('profile', () => {
    test('followersOf: hanya bilangan tak negatif', () => {
        expect(followersOf(1200)).toBe(1200);
        expect(followersOf(0)).toBe(0);
        expect(followersOf('1200')).toBeUndefined();
        expect(followersOf(-1)).toBeUndefined();
        expect(followersOf(Number.NaN)).toBeUndefined();
        expect(compactProfile({ platform: 'x', name: '', followers: undefined })).toEqual({ platform: 'x' });
    });

    test('threads: pengikut dari objek profil, tanpa angka bila tak ada', () => {
        expect(threadsProfile({ pk: 7, username: 'ani', full_name: 'Ani', follower_count: 4300, is_verified: true, biography: 'x' }, 'ani')).toEqual({ platform: 'threads', id: '7', handle: 'ani', name: 'Ani', followers: 4300, verified: true });
        expect(threadsProfile({ username: 'ani', biography: 'x' }, 'ani')).toEqual({ platform: 'threads', handle: 'ani' });
    });

    test('tiktok: dari userInfo embed', () => {
        expect(tiktokProfile({ id: '55', uniqueId: 'budi', nickname: 'Budi', followerCount: 99, verified: false })).toEqual({ platform: 'tiktok', id: '55', handle: 'budi', name: 'Budi', followers: 99, verified: false });
        expect(tiktokProfile({ uniqueId: 'budi' })).toEqual({ platform: 'tiktok', handle: 'budi' });
    });

    test('instagram: guest user atau edge_followed_by, tanpa angka bila tak ada', () => {
        const guest = (user: object) => `<script data-sjs>${JSON.stringify({ xig_user_by_username: user })}</script>`;
        expect(instagramProfile(guest({ id: '9', username: 'cici', full_name: 'Cici', follower_count: 1500, is_verified: false }), 'cici')).toEqual({ platform: 'instagram', id: '9', handle: 'cici', name: 'Cici', followers: 1500, verified: false });
        expect(instagramProfile('<html>"profile_id":"42" "edge_followed_by":{"count":812}</html>', 'dedi')).toEqual({ platform: 'instagram', id: '42', handle: 'dedi', followers: 812 });
        expect(instagramProfile('<html>"profile_id":"42"</html>', 'dedi').followers).toBeUndefined();
    });

    test('youtube: pelanggan tersembunyi dihilangkan, handle huruf kecil tanpa @', () => {
        expect(channelProfile({ id: 'UC1', snippet: { title: 'Kanal', customUrl: '@KanalSatu' }, statistics: { subscriberCount: '12000' } })).toEqual({ platform: 'youtube', id: 'UC1', handle: 'kanalsatu', name: 'Kanal', followers: 12000 });
        expect(channelProfile({ id: 'UC1', statistics: { subscriberCount: '0', hiddenSubscriberCount: true } }).followers).toBeUndefined();
    });

    test('youtube getChannelProfile memakai forHandle dan kunci; kosong = 404', async () => {
        const seen: URL[] = [];
        globalThis.fetch = (async (input: RequestInfo | URL) => {
            seen.push(new URL(input.toString()));
            return new Response(JSON.stringify({ items: seen.length === 1 ? [{ id: 'UC1', snippet: { title: 'K' }, statistics: { subscriberCount: '5' } }] : [] }), { status: 200 });
        }) as unknown as typeof fetch;
        const profile = await runWithEnv({ YOUTUBE_API_KEY: 'k-1' }, () => getChannelProfile('@NASA'));
        expect(profile.followers).toBe(5);
        expect(seen[0].searchParams.get('forHandle')).toBe('@NASA');
        await expect(runWithEnv({ YOUTUBE_API_KEY: 'k-1' }, () => getChannelProfile('@NASA'))).rejects.toMatchObject({ status: 404 });
        await expect(runWithEnv({ YOUTUBE_API_KEY: 'k-1' }, () => getChannelProfile('a b'))).rejects.toMatchObject({ status: 400 });
    });

    test('rute /profile/:handle terdaftar dan dilindungi kunci akses', async () => {
        const app = createApp('secret');
        for (const platform of ['threads', 'instagram', 'tiktok', 'youtube']) {
            expect((await app.request(`/${platform}/profile/abc`)).status).toBe(401);
        }
        const noKey = await app.request('/youtube/profile/abcdef', { headers: { authorization: 'Bearer secret' } });
        expect(noKey.status).toBe(503);
    });
});
