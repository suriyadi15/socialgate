// Report a post, reel or account (profile or Page) on Facebook, through the web app's own report flow ("FRX", GraphQL).
// Start: `CometIXTFacebookContentTriggerRootQuery` returns the first screen with the whole tag tree (the sub-questions are in it).
// Going down the tree needs no call. Choosing a last-level tag sends `CometFacebookIXTNextMutation` with the path of tags,
// which submits the report; Facebook answers with the next screen or a confirmation screen (the end).
import { badRequest, HttpError, notFound } from '../errors';
import { request } from '../http';
import { decodeState, encodeState } from '../report';
import type { ReportAnswer, ReportNext, ReportStart, ReportStep } from '../report';
import { facebookSite, facebookTargetId, webForm } from './facebook-post';
import { mapMetaError, metaMutation, openMeta, requireMetaCookie } from './meta-web';
import type { MetaTokens } from './meta-web';

type Kind = 'post' | 'account';
/** A tag with what follows it: [id, label, followups]. Short keys because the tree travels in `state`. */
type Node = [string, string, Node[]];
type State = { p: 'facebook'; c: string; s: string; k: Kind; t: Node[]; w: string[] };

// doc_id of the web app; they change when Facebook ships a new build
export const triggerDocId = '40633535232928880';
export const nextDocId = '40485520374425720';

const textOf = (value: any): string | undefined => (typeof value?.text === 'string' && value.text !== '' ? value.text : undefined);

export const kindOf = (target: string, kind?: Kind): Kind => {
    if (kind) {
        return kind;
    }
    try {
        const url = new URL(target);
        const path = url.pathname;
        if (/\/(?:posts|permalink|videos|reel|reels|photos?|watch)\b/.test(path) || /\/share\/(?:p|r|v)\//.test(path) || url.searchParams.has('story_fbid') || (url.searchParams.has('fbid') && path.includes('photo'))) {
            return 'post';
        }
        return 'account';
    } catch {
        return /^\d{8,}$/.test(target) || /^pfbid\w+$/.test(target) ? 'post' : 'account';
    }
};

const tagTree = (tags: any): Node[] =>
    (Array.isArray(tags) ? tags : [])
        .filter((t) => typeof t?.type === 'string')
        .map((t): Node => [t.type, textOf(t.title) ?? t.type, tagTree(t.followup?.tags)]);

const stepOf = (screen: string, title: string | undefined, subtitle: string | undefined, nodes: Node[]): ReportStep => ({
    id: screen,
    type: 'single',
    title,
    subtitle,
    options: nodes.map(([id, label]) => ({ id, label })),
});

/** The answer of a call as the gateway's answer: the next question, or the end. */
export const parseFrx = (data: any, kind: Kind): ReportAnswer => {
    const model = data?.data?.ixt_content_trigger?.screen?.view_model ?? data?.data?.ixt_screen_next?.view_model;
    if (!model || typeof model !== 'object') {
        const message = String(data?.errors?.[0]?.message ?? data?.errors?.[0]?.summary ?? '');
        throw new HttpError(message ? 422 : 502, message ? `Facebook refused the report step: ${message}` : 'Facebook did not answer the report step.');
    }
    const type = String(model.__typename ?? '');
    if (type === 'FRXConfirmationScreenViewModel') {
        const message = [textOf(model.title), textOf(model.subtitle)].filter(Boolean).join(' ');
        return { done: true, ...(message && { message }) };
    }
    if (type === 'FRXTagSelectionScreenViewModel') {
        const tree = tagTree(model.tags);
        if (tree.length === 0 || typeof model.serialized_state !== 'string' || typeof model.context !== 'string') {
            throw new HttpError(502, 'Facebook answered a report screen without options.');
        }
        let screen = 'frx_tag_selection_screen';
        try {
            screen = JSON.parse(model.context).screen_type ?? screen;
        } catch {
            // the context is only used for the name of the screen
        }
        return { state: encodeState({ p: 'facebook', c: model.context, s: model.serialized_state, k: kind, t: tree, w: [] } satisfies State), step: stepOf(String(screen), textOf(model.title), textOf(model.subtitle), tree) };
    }
    throw new HttpError(502, `Facebook answered a report screen this gateway does not know (${type || 'no type'}).`);
};

const idFromUrl = (url: URL): string | undefined => url.searchParams.get('id') ?? undefined;

/** Numeric id of a post/reel, and the place the web app reports it from. */
const postTarget = async (tokens: MetaTokens, target: string): Promise<{ id: string; entry: string; location: string }> => {
    let url = target;
    if (/facebook\.com\/share\//.test(target)) {
        // a share link only redirects to the page of the post
        url = (await request(target, { headers: { cookie: tokens.cookie }, retries: 0 })).url || target;
    }
    let id = facebookTargetId(url);
    const reel = /\/reels?\//.test(url);
    if (!/^\d+$/.test(id)) {
        const response = await request(`${facebookSite.base}/${id}`, { headers: { cookie: tokens.cookie }, retries: 0 });
        const found = /"(?:top_level_post_id|post_id)":"(\d{8,})"/.exec(await response.text())?.[1];
        if (!found) {
            throw notFound(`Post ${id} not found.`);
        }
        id = found;
    }
    return { id, entry: 'CHEVRON_BUTTON', location: reel ? 'FB_REELS' : 'FEED' };
};

