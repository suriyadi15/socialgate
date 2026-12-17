// Ported from RSSHub lib/routes/tiktok/user.ts and the WAF solver of lib/routes/juejin/utils.ts
import { createHash } from 'node:crypto';

import { load } from 'cheerio';

import { tryGet } from '../cache';
import { getEnv } from '../context';
import { badRequest, HttpError, needsCredential, notFound } from '../errors';
import { type Feed, hashtagsOf, type Item, mentionsOf, numberOf } from '../feed';
import { escapeHtml } from '../html';
import { getJson, getText, request } from '../http';
import type { PostDetail } from '../post';
import { toNumber } from '../post';
import { avatarUrlOf, compactProfile, followersOf, type Profile } from '../profile';

const baseUrl = 'https://www.tiktok.com';

/** Solves the `_wafchallengeid` proof of work the embed page asks for. */
export const solveWafChallenge = (cs: string) => {
    const challenge = JSON.parse(Buffer.from(cs, 'base64').toString());
    const prefix = Uint8Array.from(Buffer.from(challenge.v.a, 'base64'));
    const expected = Buffer.from(challenge.v.c, 'base64').toString('hex');
    for (let i = 0; i < 1_000_000; i++) {
        const hash = createHash('sha256').update(prefix).update(i.toString()).digest('hex');
        if (hash === expected) {
            challenge.d = Buffer.from(i.toString()).toString('base64');
            break;
        }
    }
    return Buffer.from(JSON.stringify(challenge)).toString('base64');
};

export const videoToItem = (video: any, userInfo: any): Item => ({
            url: `${baseUrl}/@${video.authorUniqueId}/video/${video.id}`,
            title: video.desc,
            contentHtml: `<video controls loop preload="metadata" poster="${escapeHtml(video.coverUrl)}"><source src="${escapeHtml(video.playAddr)}"></video>`,
            author: userInfo.nickname,
            // A video id carries its creation time in the upper 32 bits
            published: new Date(Number(BigInt(video.id) >> 32n) * 1000),
            image: video.coverUrl,
            // Only what the embed payload gives: no likes, comments or shares there, and `playCount`/`followerCount` only when present
            social: {
                platform: 'tiktok',
                postId: String(video.id),
                type: 'post',
                createdAt: new Date(Number(BigInt(video.id) >> 32n) * 1000).toISOString(),
                author: { id: userInfo.id === undefined ? undefined : String(userInfo.id), handle: video.authorUniqueId ?? userInfo.uniqueId, name: userInfo.nickname, followers: numberOf(userInfo.followerCount), verified: typeof userInfo.verified === 'boolean' ? userInfo.verified : undefined },
                metrics: { views: numberOf(video.playCount) },
                hashtags: hashtagsOf(video.desc),
                mentions: mentionsOf(video.desc),
            },
});

export const profileOf = (userInfo: any): Profile =>
    compactProfile({
        platform: 'tiktok',
        id: userInfo?.id === undefined ? undefined : String(userInfo.id),
        handle: userInfo?.uniqueId,
        name: userInfo?.nickname,
        followers: followersOf(userInfo?.followerCount),
        verified: typeof userInfo?.verified === 'boolean' ? userInfo.verified : undefined,
        avatar_url: avatarUrlOf(userInfo?.avatarLarger) ?? avatarUrlOf(userInfo?.avatarMedium) ?? avatarUrlOf(userInfo?.avatarThumb),
    });

/** Public profile of a user (from the embed page, the same one the feed reads; cached with it). */
export const getProfile = async (user: string): Promise<Profile> => profileOf((await loadEmbed(user)).profile.userInfo);

const loadEmbed = async (user: string) => {
    const handle = user.startsWith('@') ? user : `@${user}`;
    if (!/^@[\w.]{1,64}$/.test(handle)) {
        throw badRequest('Invalid TikTok user, expected something like @linustech.');
    }
    const path = `/embed/${handle}`;

    const profile = await tryGet(
        `tiktok:user:${handle}`,
        async () => {
            let html = await getText(baseUrl + path);
            let $ = load(html);
            if ($('p#wci').hasClass('_wafchallengeid')) {
                const cookie = solveWafChallenge($('p#cs').attr('class')!);
                html = await getText(baseUrl + path, { headers: { cookie: `_wafchallengeid=${cookie};` } });
                $ = load(html);
            }
            const raw = $('script#__FRONTITY_CONNECT_STATE__').text();
            if (!raw) {
                throw new HttpError(502, 'TikTok embed page has an unexpected shape, TikTok may have blocked the request.');
            }
            const data = JSON.parse(raw).source?.data?.[path];
            if (!data?.userInfo) {
                throw new HttpError(502, 'TikTok returned no profile, the user may not exist.');
            }
            return data as { userInfo: any; videoList: any[] };
        },
        300
    );

    return { handle, profile };
};

