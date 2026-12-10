// Ported from RSSHub lib/routes/facebook/page.ts and utils.ts (page timeline)
import { randomBytes } from 'node:crypto';

import { load } from 'cheerio';

import { tryGet } from '../cache';
import { getEnv, recordSession } from '../context';
import { badRequest, HttpError, needsCredential, notFound } from '../errors';
import { type Feed, hashtagsOf, type Item, mentionsOf, type SocialMeta } from '../feed';
import { escapeHtml, img, textToHtml } from '../html';
import { getText, request, requestWithin } from '../http';
import type { PostDetail } from '../post';
import { toNumber } from '../post';
import { facebookTargetId } from './facebook-post';
import { parseDate } from '../time';
import { facebookPostUrl, isFacebookHost } from './post-url';

const baseUrl = 'https://www.facebook.com';

const providerVariables = {
    __relay_internal__pv__GHLShouldChangeAdIdFieldNamerelayprovider: false,
    __relay_internal__pv__GHLShouldChangeSponsoredDataFieldNamerelayprovider: false,
    __relay_internal__pv__CometFeedStory_enable_reactor_facepilerelayprovider: false,
    __relay_internal__pv__CometFeedStory_enable_social_bubblesrelayprovider: false,
    __relay_internal__pv__CometFeedStory_enable_post_permalink_white_space_clickrelayprovider: false,
    __relay_internal__pv__CometUFICommentActionLinksRewriteEnabledrelayprovider: false,
    __relay_internal__pv__CometUFICommentAvatarStickerAnimatedImagerelayprovider: false,
    __relay_internal__pv__IsWorkUserrelayprovider: false,
    __relay_internal__pv__TestPilotShouldIncludeDemoAdUseCaserelayprovider: false,
    __relay_internal__pv__FBReels_deprecate_short_form_video_context_gkrelayprovider: false,
    __relay_internal__pv__CometUFI_dedicated_comment_routable_dialog_gkrelayprovider: true,
    __relay_internal__pv__FBReels_enable_view_dubbed_audio_type_gkrelayprovider: false,
    __relay_internal__pv__CometFeedShareMedia_shouldPrefetchShareImagerelayprovider: false,
    __relay_internal__pv__CometImmersivePhotoCanUserDisable3DMotionrelayprovider: false,
    __relay_internal__pv__WorkCometIsEmployeeGKProviderrelayprovider: false,
    __relay_internal__pv__IsMergQAPollsrelayprovider: false,
    __relay_internal__pv__FBReelsMediaFooter_comet_enable_reels_ads_gkrelayprovider: true,
    __relay_internal__pv__CometUFIReactionsEnableShortNamerelayprovider: false,
    __relay_internal__pv__CometUFICommentAutoTranslationTyperelayprovider: 'AUTO_TRANSLATE',
    __relay_internal__pv__CometUFIShareActionMigrationrelayprovider: true,
    __relay_internal__pv__CometUFISingleLineUFIrelayprovider: false,
    __relay_internal__pv__relay_provider_comet_ufi_ssr_seo_deferrelayprovider: true,
    __relay_internal__pv__FBReelsIFUTileContent_reelsIFUPlayOnHoverrelayprovider: false,
    __relay_internal__pv__GroupsCometGYSJFeedItemHeightrelayprovider: 150,
    __relay_internal__pv__StoriesShouldEnablePhotosensitiveContentWarningrelayprovider: false,
    __relay_internal__pv__ShouldEnableBakedInTextStoriesrelayprovider: false,
    __relay_internal__pv__StoriesShouldIncludeFbNotesrelayprovider: false,
};

const collectStories = (value: any, stories: any[]) => {
    if (!value || typeof value !== 'object') {
        return;
    }
    if (value.__typename === 'Story') {
        stories.push(value);
        return;
    }
    for (const child of Object.values(value)) {
        collectStories(child, stories);
    }
};

const findPageInfo = (value: any): { has_next_page: boolean; end_cursor: string } | undefined => {
    if (!value || typeof value !== 'object') {
        return;
    }
    if (value.page_info) {
        return value.page_info;
    }
    for (const child of Object.values(value)) {
        const found = findPageInfo(child);
        if (found) {
            return found;
        }
    }
};

const renderImage = (media: any) => {
    const image = media?.photo_image?.uri ?? media?.image?.uri ?? media?.large_share_image?.uri;
    return image ? `<img src="${image}" alt="${media.accessibility_caption ?? ''}">` : '';
};

const renderVideo = (video: any) =>
    `<video controls preload="metadata" poster="${video.preferred_thumbnail?.image.uri}" src="${video.videoDeliveryLegacyFields.browser_native_hd_url ?? video.videoDeliveryLegacyFields.browser_native_sd_url}"></video>`;

