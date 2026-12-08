import { describe, expect, test } from 'bun:test';

import { createApp } from '../src/app';
import { HttpError } from '../src/errors';
import { decodeState, encodeState } from '../src/report';
import { kindOf as igKind, parseFrx, profileIdOf, usernameOf } from '../src/platforms/instagram-report';
import { kindOf as fbKind, nextReportFacebook, parseFrx as parseFb } from '../src/platforms/facebook-report';
import { kindOf as thKind, parseScreen, usernameOf as thUser } from '../src/platforms/threads-report';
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

describe('Instagram report flow', () => {
    // Shapes recorded from get_frx_prompt
    const tags = {
        context: '{"tags":["scam_fraud_or_spam"]}',
        frx_context: '{"screen_type":"frx_tag_selection_screen"}',
        enabled: true,
        title: { text: 'Report' },
        subtitle: { text: 'Which best describes the problem?' },
        report_tags: [
            { tag_type: 'misleading_annoying_or_scam-fraud_or_scam', title: { text: 'Fraud or scam' }, show_auto_report: false },
            { tag_type: 'ig_user_impersonation', title: { text: "It's pretending to be someone else" }, subtitle: { text: 'Who is this account pretending to be?' } },
        ],
        report_info: { submitted: '0' },
    };
    test('the tags become a single-choice step, the context goes in the state', () => {
        const answer = parseFrx({ response: tags, status: 'ok' }, 'post', '1844895139673656707');
        if (answer.done) {
            throw new Error('expected a step');
        }
        expect(answer.step).toEqual({
            id: 'frx_tag_selection_screen',
            type: 'single',
            title: 'Report',
            subtitle: 'Which best describes the problem?',
            options: [
                { id: 'misleading_annoying_or_scam-fraud_or_scam', label: 'Fraud or scam' },
                { id: 'ig_user_impersonation', label: "It's pretending to be someone else", description: 'Who is this account pretending to be?' },
            ],
        });
        expect(decodeState(answer.state, 'instagram')).toMatchObject({ c: tags.context, k: 'post', o: '1844895139673656707' });
    });
    test('the confirmation screen ends the report', () => {
        const done = { response: { context: '{}', done_button_label: { text: 'Done' }, subtitle: { text: 'Thanks for your feedback' }, follow_up_actions_title: { text: "You'll get a notification." }, report_info: { submitted: '1' } } };
        expect(parseFrx(done, 'post', '1')).toEqual({ done: true, message: "Thanks for your feedback You'll get a notification." });
    });
    test('a disabled target is 422, an unknown screen is 502', () => {
        expect(() => parseFrx({ response: { enabled: false } }, 'post', '1')).toThrow(HttpError);
        expect(() => parseFrx({ response: { enabled: true, report_tags: [] } }, 'post', '1')).toThrow(HttpError);
        expect(() => parseFrx({}, 'post', '1')).toThrow(HttpError);
    });
    test('kind, account name and profile id', () => {
        expect(igKind('https://www.instagram.com/p/BmaYlrYF82D/?hvrq=x')).toBe('post');
        expect(igKind('https://www.instagram.com/reel/Cabc123/')).toBe('post');
        expect(igKind('https://www.instagram.com/cinta_jokowi?cnvx=Z25')).toBe('account');
        expect(igKind('@nasa')).toBe('account');
        expect(usernameOf('https://www.instagram.com/cinta_jokowi?cnvx=Z25')).toBe('cinta_jokowi');
        expect(usernameOf('@nasa')).toBe('nasa');
        expect(profileIdOf('x"profile_id":"528817151"y')).toBe('528817151');
    });
    test('routes: 503 without a cookie, 400 on a bad body or state', async () => {
        const post = (path: string, body: string, h: Record<string, string>) => app.request(path, { method: 'POST', headers: h, body });
        const ig = { authorization: 'Bearer k', 'x-gate-config': '{"INSTAGRAM_COOKIE":"sessionid=1"}' };
        expect((await post('/instagram/report', '{"target":"@nasa"}', { authorization: 'Bearer k' })).status).toBe(503);
        expect((await post('/instagram/report', '{}', ig)).status).toBe(400);
        expect((await post('/instagram/report/next', '{"state":"nope","choices":["a"]}', ig)).status).toBe(400);
    });
});