/** Numeric id of a profile or Page: `profile.php?id=`, a bare id, or the page behind a vanity name or a share link. */
const accountId = async (tokens: MetaTokens, target: string): Promise<string> => {
    if (/^\d{8,}$/.test(target)) {
        return target;
    }
    let url: URL;
    try {
        url = new URL(/^(?:https?:)?\/\//.test(target) ? target : `${facebookSite.base}/${target.replace(/^@/, '')}`);
    } catch {
        throw badRequest(`"${target}" is not a Facebook account (id, name or profile URL).`);
    }
    if (!(url.hostname === 'facebook.com' || url.hostname.endsWith('.facebook.com') || url.hostname === 'fb.com')) {
        throw badRequest(`"${target}" is not a Facebook account (id, name or profile URL).`);
    }
    const direct = url.pathname === '/profile.php' ? idFromUrl(url) : undefined;
    if (direct && /^\d+$/.test(direct)) {
        return direct;
    }
    const response = await request(url.toString(), { headers: { cookie: tokens.cookie }, retries: 0 });
    const landed = new URL(response.url || url.toString());
    const viaUrl = landed.pathname === '/profile.php' ? idFromUrl(landed) : undefined;
    if (viaUrl && /^\d+$/.test(viaUrl)) {
        return viaUrl;
    }
    const id = /"(?:userID|pageID|profile_id)":"(\d{8,})"/.exec(await response.text())?.[1];
    if (!id) {
        throw notFound(`Account ${target} not found.`);
    }
    return id;
};

const call = async (tokens: MetaTokens, actor: string, name: string, docId: string, variables: unknown): Promise<any> => {
    const { status, body } = await metaMutation(facebookSite, tokens, name, docId, variables, '/api/graphql/', webForm(actor, tokens));
    if (!body?.data && body?.errors) {
        throw mapMetaError(facebookSite, status, String(body.errors[0]?.message ?? `HTTP ${status}`));
    }
    return body;
};

const actorOf = (cookie: string): string => {
    const actor = /(?:^|;\s*)c_user=(\d+)/.exec(cookie)?.[1];
    if (!actor) {
        throw badRequest('FACEBOOK_COOKIE must contain c_user.');
    }
    return actor;
};

export const startReportFacebook = async (input: ReportStart): Promise<ReportAnswer> => {
    const cookie = requireMetaCookie(facebookSite);
    const actor = actorOf(cookie);
    const tokens = await openMeta(facebookSite, cookie);
    const kind = kindOf(input.target, input.kind);
    const place = kind === 'post' ? await postTarget(tokens, input.target) : { id: await accountId(tokens, input.target), entry: 'PROFILE_REPORT_BUTTON', location: 'PROFILE_SOMEONE_ELSE' };
    const body = await call(tokens, actor, 'CometIXTFacebookContentTriggerRootQuery', triggerDocId, {
        input: { content_id: place.id, entry_point: place.entry, location: place.location, trigger_event_type: 'REPORT_BUTTON_CLICKED', additional_data: '', nt_context: null, trigger_session_id: crypto.randomUUID() },
        scale: 1,
    });
    return parseFrx(body, kind);
};

export const nextReportFacebook = async (next: ReportNext): Promise<ReportAnswer> => {
    const state = decodeState<State>(next.state, 'facebook');
    if (next.choices.length !== 1) {
        throw badRequest('Pick exactly one option in "choices".');
    }
    // the options of the current level: the tree below the tags already chosen
    let level = state.t;
    for (const id of state.w) {
        level = level.find((n) => n[0] === id)?.[2] ?? [];
    }
    const chosen = level.find((n) => n[0] === next.choices[0]);
    if (!chosen) {
        throw badRequest(`"${next.choices[0]}" is not one of the options of this step.`);
    }
    const path = [...state.w, chosen[0]];
    if (chosen[2].length > 0) {
        // a question under the tag: no call, the answer is in the tree
        return { state: encodeState({ ...state, w: path } satisfies State), step: stepOf('frx_tag_selection_screen', chosen[1], undefined, chosen[2]) };
    }
    const cookie = requireMetaCookie(facebookSite);
    const actor = actorOf(cookie);
    const tokens = await openMeta(facebookSite, cookie);
    const body = await call(tokens, actor, 'CometFacebookIXTNextMutation', nextDocId, {
        input: { frx_tag_selection_screen: { context: state.c, serialized_state: state.s, show_tag_search: false, tag_node_ids: [], tags: path }, actor_id: actor, client_mutation_id: '1' },
        scale: 1,
    });
    return parseFrx(body, state.k);
};