const renderAttachment = (attachment: any): string => {
    if (attachment.all_subattachments) {
        return attachment.all_subattachments.nodes.map((node: any) => renderAttachment(node)).join('');
    }
    if (attachment.target) {
        const { target } = attachment;
        const cover = target.comet_cover_media_renderer;
        const coverHtml = cover?.cover_video ? renderVideo(cover.cover_video) : renderImage(cover?.cover_photo?.photo);
        const details = [target.capitalized_day_time_sentence, target.event_place?.contextual_name, attachment.description?.text].filter(Boolean).join('<br>');
        return `<p><a href="${target.url}">${target.name}</a>${details ? `<br>${details}` : ''}</p>${coverHtml}`;
    }
    const media = attachment.media;
    if (media?.__typename === 'Video') {
        return renderVideo(media.video_grid_renderer?.video ?? media);
    }
    const img = renderImage(media);
    const link = attachment.story_attachment_link_renderer?.attachment.web_link.url;
    return link ? `<p><a href="${link}">${img}<br>${attachment.title_with_entities?.text ?? ''}</a></p>` : img;
};

const renderText = (message: any) => {
    const chars = [...message.text];
    let html = '';
    let position = 0;
    const ranges = (message.ranges ?? []).toSorted((a: any, b: any) => a.offset - b.offset);
    for (const range of ranges) {
        const url = range.entity?.external_url ?? range.entity?.url;
        if (!url || range.offset < position) {
            continue;
        }
        html += chars.slice(position, range.offset).join('') + `<a href="${url}">${chars.slice(range.offset, range.offset + range.length).join('')}</a>`;
        position = range.offset + range.length;
    }
    return `<p>${(html + chars.slice(position).join('')).replaceAll('\n', '<br>')}</p>`;
};

const blockTags = new Map([
    ['HEADER_ONE', 'h1'],
    ['HEADER_TWO', 'h2'],
    ['HEADER_THREE', 'h3'],
    ['BLOCKQUOTE', 'blockquote'],
    ['UNORDERED_LIST_ITEM', 'li'],
    ['ORDERED_LIST_ITEM', 'li'],
]);
const inlineTags = new Map([
    ['BOLD', 'b'],
    ['ITALIC', 'i'],
    ['UNDERLINE', 'u'],
    ['STRIKETHROUGH', 's'],
]);

const renderRichBlock = (block: any) => {
    let chars = [...block.text];
    const marks = block.inline_style_ranges
        .flatMap((range: any) => {
            const tag = inlineTags.get(range.inline_style);
            return tag
                ? [
                      { at: range.offset, html: `<${tag}>` },
                      { at: range.offset + range.length, html: `</${tag}>` },
                  ]
                : [];
        })
        .toSorted((a: any, b: any) => b.at - a.at || Number(a.html.startsWith('</')) - Number(b.html.startsWith('</')));
    for (const mark of marks) {
        chars = chars.toSpliced(mark.at, 0, mark.html);
    }
    const tag = blockTags.get(block.block_type) ?? 'p';
    return `<${tag}>${chars.join('')}</${tag}>`;
};

const renderStory = (story: any) => {
    const section = story.comet_sections.message;
    const message = section?.story.message ?? story.message;
    const text = section?.rich_message ? section.rich_message.map((block: any) => renderRichBlock(block)).join('') : message ? renderText(message) : '';
    const attachments = story.attachments.map((attachment: any) => renderAttachment(attachment.styles.attachment)).join('');
    return { text: message?.text as string | undefined, html: text + attachments };
};

type Variable = string | number | boolean | null | Variable[] | { [key: string]: Variable };

const fetchGraphql = async (friendlyName: string, docId: string, variables: Record<string, Variable>, limit: number, collect: (lines: any[]) => any[]) => {
    const lsd = randomBytes(16).toBase64({ alphabet: 'base64url', omitPadding: true });
    const jazoest = `2${Array.from(lsd, (char) => char.codePointAt(0)!).reduce((sum, code) => sum + code, 0)}`;

    const cookie = getEnv('FACEBOOK_COOKIE');
    const dtsg = cookie
        ? await tryGet(
              'facebook:dtsg',
              async () => {
                  const text = await getText(`${baseUrl}/ajax/dtsg/?__a=1`, { headers: { cookie } });
                  return JSON.parse(text.replace('for (;;);', '')).payload.token as string;
              },
              86400
          )
        : undefined;

    const items: any[] = [];
    let pageInfo = { has_next_page: true, end_cursor: null as string | null };
    while (pageInfo.has_next_page && items.length < limit) {
        const cursor = pageInfo.end_cursor;
        // oxlint-disable-next-line no-await-in-loop - depends on previous response for cursor
        const text = await tryGet<string>(
            `facebook:${friendlyName}:${variables.id ?? JSON.stringify(variables.args)}:${cursor ?? ''}`,
            () =>
                getText(`${baseUrl}/api/graphql/`, {
                    method: 'POST',
                    headers: { accept: '*/*', 'x-fb-lsd': lsd, 'accept-language': 'en-US', ...(cookie && { cookie }) },
                    body: new URLSearchParams({
                        lsd,
                        jazoest,
                        ...(dtsg && { fb_dtsg: dtsg }),
                        fb_api_req_friendly_name: friendlyName,
                        variables: JSON.stringify({ ...variables, cursor }),
                        doc_id: docId,
                    }),
                }),
            cursor ? 3600 : 300
        );

        const lines = text.split('\n').map((line) => JSON.parse(line));
        const next = lines.map((data) => findPageInfo(data)).find(Boolean);
        if (!next) {
            throw new HttpError(502, `Facebook GraphQL failed: ${lines[0]?.errors?.[0]?.message ?? 'no page info'}${cookie ? '' : ', Facebook may want a login: send FACEBOOK_COOKIE'}.`);
        }
        items.push(...collect(lines));
        pageInfo = next;
    }
    return items.slice(0, limit);
};