describe('Facebook report flow', () => {
    const tag = (type: string, title: string, followup: any[] = []) => ({ type, title: { text: title }, followup: { tags: followup, title: { text: '' } } });
    const screen = {
        data: {
            ixt_content_trigger: {
                screen: {
                    view_model: {
                        __typename: 'FRXTagSelectionScreenViewModel',
                        serialized_state: 'SER',
                        context: JSON.stringify({ screen_type: 'frx_tag_selection_screen', reportable_ent_token: '115' }),
                        title: { text: 'Why are you reporting this reel?' },
                        subtitle: { text: 'Do not wait.' },
                        tags: [tag('MISLEADING', 'Scam or false', [tag('MISLEADING_SPAM', 'Spam'), tag('MISLEADING_FALSE', 'False information')]), tag('OTHER', 'Other')],
                    },
                },
            },
        },
    };

    test('the first screen becomes a step and the tree goes in the state', () => {
        const answer = parseFb(screen, 'post') as any;
        expect(answer.step).toEqual({ id: 'frx_tag_selection_screen', type: 'single', title: 'Why are you reporting this reel?', subtitle: 'Do not wait.', options: [{ id: 'MISLEADING', label: 'Scam or false' }, { id: 'OTHER', label: 'Other' }] });
        expect(decodeState(answer.state, 'facebook')).toMatchObject({ s: 'SER', k: 'post', w: [] });
    });

    test('the confirmation screen is the end', () => {
        const done = parseFb({ data: { ixt_screen_next: { view_model: { __typename: 'FRXConfirmationScreenViewModel', title: { text: 'Thanks.' } } } } }, 'post');
        expect(done).toEqual({ done: true, message: 'Thanks.' });
    });

    test('an unknown screen or an error is not taken for the end', () => {
        expect(() => parseFb({ data: { ixt_screen_next: { view_model: { __typename: 'FRXSomethingNew' } } } }, 'post')).toThrow(HttpError);
        expect(() => parseFb({ errors: [{ message: 'nope' }] }, 'post')).toThrow(HttpError);
    });

    test('going down a tag needs no call, a wrong option is 400', async () => {
        const first = parseFb(screen, 'post') as any;
        const down = (await nextReportFacebook({ state: first.state, choices: ['MISLEADING'] })) as any;
        expect(down.step.options.map((o: any) => o.id)).toEqual(['MISLEADING_SPAM', 'MISLEADING_FALSE']);
        expect(decodeState(down.state, 'facebook')).toMatchObject({ w: ['MISLEADING'] });
        await expect(nextReportFacebook({ state: first.state, choices: ['MISLEADING_SPAM'] })).rejects.toThrow(HttpError);
        await expect(nextReportFacebook({ state: first.state, choices: [] })).rejects.toThrow(HttpError);
    });

    test('kind from the shape of the target', () => {
        expect(fbKind('https://www.facebook.com/reel/1153551150767911')).toBe('post');
        expect(fbKind('https://www.facebook.com/share/r/1JUaMt5XCa/')).toBe('post');
        expect(fbKind('https://www.facebook.com/profile.php?id=61550111818023')).toBe('account');
        expect(fbKind('https://www.facebook.com/share/1NCAzjhVFR/')).toBe('account');
        expect(fbKind('61550111818023', 'account')).toBe('account');
    });

    test('503 without a credential, 400 on a bad body', async () => {
        const post = (path: string, body: string, h: Record<string, string> = headers) => app.request(path, { method: 'POST', headers: h, body });
        expect((await post('/facebook/report', '{"target":"1153551150767911"}', { authorization: 'Bearer k' })).status).toBe(503);
        expect((await post('/facebook/report', '{}')).status).toBe(400);
        expect((await post('/facebook/report/next', '{"state":"nope","choices":["a"]}')).status).toBe(400);
    });
});

describe('Threads report flow', () => {
    // a Bloks screen as the page gets it: quotes inside the expressions are escaped
    const state = (c: string) => `QVR${c.repeat(120)}=`;
    const option = (tags: string[], label: string, s: string) =>
        `...\\"${s}\\" 36707139 (eud 1819)))` +
        ` (f4i (dkc \\"tags\\") (dkc (dkc ${tags.map((t) => `\\"${t}\\"`).join(' ')})))))))) (fgy 303960177 0 \\"tag_click_0\\" (fom 13747 35 \\"{\\\\\\"tag_type\\\\\\":\\\\\\"${tags[0]}\\\\\\"}\\"))))"` +
        `,"\\u3417":{")":"${label}"}}`;
    const screen = `for (;;);{"payload":{"\\u341b":{"&":"Why are you reporting this?","*":"16sp"}}}` + option(['ig_spam_v3', 'ig_report_account'], "It's spam", state('a')) + option(['ig_report_account'], 'Report Account', state('b'));

    test('options, their tags and their states come out of the screen', () => {
        const answer = parseScreen(screen, 'post') as any;
        expect(answer.step.title).toBe('Why are you reporting this?');
        expect(answer.step.options).toEqual([
            { id: 'ig_spam_v3', label: "It's spam" },
            { id: 'ig_report_account', label: 'Report Account' },
        ]);
        const kept = decodeState<any>(answer.state, 'threads');
        expect(kept.s).toEqual([state('a'), state('b')]);
        expect(kept.o[0]).toEqual(['ig_spam_v3', "It's spam", 0, ['ig_spam_v3', 'ig_report_account']]);
    });

    test('the thank-you screen is the end, a screen with no options is not', () => {
        const done = parseScreen('{"payload":{"\\u341b":{"&":"Thanks for your feedback"}} frx_post_report_process_timeline', 'post');
        expect(done).toEqual({ done: true, message: 'Thanks for your feedback' });
        expect(() => parseScreen('{"payload":{}} frx_feedback_submitted', 'post')).toThrow(HttpError);
    });

    test('kind and username from the target', () => {
        expect(thKind('https://www.threads.com/share/Gw4IPIe2t')).toBe('post');
        expect(thKind('https://www.threads.com/@andilesprivat/post/DglQE1NI1sp')).toBe('post');
        expect(thKind('https://www.threads.com/@andilesprivat')).toBe('account');
        expect(thUser('https://www.threads.com/@andilesprivat?xmt=1')).toBe('andilesprivat');
        expect(thUser('@andilesprivat')).toBe('andilesprivat');
    });

    test('503 without a credential, 400 on a bad body', async () => {
        const post = (path: string, body: string, h: Record<string, string> = headers) => app.request(path, { method: 'POST', headers: h, body });
        expect((await post('/threads/report', '{"target":"@nasa"}', { authorization: 'Bearer k' })).status).toBe(503);
        expect((await post('/threads/report', '{}')).status).toBe(400);
        expect((await post('/threads/report/next', '{"state":"nope","choices":["a"]}')).status).toBe(400);
    });
});
