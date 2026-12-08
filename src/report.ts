// Shape shared by every platform's report flow. A report is a conversation the platform leads: each answer is a `step`
// (a question with options) or the end. The gateway keeps nothing: what the platform needs for the next call travels in `state`.
import { badRequest } from './errors';

export type ReportOption = { id: string; label: string; description?: string };
export type ReportStep = {
    /** Id of the platform's own screen, informative. */
    id: string;
    /** single/multi: pick `choices` from `options`; text: send `text`; info: nothing to answer here, send `choices: []` to go on. */
    type: 'single' | 'multi' | 'text' | 'info';
    title?: string;
    subtitle?: string;
    options?: ReportOption[];
    /** 0..100 */
    progress?: number;
};
export type ReportAnswer = { done?: false; state: string; step: ReportStep } | { done: true; message?: string };

export type ReportStart = { target: string; kind?: 'post' | 'account' };
export type ReportNext = { state: string; choices: string[]; text?: string };

export const encodeState = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');

export const decodeState = <T extends { p: string }>(state: string, platform: string): T => {
    let parsed: any;
    try {
        parsed = JSON.parse(Buffer.from(state, 'base64url').toString('utf8'));
    } catch {
        throw badRequest('"state" is not a state this gateway gave out.');
    }
    if (typeof parsed !== 'object' || parsed === null || parsed.p !== platform) {
        throw badRequest(`"state" does not belong to a ${platform} report.`);
    }
    return parsed as T;
};

const object = (body: unknown): Record<string, unknown> => {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        throw badRequest('The body must be a JSON object.');
    }
    return body as Record<string, unknown>;
};

export const asReportStart = (body: unknown): ReportStart => {
    const b = object(body);
    if (typeof b.target !== 'string' || !b.target.trim()) {
        throw badRequest('"target" is required: a post URL or id, or an account (@name or profile URL).');
    }
    if (b.kind !== undefined && b.kind !== 'post' && b.kind !== 'account') {
        throw badRequest('"kind" must be "post" or "account".');
    }
    return { target: b.target.trim(), kind: b.kind as ReportStart['kind'] };
};

export const asReportNext = (body: unknown): ReportNext => {
    const b = object(body);
    if (typeof b.state !== 'string' || !b.state) {
        throw badRequest('"state" is required, send the one of the last answer.');
    }
    if (b.choices !== undefined && (!Array.isArray(b.choices) || b.choices.some((c) => typeof c !== 'string'))) {
        throw badRequest('"choices" must be an array of option ids.');
    }
    if (b.text !== undefined && typeof b.text !== 'string') {
        throw badRequest('"text" must be a string.');
    }
    return { state: b.state, choices: (b.choices as string[] | undefined) ?? [], text: b.text as string | undefined };
};
