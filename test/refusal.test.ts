import { describe, expect, test } from 'bun:test';

import { refusalMessage } from '../src/platforms/twitter';

const refused = (body: string, status = 403) => new Response(body, { status, headers: { 'content-type': 'application/json' } });

describe('why X refuses a session', () => {
    test('code 64: the account is suspended, said so', async () => {
        const message = await refusalMessage(refused('{"errors":[{"message":"Your account is suspended and is not permitted to access this feature.","code":64}]}'));
        expect(message).toMatch(/suspended the account \(code 64\)/);
        expect(message).not.toMatch(/expired/);
    });
    test('code 326: the account is locked, said so', async () => {
        expect(await refusalMessage(refused('{"errors":[{"message":"To protect our users, this account is temporarily locked","code":326}]}'))).toMatch(/locked the account \(code 326\)/);
    });
    test('other codes, no code and a body that is not JSON keep the generic message', async () => {
        const generic = /expired, locked or blocked/;
        expect(await refusalMessage(refused('{"errors":[{"message":"Could not authenticate you","code":32}]}', 401))).toMatch(generic);
        expect(await refusalMessage(refused('{}'))).toMatch(generic);
        expect(await refusalMessage(refused('<html>Forbidden</html>'))).toMatch(generic);
        expect(await refusalMessage(new Response('', { status: 401 }))).toMatch(generic);
    });
    test('the response stays readable for the caller (the body is cloned, not consumed)', async () => {
        const response = refused('{"errors":[{"code":64}]}');
        await refusalMessage(response);
        expect(await response.text()).toContain('64');
    });
});