export const getUserFeed = async (user: string): Promise<Feed> => {
    const {
        profile: { userInfo, videoList },
    } = await loadEmbed(user);
    return {
        title: `${userInfo.nickname} (@${userInfo.uniqueId}) | TikTok`,
        url: `${baseUrl}/@${userInfo.uniqueId}`,
        description: userInfo.signature,
        icon: userInfo.avatarThumbUrl,
        items: videoList.map((video) => videoToItem(video, userInfo)),
    };
};

type LiveInfo = { user: any; liveRoom: any };

const apiLiveRoom = async (handle: string): Promise<LiveInfo | null> => {
    const { data } = await getJson(`${baseUrl}/api-live/user/room/?${new URLSearchParams({ aid: '1988', sourceType: '54', uniqueId: handle })}`);
    return data?.user?.uniqueId ? data : null;
};

const htmlLiveRoom = async (link: string): Promise<LiveInfo> => {
    let $ = load(await getText(link));
    if ($('p#wci').hasClass('_wafchallengeid')) {
        const cookie = solveWafChallenge($('p#cs').attr('class')!);
        $ = load(await getText(link, { headers: { cookie: `_wafchallengeid=${cookie};` } }));
    }
    const state = $('script#SIGI_STATE').text();
    if (!state) {
        throw new HttpError(502, 'TikTok live page has an unexpected shape, TikTok may have blocked the request.');
    }
    return JSON.parse(state).LiveRoom.liveRoomUserInfo;
};

const isAlive = async (roomId: string): Promise<boolean | null> => {
    const { data } = await getJson(`https://webcast.tiktok.com/webcast/room/check_alive/?${new URLSearchParams({ aid: '1988', room_ids: roomId })}`);
    return data?.[0]?.alive ?? null;
};

/** Whether a user is live right now. */
export const getLiveFeed = async (user: string): Promise<Feed> => {
    const handle = user.startsWith('@') ? user.slice(1) : user;
    if (!/^[\w.]{1,64}$/.test(handle)) {
        throw badRequest('Invalid TikTok user, expected something like @shinichifuku.');
    }
    const link = `${baseUrl}/@${handle}/live`;
    const { user: info, liveRoom } = await tryGet(
        `tiktok:live:${handle}`,
        async () => {
            const room = (await apiLiveRoom(handle)) ?? (await htmlLiveRoom(link));
            if (!room.user.roomId) {
                return room;
            }
            const alive = await isAlive(room.user.roomId);
            return alive === null ? room : { ...room, liveRoom: { ...room.liveRoom, status: alive ? 2 : 4 } };
        },
        300
    );
    const status = liveRoom.status;
    const title = status === 2 ? liveRoom.title || `${info.nickname}'s going live now!` : status === 4 ? `${info.nickname} is not live currently.` : `${info.nickname}'s live status is unknown (status ${status}).`;
    return {
        title: `${info.nickname} (@${info.uniqueId})'s Live Stream - TikTok`,
        url: link,
        description: info.signature,
        icon: info.avatarLarger || info.avatarMedium || info.avatarThumb,
        // The fragment makes every change of the live status a new item
        items: [
            {
                url: `${link}#${info.roomId || info.uniqueId}:${liveRoom.streamId || liveRoom.startTime || ''}:${status}`,
                title,
                contentHtml: '',
                author: info.nickname,
                published: liveRoom.startTime ? new Date(Number(liveRoom.startTime) * 1000) : undefined,
            },
        ],
    };
};

