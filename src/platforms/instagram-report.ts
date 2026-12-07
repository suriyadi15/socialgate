// Report a post, reel or account on Instagram, through the web app's own report flow (`/api/v1/web/reports/get_frx_prompt/`).
// Instagram leads the flow: every answer lists the next options (`report_tags`) and a `context` that goes back with the choice.
// There is no separate submit call: choosing a last-level option (Spam, ...) submits the report, `report_info.submitted` is then "1".
import { badRequest, HttpError, notFound } from '../errors';
import { request } from '../http';
import { decodeState, encodeState } from '../report';
import type { ReportAnswer, ReportNext, ReportStart, ReportStep } from '../report';
import { instagramMediaId, instagramSite } from './instagram-post';
import { jazoestOf, mapMetaError, metaHeaders, openMeta, requireMetaCookie } from './meta-web';
import type { MetaTokens } from './meta-web';

type Kind = 'post' | 'account';
type State = { p: 'instagram'; c: string; k: Kind; o: string };

const frxPath = '/api/v1/web/reports/get_frx_prompt/';

const textOf = (value: any): string | undefined => (typeof value?.text === 'string' && value.text !== '' ? value.text : undefined);

export const kindOf = (target: string, kind?: Kind): Kind => kind ?? (/\/(?:p|reel|reels|tv)\/[\w-]+/.test(target) || /^\d{10,}$/.test(target) ? 'post' : 'account');

export const usernameOf = (target: string): string | undefined => {
    const url = target.match(/^(?:https?:\/\/)?(?:[\w-]+\.)?instagram\.com\/@?([A-Za-z0-9._]{1,30})(?:[/?#]|$)/i)?.[1];
    const bare = target.match(/^@?([A-Za-z0-9._]{1,30})$/)?.[1];
    return url ?? bare;
};

const reserved = new Set(['p', 'reel', 'reels', 'tv', 'explore', 'accounts', 'direct', 'stories', 'about', 'legal']);

/** The answer of get_frx_prompt as the gateway's answer: the next question, or the end. */
export const parseFrx = (data: any, kind: Kind, object: string): ReportAnswer => {
    const response = data?.response;
    if (!response || typeof response !== 'object') {
        throw new HttpError(502, 'Instagram did not answer the report step.');
    }
    if (response.report_info?.submitted === '1' || response.done_button_label) {
        const message = [textOf(response.subtitle), textOf(response.follow_up_actions_title)].filter(Boolean).join(' ');
        return { done: true, ...(message && { message }) };
    }
    if (response.enabled === false) {
        throw new HttpError(422, 'Instagram does not take a report for this target.');
    }
    const tags: any[] = Array.isArray(response.report_tags) ? response.report_tags : [];
    if (tags.length === 0 || typeof response.context !== 'string') {
        throw new HttpError(502, 'Instagram answered a report screen this gateway does not know.');
    }
    let screen = 'frx';
    try {
        screen = JSON.parse(response.frx_context ?? '{}').screen_type ?? screen;
    } catch {
        // the context is only used for the name of the screen
    }
    const step: ReportStep = {
        id: String(screen),
        type: 'single',
        title: textOf(response.title),
        subtitle: textOf(response.subtitle),
        options: tags.map((t) => ({ id: String(t.tag_type), label: textOf(t.title) ?? String(t.tag_type), ...(textOf(t.subtitle) && { description: textOf(t.subtitle) }) })),
    };
    return { state: encodeState({ p: 'instagram', c: response.context, k: kind, o: object } satisfies State), step };
};

const frxCall = async (tokens: MetaTokens, kind: Kind, object: string, extra: Record<string, string>): Promise<any> => {
    const post = kind === 'post';
    const response = await request(`${instagramSite.base}${frxPath}`, {
        method: 'POST',
        mode: 'xhr',
        retries: 0,
        headers: metaHeaders(instagramSite, tokens, { 'x-ig-d': 'www', 'x-requested-with': 'XMLHttpRequest' }),
        body: new URLSearchParams({
            container_module: post ? 'postPage' : 'profilePage',
            entry_point: '1',
            location: post ? '6' : '2',
            object_id: object,
            object_type: post ? '1' : '5',
            ...extra,
            logging_extra: JSON.stringify({ navigation_chain: post ? 'PolarisDesktopPostRoot:postPage:1:via_cold_start' : 'PolarisProfilePostsTabRoot:profilePage:1:via_cold_start' }),
            ...(tokens.dtsg && { jazoest: jazoestOf(tokens.dtsg), fb_dtsg: tokens.dtsg }),
        }),
    });
    const text = await response.text();
    let data: any;
    try {
        data = JSON.parse(text.replace(/^for \(;;\);/, ''));
    } catch {
        throw mapMetaError(instagramSite, response.status === 200 ? 401 : response.status, 'the answer is not JSON');
    }
    if (!response.ok || data?.status === 'fail') {
        throw mapMetaError(instagramSite, response.status, String(data?.message ?? `HTTP ${response.status}`));
    }
    return data;
};

/** The numeric id of an account, from its profile page (the same place the read routes take it from). */
export const profileIdOf = (html: string): string | undefined => html.match(/"profile_id":"(\d+)"/)?.[1];

const userIdOf = async (tokens: MetaTokens, username: string): Promise<string> => {
    const response = await request(`${instagramSite.base}/${encodeURIComponent(username)}/`, { headers: { cookie: tokens.cookie }, retries: 0 });
    if (new URL(response.url || instagramSite.base).pathname.startsWith('/accounts/login')) {
        throw mapMetaError(instagramSite, 401, 'login required');
    }
    const id = profileIdOf(await response.text());
    if (!id) {
        throw notFound(`Account ${username} not found.`);
    }
    return id;
};

export const startReportInstagram = async (input: ReportStart): Promise<ReportAnswer> => {
    const tokens = await openMeta(instagramSite, requireMetaCookie(instagramSite));
    const kind = kindOf(input.target, input.kind);
    let object: string;
    if (kind === 'post') {
        object = instagramMediaId(input.target);
    } else {
        const username = usernameOf(input.target);
        if (!username || reserved.has(username.toLowerCase())) {
            throw badRequest(`"${input.target}" is not an Instagram account (@name or profile URL).`);
        }
        object = await userIdOf(tokens, username);
    }
    return parseFrx(await frxCall(tokens, kind, object, { frx_prompt_request_type: '1' }), kind, object);
};

export const nextReportInstagram = async (next: ReportNext): Promise<ReportAnswer> => {
    const state = decodeState<State>(next.state, 'instagram');
    if (next.choices.length !== 1) {
        throw badRequest('Pick exactly one option in "choices".');
    }
    const tokens = await openMeta(instagramSite, requireMetaCookie(instagramSite));
    const data = await frxCall(tokens, state.k, state.o, { frx_prompt_request_type: '2', context: state.c, selected_tag_types: JSON.stringify(next.choices) });
    return parseFrx(data, state.k, state.o);
};
