import { afterEach, describe, expect, test } from 'bun:test';

import { createApp } from '../src/app';
import { runWithEnv } from '../src/context';
import { profileOf as instagramProfile } from '../src/platforms/instagram';
import { profileOf as threadsProfile } from '../src/platforms/threads';
import { profileOf as tiktokProfile } from '../src/platforms/tiktok';
import { channelProfile, getChannelProfile } from '../src/platforms/youtube-api';
import { avatarOf } from '../src/platforms/twitter-post';
import { avatarUrlOf, compactProfile, followersOf } from '../src/profile';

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

describe('avatar_url', () => {
    test('avatarUrlOf: hanya https tanpa kredensial dan tidak panjang', () => {
        expect(avatarUrlOf('https://cdn.example/a.jpg?x=1')).toBe('https://cdn.example/a.jpg?x=1');
        expect(avatarUrlOf('http://cdn.example/a.jpg')).toBeUndefined();
        expect(avatarUrlOf('https://u:p@cdn.example/a.jpg')).toBeUndefined();
        expect(avatarUrlOf('data:image/png;base64,AAAA')).toBeUndefined();
        expect(avatarUrlOf('/a.jpg')).toBeUndefined();
        expect(avatarUrlOf(`https://cdn.example/${'a'.repeat(2100)}`)).toBeUndefined();
        expect(avatarUrlOf({ url: 'https://cdn.example/a.jpg' })).toBeUndefined();
        expect(avatarUrlOf(undefined)).toBeUndefined();
    });

    test('threads: dari profile_pic_url, hilang bila tak ada', () => {
        expect(threadsProfile({ username: 'ani', biography: 'x', profile_pic_url: 'https://cdn.example/t.jpg' }, 'ani').avatar_url).toBe('https://cdn.example/t.jpg');
        expect('avatar_url' in threadsProfile({ username: 'ani', biography: 'x' }, 'ani')).toBe(false);
    });

    test('tiktok: avatarLarger lebih dulu, lalu medium, lalu thumb', () => {
        expect(tiktokProfile({ uniqueId: 'b', avatarLarger: 'https://cdn.example/l.jpg', avatarThumb: 'https://cdn.example/s.jpg' }).avatar_url).toBe('https://cdn.example/l.jpg');
        expect(tiktokProfile({ uniqueId: 'b', avatarThumb: 'https://cdn.example/s.jpg' }).avatar_url).toBe('https://cdn.example/s.jpg');
        expect('avatar_url' in tiktokProfile({ uniqueId: 'b' })).toBe(false);
    });

    test('instagram: gambar HD lebih dulu; tanpa gambar tidak ada field', () => {
        const guest = (user: object) => `<script data-sjs>${JSON.stringify({ xig_user_by_username: user })}</script>`;
        expect(instagramProfile(guest({ id: '9', username: 'c', full_name: 'C', profile_pic_url: 'https://cdn.example/s.jpg', hd_profile_pic_url_info: { url: 'https://cdn.example/h.jpg' } }), 'c').avatar_url).toBe('https://cdn.example/h.jpg');
        expect(instagramProfile(guest({ id: '9', username: 'c', full_name: 'C', profile_pic_url: 'https://cdn.example/s.jpg' }), 'c').avatar_url).toBe('https://cdn.example/s.jpg');
        expect('avatar_url' in instagramProfile('<html>"profile_id":"42"</html>', 'dedi')).toBe(false);
    });

    test('x: ukuran 400x400 dari avatar.image_url atau legacy; tanpa gambar = tidak ada', () => {
        expect(avatarOf({ avatar: { image_url: 'https://pbs.twimg.com/profile_images/1/a_normal.jpg' } })).toBe('https://pbs.twimg.com/profile_images/1/a_400x400.jpg');
        expect(avatarOf({ legacy: { profile_image_url_https: 'https://pbs.twimg.com/profile_images/1/b_normal.png' } })).toBe('https://pbs.twimg.com/profile_images/1/b_400x400.png');
        expect(avatarOf({ avatar: { image_url: 'https://pbs.twimg.com/profile_images/1/c.jpg' } })).toBe('https://pbs.twimg.com/profile_images/1/c.jpg');
        expect(avatarOf({ core: { screen_name: 'x' } })).toBeUndefined();
    });
});