const fetchStories = (friendlyName: string, docId: string, variables: Record<string, Variable>, limit: number) =>
    fetchGraphql(
        friendlyName,
        docId,
        {
            ...providerVariables,
            ...variables,
            count: 3,
            scale: 1,
            useDefaultActor: false,
        },
        limit,
        (lines) => {
            const stories: any[] = [];
            for (const data of lines) {
                collectStories(data, stories);
            }
            return stories;
        }
    );

const usernameOf = (url: unknown) => (typeof url === 'string' ? url.match(/facebook\.com\/(?!profile\.php)([\w.]+)/)?.[1] : undefined);

/**
 * Facts of a story of a page, group or search feed. The feed payload carries no reaction, comment or share counts and no follower counts,
 * so `metrics` and `author.followers` stay out; a shared post (`attached_story`) is a quote of the original.
 */
export const socialOf = (node: any, ownText: string | undefined): SocialMeta => {
    const story = node.comet_sections?.content?.story;
    const actor = node.actors?.[0];
    const original = story?.attached_story;
    const originalActor = original?.actors?.[0];
    const created = parseDate(node.creation_time);
    return {
        platform: 'facebook',
        postId: node.post_id === undefined ? undefined : String(node.post_id),
        type: original ? 'quote' : 'post',
        createdAt: created?.toISOString(),
        author: { id: actor?.id === undefined ? undefined : String(actor.id), handle: usernameOf(actor?.url), name: actor?.name },
        refs: original ? { quoted: { id: original.post_id === undefined ? undefined : String(original.post_id), handle: usernameOf(originalActor?.url) } } : undefined,
        // Hashtags of the shared post belong to the original, not to this post
        hashtags: hashtagsOf(ownText),
    };
};

const storiesToItems = (stories: any[]): Item[] =>
    stories.map((node) => {
        const story = node.comet_sections.content.story;
        const own = renderStory(story);
        const shared = story.attached_story ? renderStory(story.attached_story) : undefined;
        return {
            title: (own.text ?? shared?.text)?.split('\n', 1)[0] ?? node.actors[0].name,
            contentHtml: own.html + (shared?.html ?? ''),
            url: node.permalink_url,
            published: parseDate(node.creation_time),
            author: node.actors[0].name,
            social: socialOf(node, own.text),
        };
    });

