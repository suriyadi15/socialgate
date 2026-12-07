// Report a tweet or an account on X, through the web app's own report flow (`/1.1/report/flow.json`).
// The flow is led by X: every answer holds the next screen and a signed `flow_token`, which travels in the caller's `state`.
// Careful: on X a single category choice (Spam, Hate/Abuse, ...) can already submit the report.
import { badRequest, HttpError, notFound } from '../errors';
import { decodeState, encodeState } from '../report';
import type { ReportAnswer, ReportNext, ReportStart, ReportStep } from '../report';
import { getTweetDetail, requireCredential, twitterGet } from './twitter';
import { tweetIdOf, twitterCall } from './twitter-post';

const flowUrl = 'https://api.x.com/1.1/report/flow.json';
const webClientId = '3033300';

// Which subtasks this client understands, the same list the web app sends
const subtaskVersions = {
    action_list: 2, app_locale_update: 1, choice_selection: 3, cta: 7, end_flow: 1, enter_text: 5, generic_urt: 3, in_app_notification: 1,
    menu_dialog: 1, open_link: 1, settings_list: 7, standard: 1, tweet_selection_urt: 1, wait_spinner: 3, web_modal: 1,
};

type State = { p: 'twitter'; t: string; s: string; ty: ReportStep['type']; l?: string };

const textOf = (value: any): string | undefined => (typeof value?.text === 'string' && value.text !== '' ? value.text : undefined);

/** One flow answer to the gateway's answer: the next question, or the end. */
export const parseFlow = (data: any): ReportAnswer => {
    const subtasks: any[] = Array.isArray(data?.subtasks) ? data.subtasks : [];
    const done = subtasks.find((s) => s.settings_list) ?? (subtasks.length > 0 && subtasks.every((s) => s.end_flow) ? subtasks[0] : undefined);
    if (done || subtasks.length === 0) {
        const list = done?.settings_list;
        const first = (list?.settings ?? []).find((s: any) => s.value_type === 'static_text' && s.value_data);
        const message = [textOf(list?.primary_text), textOf(first?.primary_text)].filter(Boolean).join(' ');
        return { done: true, ...(message && { message }) };
    }
    const token: unknown = data?.flow_token;
    if (typeof token !== 'string') {
        throw new HttpError(502, 'X did not return the next step of the report.');
    }
    const task = subtasks[0];
    const progress: number | undefined = task.progress_indication?.percentage_complete;
    const base = { id: String(task.subtask_id), ...(progress !== undefined && { progress }) };
    let step: ReportStep;
    if (task.choice_selection) {
        const c = task.choice_selection;
        step = {
            ...base,
            type: c.selection_type === 'multi_select' ? 'multi' : 'single',
            title: textOf(task.progress_indication?.text),
            subtitle: textOf(c.header?.secondary_text) ?? textOf(c.header?.primary_text),
            options: (c.choices ?? []).map((o: any) => ({ id: String(o.id), label: textOf(o.text) ?? String(o.id), ...(textOf(o.subtext) && { description: textOf(o.subtext) }) })),
        };
    } else if (task.enter_text) {
        const e = task.enter_text;
        step = { ...base, type: 'text', title: textOf(e.header?.primary_text), subtitle: textOf(e.header?.secondary_text) ?? textOf(e.hint_text) };
    } else {
        step = { ...base, type: 'info', title: textOf(task.progress_indication?.text) };
    }
    const link = (task.choice_selection ?? task.enter_text)?.next_link?.link_id ?? 'next_link';
    return { state: encodeState({ p: 'twitter', t: token, s: task.subtask_id, ty: step.type, l: link }), step };
};

