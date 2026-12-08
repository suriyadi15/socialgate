// Report a post or an account on Threads, through the web app's own report flow ("IXT/FRX", served as Bloks screens).
// Start: `ig.ixt.triggers.bottom_sheet.ig_content` answers the first screen. Each choice is `frx_tag_selection_screen` with the
// tags chosen so far; a last-level tag submits the report and the answer is the "Thanks for your feedback" screen.
// Bloks is a server-driven UI: the options are read out of the screen's payload, the same way the page itself shows them.
import { badRequest, HttpError, notFound } from '../errors';
import { request } from '../http';
import { decodeState, encodeState } from '../report';
import type { ReportAnswer, ReportNext, ReportStart, ReportStep } from '../report';
import { mapMetaError } from './meta-web';
import { base, headersOf, requireCookie, threadsTargetId, webTokens } from './threads-post';

type Kind = 'post' | 'account';
/** [id, label, index in `s`, the tags to send] */
type Option = [string, string, number, string[]];
type State = { p: 'threads'; k: Kind; s: string[]; o: Option[] };
type Tokens = Awaited<ReturnType<typeof webTokens>>;

const triggerApp = 'com.bloks.www.ig.ixt.triggers.bottom_sheet.ig_content';
const tagApp = 'com.bloks.www.instagram_bloks_bottom_sheet.ixt.screen.frx_tag_selection_screen';

export const kindOf = (target: string, kind?: Kind): Kind => kind ?? (/\/(?:post|t)\/[\w-]+/.test(target) || /\/share\/[\w-]+/.test(target) || /^\d{10,}$/.test(target) ? 'post' : 'account');