/** Is TIKTOK_COOKIE still a logged-in session? Feeds stay public, this only checks the account. */
export const getTiktokSession = async () => {
    const cookie = getEnv('TIKTOK_COOKIE');
    if (!cookie) {
        throw needsCredential('TikTok sessions need TIKTOK_COOKIE.');
    }
    const response = await request(`${baseUrl}/passport/web/account/info/?aid=1988`, { headers: { cookie, accept: 'application/json' } });
    if (response.status === 401 || response.status === 403) {
        throw needsCredential('TikTok refused TIKTOK_COOKIE, it is expired or blocked.');
    }
    const body: any = await response.json().catch(() => undefined);
    const id = body?.data?.user_id_str ?? body?.data?.user_id;
    if (!id) {
        // TikTok says so itself for a signed-out cookie. Anything else (a block page, a rate limit) proves nothing
        // about the session: it must not be reported as dead.
        if (body?.data?.name === 'session_expired' || body?.data?.error_code === 13) {
            throw needsCredential('TikTok did not accept TIKTOK_COOKIE, it is expired or blocked.');
        }
        if (response.status === 429) {
            throw new HttpError(429, 'TikTok is rate limiting the session check, try again later.');
        }
        throw new HttpError(502, `TikTok did not answer the session check (HTTP ${response.status}), the session was not verified.`);
    }
    // The same answer carries the picture of the account (`avatar_url`): no request of its own. Left out when it is not there.
    return { account: { id: String(id), username: body.data.username as string | undefined, avatar_url: avatarUrlOf(body.data.avatar_url) } };
};

/** Id of a video from an id or a tiktok.com URL (`/@user/video/<id>`). Short links (vm.tiktok.com) are not followed. */
export const tiktokVideoIdOf = (value: string): string => {
    const id = /^\d{15,25}$/.test(value) ? value : /\/(?:video|photo)\/(\d{15,25})/.exec(value)?.[1];
    if (!id) {
        throw badRequest(`"${value}" is not a TikTok video id or URL.`);
    }
    return id;
};

/** Details of one video (or photo post) by id. */
export const getVideoDetail = async (rawId: string): Promise<PostDetail> => {
    const id = tiktokVideoIdOf(rawId);
    const path = `/@_/video/${id}`;
    let html = await getText(baseUrl + path);
    let $ = load(html);
    if ($('p#wci').hasClass('_wafchallengeid')) {
        const cookie = solveWafChallenge($('p#cs').attr('class')!);
        html = await getText(baseUrl + path, { headers: { cookie: `_wafchallengeid=${cookie};` } });
        $ = load(html);
    }
    const raw = $('script#__UNIVERSAL_DATA_FOR_REHYDRATION__').text();
    if (!raw) {
        throw new HttpError(502, 'TikTok video page has an unexpected shape, TikTok may have blocked the request.');
    }
    const detail = JSON.parse(raw).__DEFAULT_SCOPE__?.['webapp.video-detail'];
    const item = detail?.itemInfo?.itemStruct;
    if (!item) {
        if (detail?.statusCode === 10204 || detail?.statusCode === 10222 || detail?.statusMsg) {
            throw notFound(`TikTok video ${id} not found${detail.statusMsg ? `: ${detail.statusMsg}` : ''}.`);
        }
        throw new HttpError(502, 'TikTok returned no video data.');
    }
    const author = item.author ?? {};
    const stats = item.statsV2 ?? item.stats ?? {};
    const video = item.video ?? {};
    const images: any[] = item.imagePost?.images ?? [];
    return {
        platform: 'tiktok',
        id: String(item.id),
        url: `${baseUrl}/@${author.uniqueId}/${images.length > 0 ? 'photo' : 'video'}/${item.id}`,
        type: images.length > 0 ? 'photo' : 'video',
        text: item.desc ?? '',
        html: `<p>${escapeHtml(item.desc ?? '')}</p>`,
        createdAt: new Date(Number(item.createTime) * 1000).toISOString(),
        author: { id: author.id, username: author.uniqueId, name: author.nickname, avatar: author.avatarLarger ?? author.avatarMedium, verified: author.verified },
        media:
            images.length > 0
                ? images.map((image) => ({ type: 'image' as const, url: image.imageURL?.urlList?.[0], width: image.imageWidth, height: image.imageHeight })).filter((m) => m.url)
                : [{ type: 'video' as const, url: video.playAddr || video.downloadAddr, thumbnail: video.cover || video.originCover, width: video.width, height: video.height, durationInSeconds: video.duration }].filter((m) => m.url),
        metrics: { likes: toNumber(stats.diggCount), replies: toNumber(stats.commentCount), shares: toNumber(stats.shareCount), views: toNumber(stats.playCount), saves: toNumber(stats.collectCount) },
        hashtags: (item.textExtra ?? []).map((extra: any) => extra.hashtagName).filter(Boolean),
        mentions: (item.textExtra ?? []).map((extra: any) => extra.userUniqueId).filter(Boolean),
        language: item.textLanguage,
        raw: item,
    };
};