export const getPageFeed = async (id: string): Promise<Feed> => {
    if (!/^[\w.-]{1,100}$/.test(id)) {
        throw notFound('Invalid Facebook page id.');
    }
    const pageId = /^\d+$/.test(id)
        ? id
        : await tryGet(`facebook:page:${id}`, async () => {
              const html = await getText(`${baseUrl}/plugins/page.php?href=${encodeURIComponent(`${baseUrl}/${id}/`)}`);
              const found = html.match(/initializeClickLoggers",\[[^\]]*\],\[false,"(\d+)"/)?.[1] ?? html.match(/"pageID":"(\d+)"/)?.[1];
              if (!found) {
                  throw notFound(`Facebook page ${id} not found.`);
              }
              return found;
          });

    const stories = await fetchStories(
        'ProfileCometTimelineFeedRefetchQuery',
        '39524813640499646',
        {
            id: pageId,
            feedLocation: 'TIMELINE',
            feedbackSource: 0,
            omitPinnedPost: true,
            privacySelectorRenderLocation: 'COMET_STREAM',
            renderLocation: 'timeline',
            run_with_continuation_key: false,
            stream_count: 1,
        },
        9
    );
    if (stories.length === 0 && !getEnv('FACEBOOK_COOKIE')) {
        throw needsCredential('Facebook returned no posts, it may want a login: send FACEBOOK_COOKIE.');
    }

    const actor = stories[0]?.comet_sections.content.story.actors[0];
    return {
        title: actor?.name ?? `Facebook Page ${id}`,
        url: actor?.url ?? `${baseUrl}/${id}`,
        icon: actor?.profile_picture?.uri,
        items: storiesToItems(stories),
    };
};

const reelsProviderVariables = {
    __relay_internal__pv__CometReels_enable_e2e_logging_gkrelayprovider: false,
    __relay_internal__pv__FBReels_deprecate_short_form_video_context_gkrelayprovider: false,
    __relay_internal__pv__FBReelsMediaFooter_comet_enable_reels_ads_gkrelayprovider: true,
    __relay_internal__pv__FBUnifiedVideoMediaContentContainer_comet_video_document_picture_in_picture_gkrelayprovider: false,
    __relay_internal__pv__FBUnifiedVideoMediaContentContainer_enable_chapters_pill_gkrelayprovider: false,
    __relay_internal__pv__ShouldEnableBakedInTextUnifiedVideorelayprovider: false,
    __relay_internal__pv__FBUnifiedVideoCometVideoMedia_comet_photosensitive_content_warning_gkrelayprovider: false,
    __relay_internal__pv__FBUnifiedVideoMediaHeaderControls_enable_chapters_pill_gkrelayprovider: false,
    __relay_internal__pv__FBUnifiedVideoMediaFooter_comet_enable_reels_ads_gkrelayprovider: true,
    __relay_internal__pv__FBUnifiedVideoMediaFooter_organic_ad_cta_on_comet_gkrelayprovider: false,
    __relay_internal__pv__FBUnifiedVideoMediaFooter_enable_meta_ai_pill_gkrelayprovider: false,
    __relay_internal__pv__FBUnifiedVideoMediaFooter_enable_ai_embodiment_chat_pill_gkrelayprovider: false,
    __relay_internal__pv__FBUnifiedVideoMediaFooter_enable_video_augment_pills_gkrelayprovider: false,
    __relay_internal__pv__FBUnifiedVideoPlayerScrubber_fb_comet_vpv_heatmap_gkrelayprovider: false,
    __relay_internal__pv__FBUnifiedVideoDescriptionWithEntities_comet_translations_revamp_sync_caption_with_audio_gkrelayprovider: false,
    __relay_internal__pv__FBUnifiedVideoFeedbackBar_comet_reels_save_button_gkrelayprovider: false,
    __relay_internal__pv__usePushPipEngagementCounts_comet_video_document_picture_in_picture_gkrelayprovider: false,
    __relay_internal__pv__FBReels_enable_view_dubbed_audio_type_gkrelayprovider: false,
    __relay_internal__pv__FBUnifiedVideoMenu_fb_reels_ranking_debug_tool_gkrelayprovider: false,
    __relay_internal__pv__CometAudioLanguageUtils_comet_translations_revamp_preferred_languages_gkrelayprovider: false,
};

const checkId = (id: string, what: string) => {
    if (!/^[\w.-]{1,100}$/.test(id)) {
        throw notFound(`Invalid Facebook ${what} id.`);
    }
};

/** The id and name of a tab (photos, reels) of a page or profile. */
const fetchCollection = (id: string, tab: string, tabKey: string) =>
    tryGet(`facebook:${tabKey}:${id}`, async () => {
        const html = await getText(`${baseUrl}/${id}/${tab}`);
        const collectionId = html.match(new RegExp(`"tab_key":"${tabKey}","id":"([^"]+)"`))?.[1];
        if (!collectionId) {
            throw notFound(`Facebook ${tab} of ${id} not found.`);
        }
        const name = html.match(/"nav_collections":\{"nodes":\[\{"id":"[^"]+","name":"((?:[^"\\]|\\.)*)"/)?.[1];
        return { id: collectionId, name: name ? (JSON.parse(`"${name}"`) as string) : undefined };
    });

export const getGroupFeed = async (id: string): Promise<Feed> => {
    checkId(id, 'group');
    const groupId = /^\d+$/.test(id)
        ? id
        : await tryGet(`facebook:group:${id}`, async () => {
              const html = await getText(`${baseUrl}/groups/${id}/about`, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' } });
              const found = html.match(/"groupID":"(\d+)"/)?.[1];
              if (!found) {
                  throw notFound(`Facebook group ${id} not found.`);
              }
              return found;
          });
    const stories = await fetchStories(
        'GroupsCometFeedRegularStoriesPaginationQuery',
        '28691921240463205',
        {
            id: groupId,
            feedLocation: 'GROUP',
            feedType: 'DISCUSSION',
            feedbackSource: 0,
            privacySelectorRenderLocation: 'COMET_STREAM',
            renderLocation: 'group',
            sortingSetting: 'CHRONOLOGICAL',
            stream_initial_count: 1,
            youthIntegrityHostID: groupId,
        },
        21
    );
    if (stories.length === 0 && !getEnv('FACEBOOK_COOKIE')) {
        throw needsCredential('Facebook returned no posts, it may want a login: send FACEBOOK_COOKIE.');
    }
    const group = stories[0]?.to;
    return { title: group?.name ?? `Facebook Group ${id}`, url: group?.url ?? `${baseUrl}/groups/${id}`, items: storiesToItems(stories) };
};

export const getPhotosFeed = async (id: string): Promise<Feed> => {
    checkId(id, 'page');
    const collection = await fetchCollection(id, 'photos', 'photos_by');
    const photos = await fetchGraphql(
        'ProfileCometAppCollectionPhotosRendererPaginationQuery',
        '27028962643386672',
        { id: collection.id, count: 8, scale: 1, created_time_start: null, created_time_end: null, tagged_user_ids: null },
        24,
        (lines) => lines[0].data.node.pageItems.edges.map((edge: any) => edge.node)
    );
    return {
        title: collection.name ?? `Facebook Photos ${id}`,
        url: `${baseUrl}/${id}/photos`,
        items: photos.map((item) => ({
            title: item.node.accessibility_caption ?? `Photo ${item.node.id}`,
            contentHtml: `<img src="${item.node.viewer_image.uri}" alt="${item.node.accessibility_caption ?? ''}">`,
            url: item.url,
        })),
    };
};

export const getReelsFeed = async (id: string): Promise<Feed> => {
    checkId(id, 'page');
    const collection = await fetchCollection(id, 'reels', 'owner_reels');
    const reels = await fetchGraphql(
        'ProfileCometAppCollectionReelsRendererPaginationQuery',
        '28864322409901433',
        { ...reelsProviderVariables, id: collection.id, count: 10, renderLocation: null, scale: 1, useDefaultActor: false },
        20,
        (lines) => lines[0].data.node.aggregated_fb_shorts.edges.map((edge: any) => edge.profile_reel_node.node)
    );
    return {
        title: collection.name ?? `Facebook Reels ${id}`,
        url: `${baseUrl}/${id}/reels/`,
        items: reels.map((story) => {
            const context = story.short_form_video_context;
            return {
                title: story.message?.text?.split('\n', 1)[0] ?? `Reel ${story.post_id}`,
                contentHtml: (story.message ? renderText(story.message) : '') + renderVideo(context.playback_video),
                url: context.shareable_url,
                published: parseDate(story.creation_time),
                author: context.video_owner?.name,
            };
        }),
    };
};

/** Posts that match a keyword, newest first. Ported from RSSHub lib/routes/facebook/search.ts (needs FACEBOOK_COOKIE). */
export const getSearchFeed = async (keyword: string): Promise<Feed> => {
    if (!getEnv('FACEBOOK_COOKIE')) {
        throw needsCredential('Facebook search needs FACEBOOK_COOKIE.');
    }
    const stories = await fetchStories(
        'SearchCometResultsInitialResultsQuery',
        '29282619334732828',
        {
            __relay_internal__pv__SearchCometRelatedSearchThumbnailDesignrelayprovider: true,
            __relay_internal__pv__CometUFICommentActionLinkStableIDsrelayprovider: false,
            __relay_internal__pv__GeminiUFISaveToKnowledgeHubGKrelayprovider: false,
            allow_streaming: false,
            args: {
                callsite: 'COMET_GLOBAL_SEARCH',
                config: { exact_match: false },
                experience: { type: 'POSTS_TAB' },
                filters: ['{"name":"recent_posts","args":""}'],
                text: keyword,
            },
            feedbackSource: 23,
            fetch_filters: true,
            renderLocation: 'search_results_page',
            stream_initial_count: 0,
        },
        15
    );
    return { title: `${keyword} - Facebook Search`, url: `${baseUrl}/search/posts/?q=${encodeURIComponent(keyword)}`, items: storiesToItems(stories) };
};

const findDeep = (value: any, predicate: (key: string, value: any) => boolean): any => {
    if (!value || typeof value !== 'object') {
        return;
    }
    for (const [key, child] of Object.entries(value)) {
        if (predicate(key, child)) {
            return child;
        }
        const found = findDeep(child, predicate);
        if (found !== undefined) {
            return found;
        }
    }
};

/** "1.2K", "3,4 rb", "15" to a number; undefined when the text is not a count. */
export const parseCount = (value: unknown): number | undefined => {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : undefined;
    }
    const match = /^([\d.,]+)\s*([KMB]|rb|jt)?$/i.exec(String(value ?? '').trim());
    if (!match) {
        return undefined;
    }
    const factor = { k: 1e3, rb: 1e3, m: 1e6, jt: 1e6, b: 1e9 }[match[2]?.toLowerCase() ?? ''] ?? 1;
    const number = Number(match[2] ? match[1].replace(',', '.') : match[1].replaceAll(/[.,]/g, ''));
    return Number.isFinite(number) ? Math.round(number * factor) : undefined;
};

/** Every object inside the JSON payloads Facebook embeds in the page (Relay prefetched data). */
export const relayNodes = ($: ReturnType<typeof load>): any[] => {
    const nodes: any[] = [];
    const stack: any[] = [];
    for (const script of $('script[type="application/json"]').toArray()) {
        try {
            stack.push(JSON.parse($(script).text()));
        } catch {
            // not JSON
        }
    }
    while (stack.length > 0) {
        const value = stack.pop();
        if (value && typeof value === 'object') {
            if (!Array.isArray(value)) {
                nodes.push(value);
            }
            stack.push(...Object.values(value));
        }
    }
    return nodes;
};

/** A reel or video page: story, video, owner and counters sit in separate payloads, tied together by ids. */
export const detailFromRelay = (nodes: any[], id: string, url: string, og: (name: string) => string | undefined): PostDetail | undefined => {
    const stories = nodes.filter((n) => n.post_id && n.creation_time);
    const story = stories.find((n) => n.video?.id === id || n.post_id === id) ?? stories[0];
    const videos = nodes.filter((n) => n.browser_native_hd_url || n.browser_native_sd_url);
    const video = videos.find((n) => n.id === id) ?? videos[0];
    if (!story && !video) {
        return undefined;
    }
    const videoId: string = video?.id ?? story?.video?.id ?? id;
    const ownerId: string | undefined = story?.video?.owner?.id ?? story?.actors?.[0]?.id;
    const owner = nodes.find((n) => n.id === ownerId && n.name && n.url) ?? nodes.find((n) => n.id === ownerId && n.name) ?? story?.actors?.[0] ?? {};
    const feedbackId: string | undefined = story?.feedback?.id;
    const comments = nodes.find((n) => n.total_comment_count !== undefined && (!feedbackId || n.id === feedbackId)) ?? nodes.find((n) => n.total_comment_count !== undefined);
    const reactions = nodes.find((n) => n.likers && (!feedbackId || n.id === feedbackId)) ?? nodes.find((n) => n.likers);
    const thumbnail: string | undefined = nodes.find((n) => n.preferred_thumbnail?.image?.uri)?.preferred_thumbnail.image.uri ?? nodes.find((n) => n.thumbnailImage?.uri)?.thumbnailImage.uri;
    const duration = nodes.find((n) => n.id === videoId && typeof n.length_in_second === 'number')?.length_in_second ?? nodes.find((n) => n.id === videoId && typeof n.playable_duration_in_ms === 'number')?.playable_duration_in_ms / 1000;
    const text: string = story?.message?.text ?? og('description') ?? '';
    const videoUrl: string | undefined = video?.browser_native_hd_url ?? video?.browser_native_sd_url;
    return {
        platform: 'facebook',
        id: videoId,
        url: og('url') ?? url,
        type: /\/reel\//.test(url) ? 'reel' : 'video',
        text,
        html: text ? `<p>${escapeHtml(text).replaceAll('\n', '<br>')}</p>` : undefined,
        createdAt: story?.creation_time ? parseDate(story.creation_time)?.toISOString() : undefined,
        author: { id: owner.id ?? ownerId, name: owner.name, username: owner.url?.match(/facebook\.com\/([\w.]+)/)?.[1], verified: owner.is_verified },
        media: videoUrl ? [{ type: 'video', url: videoUrl, thumbnail, durationInSeconds: duration }] : [],
        metrics: { likes: toNumber(reactions?.likers?.count ?? reactions?.unified_reactors?.count), replies: toNumber(comments?.total_comment_count), shares: parseCount(comments?.share_count_reduced) },
        raw: { story, video, owner, feedback: comments },
    };
};

/** The post id a link carries, `undefined` for a short link (`share/`, `fb.watch`) that was not resolved. */
const postIdOf = (link: string): string | undefined => {
    const url = new URL(link);
    if (url.searchParams.has('v')) {
        return url.searchParams.get('v')!;
    }
    try {
        return facebookTargetId(link);
    } catch {
        return;
    }
};

/**
 * One post by id, `pfbid…` or URL. Best effort: Facebook has no stable page for a bare id, so the post page is read the way
 * a browser would. Most posts need FACEBOOK_COOKIE; without it only the Open Graph tags of public posts are available.
 */
/** Opens the page of one post: the link is checked and rebuilt, redirects stay within Facebook, a login wall is an error. */
const openPost = async (target: string) => {
    const cookie = getEnv('FACEBOOK_COOKIE');
    const url = /^https?:\/\//.test(target) ? facebookPostUrl(target) : `${baseUrl}/${facebookTargetId(target)}`;
    const { response, url: finalUrl } = await requestWithin(url, isFacebookHost, { headers: cookie ? { cookie } : {} });
    const id = postIdOf(finalUrl) ?? postIdOf(url) ?? new URL(url).pathname.split('/').findLast(Boolean)!;
    if (response.status === 404) {
        throw notFound(`Facebook post ${id} not found.`);
    }
    const html = await response.text();
    const $ = load(html);
    if (/^\/(?:login|checkpoint)/.test(new URL(finalUrl).pathname)) {
        throw needsCredential(cookie ? 'Facebook refused FACEBOOK_COOKIE, it is expired or blocked.' : 'Facebook asked for a login, send FACEBOOK_COOKIE.');
    }
    return { cookie, url, finalUrl, id, $ };
};

export const getPostDetail = async (target: string): Promise<PostDetail> => {
    const { cookie, url, finalUrl, id, $ } = await openPost(target);
    const stories: any[] = [];
    for (const script of $('script[data-sjs]').toArray()) {
        const text = $(script).text();
        if (text.includes('"__typename":"Story"')) {
            try {
                collectStories(JSON.parse(text), stories);
            } catch {
                // another kind of payload
            }
        }
    }
    const story = stories.find((node) => node.post_id === id || node.id === id || node.permalink_url?.includes(id)) ?? stories.find((node) => node.comet_sections?.content?.story);
    const og = (name: string) => $(`meta[property="og:${name}"]`).attr('content');
    if (!story) {
        const relay = detailFromRelay(relayNodes($), id, url, og);
        if (relay) {
            return relay;
        }
        // A login wall or an error page has generic tags ("Log in or sign up to view", "See posts, photos and more on Facebook.")
        const generic = /log in|sign up|see posts, photos and more|content isn.t available|page not found/i.test(`${og('title') ?? ''}\n${og('description') ?? ''}`);
        if (generic || (!og('title') && !og('description'))) {
            throw cookie ? notFound(`Facebook post ${id} not found, or it is not visible to this account.`) : needsCredential('Facebook did not show the post, send FACEBOOK_COOKIE.');
        }
        return {
            platform: 'facebook',
            id,
            url: og('url') ?? url,
            type: og('video') ? 'video' : 'post',
            text: og('description') ?? '',
            author: { name: og('title') },
            media: [og('video') ? { type: 'video' as const, url: og('video')!, thumbnail: og('image') } : og('image') ? { type: 'image' as const, url: og('image')! } : undefined].filter((m) => m !== undefined),
            metrics: {},
        };
    }
    let rendered: { text: string | undefined; html: string } = { text: undefined, html: '' };
    try {
        rendered = renderStory(story.comet_sections.content.story);
    } catch {
        // the layout of this story is not one renderStory knows, the metadata below still holds
    }
    const actor = story.actors?.[0] ?? {};
    const field = (name: string) => findDeep(story, (key, value) => key === name && value !== null && value !== undefined);
    const photos = [...rendered.html.matchAll(/<img src="([^"]+)"/g)].map((m) => ({ type: 'image' as const, url: m[1] }));
    const videos = [...rendered.html.matchAll(/<video[^>]*src="([^"]+)"/g)].map((m) => ({ type: 'video' as const, url: m[1] }));
    return {
        platform: 'facebook',
        id: story.post_id ?? id,
        url: story.permalink_url ?? url,
        type: videos.length > 0 ? 'video' : photos.length > 0 ? 'photo' : 'post',
        text: rendered.text ?? '',
        html: rendered.html,
        createdAt: story.creation_time ? parseDate(story.creation_time)?.toISOString() : undefined,
        author: { id: actor.id, name: actor.name, username: actor.url?.match(/facebook\.com\/([\w.]+)/)?.[1] },
        media: [...photos, ...videos],
        metrics: {
            likes: parseCount(field('i18n_reaction_count')) ?? toNumber(field('reaction_count')?.count),
            replies: toNumber(field('comment_rendering_instance')?.comments?.total_count) ?? toNumber(field('total_comment_count')),
            shares: toNumber(field('share_count')?.count) ?? parseCount(field('i18n_share_count')),
        },
        raw: story,
    };
};

/** Is FACEBOOK_COOKIE still a logged-in session? Cookies the platform refreshes go back to the caller (X-Gate-Session). */
export const getFacebookSession = async () => {
    const cookie = getEnv('FACEBOOK_COOKIE');
    if (!cookie) {
        throw needsCredential('Facebook sessions need FACEBOOK_COOKIE.');
    }
    const response = await request(`${baseUrl}/ajax/dtsg/?__a=1`, { headers: { cookie } });
    if (response.status === 401 || response.status === 403) {
        throw needsCredential('Facebook refused FACEBOOK_COOKIE, it is expired or blocked.');
    }
    const token = await response
        .text()
        .then((t) => JSON.parse(t.replace('for (;;);', '')).payload?.token as string | undefined)
        .catch(() => undefined);
    if (!token) {
        throw needsCredential('Facebook did not accept FACEBOOK_COOKIE, it is expired or blocked.');
    }
    const jar = Object.fromEntries(cookie.split(/;\s*/).filter(Boolean).map((p) => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)]));
    for (const line of response.headers.getSetCookie()) {
        const [pair] = line.split(';');
        const index = pair.indexOf('=');
        if (index > 0 && pair.slice(index + 1) !== '' && pair.slice(index + 1) !== 'deleted') {
            jar[pair.slice(0, index)] = pair.slice(index + 1);
        }
    }
    const next = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
    if (next !== cookie) {
        recordSession({ FACEBOOK_COOKIE: next });
    }
    return { account: { id: jar.c_user } };
};

type CommentNode = { legacy_fbid?: string; depth?: number; body?: { text?: string }; author?: { id?: string; name?: string; url?: string }; created_time?: number; feedback?: { replies_fields?: { total_count?: number } } };

/** Every `Comment` object of the payloads Facebook embeds in the page. The same comment is stored more than once (some copies partial), so copies are merged by id. */
export const commentNodes = ($: ReturnType<typeof load>): CommentNode[] => {
    const found: any[] = [];
    const seen = new Set<unknown>();
    const walk = (value: any) => {
        if (!value || typeof value !== 'object' || seen.has(value)) {
            return;
        }
        seen.add(value);
        if (value.__typename === 'Comment') {
            found.push(value);
        }
        for (const child of Object.values(value)) {
            walk(child);
        }
    };
    for (const script of $('script[data-sjs], script[type="application/json"]').toArray()) {
        try {
            walk(JSON.parse($(script).text()));
        } catch {
            // not JSON
        }
    }
    const merged = new Map<string, CommentNode>();
    for (const node of found as CommentNode[]) {
        const id = node.legacy_fbid;
        if (!id) {
            continue;
        }
        const previous = merged.get(id);
        // The copy with the text wins; a depth seen on any copy is kept
        const best = previous?.body?.text && !node.body?.text ? previous : { ...previous, ...node };
        merged.set(id, { ...best, depth: previous?.depth ?? node.depth });
    }
    return [...merged.values()];
};

/** A comment as a reply to its post. Facebook gives no reaction count per comment here, so `likes` stays out. */
export const commentItem = (node: CommentNode, postUrl: string, postId: string): Item | undefined => {
    const text = node.body?.text?.trim();
    if (!node.legacy_fbid || !text) {
        return;
    }
    const created = typeof node.created_time === 'number' ? parseDate(node.created_time) : undefined;
    const replies = node.feedback?.replies_fields?.total_count;
    return {
        url: `${postUrl}${postUrl.includes('?') ? '&' : '?'}comment_id=${node.legacy_fbid}`,
        title: text.split('\n')[0].slice(0, 120),
        contentHtml: `<p>${textToHtml(text)}</p>`,
        author: node.author?.name,
        published: created,
        social: {
            platform: 'facebook',
            postId: node.legacy_fbid,
            type: 'reply',
            createdAt: created?.toISOString(),
            author: { id: node.author?.id, handle: usernameOf(node.author?.url), name: node.author?.name },
            metrics: typeof replies === 'number' ? { replies } : undefined,
            refs: { replyTo: { id: postId } },
            hashtags: hashtagsOf(text),
            mentions: mentionsOf(text),
        },
    };
};

/**
 * The comments Facebook shows with a post (the first ones, up to about 20): top-level comments, plus those whose depth the page did not tell.
 * Replies to comments (depth 1 and deeper) are left out. Needs FACEBOOK_COOKIE for most posts.
 */
export const getCommentsFeed = async (target: string): Promise<Feed> => {
    const { finalUrl, id, $ } = await openPost(target);
    const stories: any[] = [];
    for (const script of $('script[data-sjs]').toArray()) {
        const text = $(script).text();
        if (text.includes('"__typename":"Story"')) {
            try {
                collectStories(JSON.parse(text), stories);
            } catch {
                // another kind of payload
            }
        }
    }
    const story = stories.find((node) => node.post_id === id || node.id === id || node.permalink_url?.includes(id));
    const postId = String(story?.post_id ?? id);
    const items = commentNodes($)
        .filter((node) => node.depth === undefined || node.depth === 0)
        .flatMap((node) => commentItem(node, finalUrl, postId) ?? [])
        .toSorted((a, b) => (b.published?.getTime() ?? 0) - (a.published?.getTime() ?? 0));
    return { title: `Comments of ${postId} - Facebook`, url: finalUrl, items };
};