export const usernameOf = (target: string): string | undefined => {
    const url = target.match(/^(?:https?:\/\/)?(?:www\.)?threads\.(?:com|net)\/@([A-Za-z0-9._]{1,30})(?:[/?#]|$)/i)?.[1];
    return url ?? target.match(/^@?([A-Za-z0-9._]{1,30})$/)?.[1];
};

/** Each option's click handler holds the state it needs and the whole `tags` path to send (the newest tag first). */
const handler = /[\\"]+(QVR[\w-]{100,}=*)[\\"]+\s*36707139\s*\(eud\s*\d+\)\)\)\s*\(f4i\s*\(dkc\s*[\\"]+tags[\\"]+\)\s*\(dkc\s*\(dkc((?:\s*[\\"]+[\w-]+[\\"]+)+)\s*\)\)\)/g;

const unescape = (label: string): string => JSON.parse(`"${label}"`);

/** Options of a screen, read out of its payload, and the state for the next call. */
export const parseScreen = (text: string, kind: Kind): ReportAnswer => {
    const heading = /\\u341b":\{"&":"([^"]{2,200})"/.exec(text)?.[1];
    const labels = [...text.matchAll(/\\u3417":\{"\)":"([^"]{2,200})"/g)];
    const states: string[] = [];
    const options: Option[] = [];
    for (const match of text.matchAll(handler)) {
        const tags = [...match[2].matchAll(/[\w-]+/g)].map((m) => m[0]);
        const id = tags[0];
        if (options.some((o) => o[0] === id)) {
            continue;
        }
        let at = states.indexOf(match[1]);
        if (at < 0) {
            at = states.push(match[1]) - 1;
        }
        // the label sits after the `tag_type` of this option
        const marker = new RegExp(`tag_type[\\\\"]+:[\\\\"]+${id}[\\\\"]`).exec(text.slice(match.index ?? 0));
        const from = (match.index ?? 0) + (marker?.index ?? 0);
        const label = labels.find((l) => (l.index ?? 0) > from);
        options.push([id, label ? unescape(label[1]) : id, at, tags]);
    }
    if (options.length === 0 && /frx_post_report_process_timeline/.test(text)) {
        // the last screen ("Thanks for your feedback"): the start screens only name the feedback flag
        return { done: true, ...(heading && { message: unescape(heading) }) };
    }
    if (options.length === 0) {
        throw new HttpError(502, 'Threads answered a report screen this gateway does not know.');
    }
    const first = heading ?? labels.at(0)?.[1];
    const title = first && !options.some((o) => o[1] === unescape(first)) ? unescape(first) : undefined;
    const step: ReportStep = { id: 'frx_tag_selection_screen', type: 'single', title, options: options.map((o) => ({ id: o[0], label: o[1] })) };
    return { state: encodeState({ p: 'threads', k: kind, s: states, o: options } satisfies State), step };
};

const bloks = async (tokens: Tokens, app: string, type: 'app' | 'action', params: unknown): Promise<string> => {
    if (!tokens.bkv) {
        throw new HttpError(502, 'Threads page changed: the Bloks version was not found.');
    }
    const response = await request(`${base}/async/wbloks/fetch/?appid=${app}&type=${type}&__bkv=${tokens.bkv}`, {
        method: 'POST',
        mode: 'xhr',
        retries: 0,
        headers: headersOf(tokens),
        body: new URLSearchParams({
            __user: '0',
            __a: '1',
            __comet_req: '29',
            __d: 'www',
            ...(tokens.rev && { __rev: tokens.rev, __spin_r: tokens.rev, __spin_b: 'trunk' }),
            ...(tokens.dtsg && { fb_dtsg: tokens.dtsg }),
            lsd: tokens.lsd,
            params: JSON.stringify(type === 'app' ? params : { params: JSON.stringify(params) }),
        }),
    });
    const text = await response.text();
    if (!response.ok || !text.includes('"payload"')) {
        throw mapMetaError({ base, cookieName: 'INSTAGRAM_COOKIE', label: 'Threads' }, response.ok ? 401 : response.status, 'the answer is not a screen');
    }
    return text;
};

const postId = async (cookie: string, target: string): Promise<string> => {
    let url = target;
    if (/threads\.(?:com|net)\/(?:share|t)\/[\w-]+\/?(?:[?#]|$)/.test(target)) {
        // a share link only redirects to the page of the post
        url = (await request(target, { headers: { cookie }, retries: 0 })).url || target;
    }
    return threadsTargetId(url);
};

const userId = async (cookie: string, username: string): Promise<string> => {
    const response = await request(`${base}/@${encodeURIComponent(username)}`, { headers: { cookie }, retries: 0 });
    const html = await response.text();
    const id = new RegExp(`"pk":"(\\d+)","[^}]{0,300}"username":"${username.replace(/\./g, '\\.')}"`, 'i').exec(html)?.[1] ?? new RegExp(`"username":"${username.replace(/\./g, '\\.')}"[^}]{0,200}"pk":"(\\d+)"`, 'i').exec(html)?.[1] ?? /"user_id":"(\d+)"/.exec(html)?.[1];
    if (!id) {
        throw notFound(`Account ${username} not found.`);
    }
    return id;
};

export const startReportThreads = async (input: ReportStart): Promise<ReportAnswer> => {
    const cookie = requireCookie();
    const tokens = await webTokens(cookie);
    const kind = kindOf(input.target, input.kind);
    let object: string;
    if (kind === 'post') {
        object = await postId(tokens.cookie, input.target);
    } else {
        const username = usernameOf(input.target);
        if (!username) {
            throw badRequest(`"${input.target}" is not a Threads account (@name or profile URL).`);
        }
        object = await userId(tokens.cookie, username);
    }
    const text = await bloks(tokens, triggerApp, 'app', {
        entry_point: 'chevron_button',
        ig_container_module: kind === 'post' ? 'ig_text_post_permalink' : 'ig_text_feed_profile',
        ig_object_type: kind === 'post' ? 1 : 5,
        ig_object_value: object,
        location: kind === 'post' ? 'p92_post' : 'p92_user',
        logging_extra: '',
        preloading_enabled: 0,
        trigger_event_type: 'ig_report_button_clicked',
        trigger_session_id: crypto.randomUUID(),
    });
    return parseScreen(text, kind);
};

export const nextReportThreads = async (next: ReportNext): Promise<ReportAnswer> => {
    const state = decodeState<State>(next.state, 'threads');
    if (next.choices.length !== 1) {
        throw badRequest('Pick exactly one option in "choices".');
    }
    const option = state.o.find((o) => o[0] === next.choices[0]);
    if (!option) {
        throw badRequest(`"${next.choices[0]}" is not one of the options of this step.`);
    }
    const tokens = await webTokens(requireCookie());
    const text = await bloks(tokens, tagApp, 'action', {
        server_params: { show_tag_search: 0, tag_source: 'tag_selection_screen', is_bloks: 1, serialized_state: state.s[option[2]], INTERNAL__latency_qpl_marker_id: 36707139, INTERNAL__latency_qpl_instance_id: String(Math.floor(Math.random() * 1e15)) },
        client_input_params: { tags: option[3] },
    });
    return parseScreen(text, state.k);
};
