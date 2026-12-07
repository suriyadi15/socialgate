import { describe, expect, test } from 'bun:test';

import { createApp } from '../src/app';
import { HttpError } from '../src/errors';
import { decodeState, encodeState } from '../src/report';
import { buildSubtaskInput, kindOf, parseFlow } from '../src/platforms/twitter-report';

const app = createApp('k');
const headers = { authorization: 'Bearer k', 'x-gate-config': '{"TWITTER_AUTH_TOKEN":"t"}' };

// Shapes recorded from the web app's report flow
const choiceAnswer = {
    flow_token: 'tok1',
    status: 'success',
    subtasks: [
        {
            subtask_id: 'single-selection',
            choice_selection: {
                selection_type: 'single_select',
                choices: [{ id: 'SpamSimpleOption', text: { text: 'Spam', entities: [] } }, { id: 'HateOrAbuseSimpleOption', text: { text: 'Hate, Abuse, or Harassment', entities: [] } }],
                next_link: { link_type: 'task', link_id: 'next_link', label: 'Next' },
                header: { primary_text: { text: '', entities: [] }, secondary_text: { text: 'Please choose the category that best describes your issue.', entities: [] } },
            },
            progress_indication: { text: { text: 'What are you reporting?', entities: [] }, percentage_complete: 33 },
        },
    ],
};
const doneAnswer = {
    flow_token: 'tok2',
    status: 'success',
    subtasks: [
        {
            subtask_id: 'completion',
            settings_list: {
                primary_text: { text: 'Thanks for helping make X better for everyone' },
                settings: [
                    { primary_text: { text: 'What’s happening now' }, value_type: 'static_text' },
                    { primary_text: { text: 'We received your report.' }, value_type: 'static_text', value_data: { static_text_data: {} } },
                ],
            },
        },
        { subtask_id: 'end-flow', end_flow: { status: 'success', end_flow_type: 'finish' } },
    ],
};

describe('X report flow', () => {
    test('a choice screen becomes a step with options and a state', () => {
        const answer = parseFlow(choiceAnswer);
        if (answer.done) {
            throw new Error('expected a step');
        }
        expect(answer.step).toEqual({
            id: 'single-selection',
            type: 'single',
            title: 'What are you reporting?',
            subtitle: 'Please choose the category that best describes your issue.',
            progress: 33,
            options: [{ id: 'SpamSimpleOption', label: 'Spam' }, { id: 'HateOrAbuseSimpleOption', label: 'Hate, Abuse, or Harassment' }],
        });
        expect(decodeState(answer.state, 'twitter')).toMatchObject({ t: 'tok1', s: 'single-selection', ty: 'single', l: 'next_link' });
    });
    test('the completion screen ends the report with its message', () => {
        expect(parseFlow(doneAnswer)).toEqual({ done: true, message: 'Thanks for helping make X better for everyone We received your report.' });
    });
    test('an answer without a token or a known screen is a 502, an empty one is the end', () => {
        expect(() => parseFlow({ subtasks: [{ subtask_id: 'x', wait_spinner: {} }] })).toThrow(HttpError);
        expect(parseFlow({ subtasks: [] })).toEqual({ done: true });
    });
    test('an unknown screen is shown as info and goes on with cta', () => {
        const answer = parseFlow({ flow_token: 't', subtasks: [{ subtask_id: 'web-modal', web_modal: {} }] });
        if (answer.done) {
            throw new Error('expected a step');
        }
        expect(answer.step.type).toBe('info');
        expect(buildSubtaskInput(decodeState(answer.state, 'twitter'), { state: answer.state, choices: [] })).toEqual({ subtask_id: 'web-modal', cta: { link: 'next_link' } });
    });
    test('the chosen option is sent in the shape X expects', () => {
        const state = { p: 'twitter' as const, t: 'tok1', s: 'single-selection', ty: 'single' as const, l: 'next_link' };
        expect(buildSubtaskInput(state, { state: '', choices: ['SpamSimpleOption'] })).toEqual({ subtask_id: 'single-selection', choice_selection: { link: 'next_link', selected_choices: ['SpamSimpleOption'] } });
        expect(() => buildSubtaskInput(state, { state: '', choices: [] })).toThrow(HttpError);
        expect(() => buildSubtaskInput(state, { state: '', choices: ['a', 'b'] })).toThrow(HttpError);
        expect(buildSubtaskInput({ ...state, ty: 'text' }, { state: '', choices: [], text: 'why' })).toEqual({ subtask_id: 'single-selection', enter_text: { text: 'why', link: 'next_link' } });
    });
    test('kind follows the target', () => {
        expect(kindOf('https://x.com/a/status/2129911220698599629?s=19')).toBe('post');
        expect(kindOf('2129911220698599629')).toBe('post');
        expect(kindOf('@jack')).toBe('account');
        expect(kindOf('https://x.com/jack')).toBe('account');
        expect(kindOf('https://x.com/jack', 'post')).toBe('post');
    });
    test('a state of another platform or a made-up one is refused', () => {
        expect(() => decodeState('###', 'twitter')).toThrow(HttpError);
        expect(() => decodeState(encodeState({ p: 'instagram' }), 'twitter')).toThrow(HttpError);
    });
});

describe('report routes', () => {
    const post = (path: string, body: string, h: Record<string, string> = headers) => app.request(path, { method: 'POST', headers: h, body });
    test('503 without a credential, 401 without the key', async () => {
        expect((await post('/twitter/report', '{"target":"@jack"}', { authorization: 'Bearer k' })).status).toBe(503);
        expect((await app.request('/twitter/report', { method: 'POST', body: '{}' })).status).toBe(401);
    });
    test('400 on a body without a target or with a bad state', async () => {
        expect((await post('/twitter/report', '{}')).status).toBe(400);
        expect((await post('/twitter/report', '{"target":"@jack","kind":"x"}')).status).toBe(400);
        expect((await post('/twitter/report/next', '{}')).status).toBe(400);
        expect((await post('/twitter/report/next', '{"state":"nope","choices":["a"]}')).status).toBe(400);
    });
});