const flowCall = async (json: unknown, start = false): Promise<any> => {
    const response = await twitterCall(start ? `${flowUrl}?flow_name=report-flow` : flowUrl, { method: 'POST', json, transactionPath: '/1.1/report/flow.json', referer: 'https://x.com/' });
    let data: any;
    try {
        data = await response.json();
    } catch {
        throw new HttpError(502, `X answered ${response.status} without JSON.`);
    }
    if (response.status === 400 || response.status === 404 || data?.status === 'error') {
        const detail = textOf(data?.errors?.[0]?.message ? { text: data.errors[0].message } : undefined);
        throw badRequest(`X refused the report step${detail ? `: ${detail}` : ''}. Start the report again if the state is old.`);
    }
    if (!response.ok) {
        throw new HttpError(502, `X answered ${response.status}.`);
    }
    return data;
};

const usernameOf = (target: string): string | undefined => {
    const url = target.match(/^(?:https?:\/\/)?(?:[\w-]+\.)?(?:x|twitter)\.com\/@?([A-Za-z0-9_]{1,15})(?:[/?#]|$)/i)?.[1];
    const bare = target.match(/^@?([A-Za-z0-9_]{1,15})$/)?.[1];
    return url ?? bare;
};

const reservedPaths = new Set(['i', 'home', 'explore', 'search', 'settings', 'messages', 'notifications', 'intent']);

export const kindOf = (target: string, kind?: 'post' | 'account'): 'post' | 'account' => kind ?? (/\/status(?:es)?\/\d+/.test(target) || /^\d{5,25}$/.test(target) ? 'post' : 'account');

export const startReportTwitter = async (input: ReportStart): Promise<ReportAnswer> => {
    requireCredential();
    const kind = kindOf(input.target, input.kind);
    let variant: Record<string, unknown>;
    if (kind === 'post') {
        const id = tweetIdOf(input.target);
        const post = await getTweetDetail(id);
        if (!post.author.id) {
            throw new HttpError(502, 'X did not tell who wrote the tweet.');
        }
        variant = { client_location: 'tweet::tweet', client_referer: `/${post.author.username ?? 'i'}/status/${id}`, is_media: post.media.length > 0, reported_tweet_id: id, reported_user_id: post.author.id, source: 'reporttweet' };
    } else {
        const username = usernameOf(input.target);
        if (!username || reservedPaths.has(username.toLowerCase())) {
            throw badRequest(`"${input.target}" is not an X account (@name or profile URL).`);
        }
        const data = await twitterGet('UserByScreenName', { screen_name: username, withSafetyModeUserFields: true });
        const id: string | undefined = data?.data?.user?.result?.rest_id;
        if (!id) {
            throw notFound(`Account @${username} not found.`);
        }
        variant = { client_location: 'profile:header:', client_referer: `/${username}`, is_media: false, reported_user_id: id, source: 'reportprofile' };
    }
    const requested = { client_app_id: webClientId, is_promoted: false, report_flow_id: crypto.randomUUID(), ...variant };
    const data = await flowCall({ input_flow_data: { requested_variant: JSON.stringify(requested), flow_context: { start_location: { location: 'unknown' } } }, subtask_versions: subtaskVersions }, true);
    return parseFlow(data);
};

/** What the caller answered, in the shape of the subtask X asked. */
export const buildSubtaskInput = (state: State, next: ReportNext): Record<string, unknown> => {
    const link = state.l ?? 'next_link';
    if (state.ty === 'single' || state.ty === 'multi') {
        if (next.choices.length === 0 || (state.ty === 'single' && next.choices.length > 1)) {
            throw badRequest(state.ty === 'single' ? 'Pick exactly one option in "choices".' : 'Pick at least one option in "choices".');
        }
        return { subtask_id: state.s, choice_selection: { link, selected_choices: next.choices } };
    }
    if (state.ty === 'text') {
        if (!next.text) {
            throw badRequest('This step needs "text".');
        }
        return { subtask_id: state.s, enter_text: { text: next.text, link } };
    }
    return { subtask_id: state.s, cta: { link } };
};

export const nextReportTwitter = async (next: ReportNext): Promise<ReportAnswer> => {
    requireCredential();
    const state = decodeState<State>(next.state, 'twitter');
    const data = await flowCall({ flow_token: state.t, subtask_inputs: [buildSubtaskInput(state, next)] });
    return parseFlow(data);
};
