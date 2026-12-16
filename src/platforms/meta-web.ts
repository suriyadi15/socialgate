// Pembantu bersama untuk web app Meta (Instagram, Facebook): token halaman + pemanggil GraphQL.
import { getEnv, recordSession } from '../context';
import { HttpError, needsCredential } from '../errors';
import { request } from '../http';
import { diagnosed, secretsOf } from '../publish';

export type MetaSite = { base: string; cookieName: 'INSTAGRAM_COOKIE' | 'FACEBOOK_COOKIE'; appId?: string; label: string };
export type MetaTokens = { cookie: string; csrf?: string; lsd: string; dtsg?: string; actor?: string; rev?: string; hsi?: string };

const cookieValue = (cookie: string, name: string) => new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(cookie)?.[1];

/** `jazoest` Meta = "2" + jumlah kode karakter token. Murni. */
export const jazoestOf = (token: string): string => `2${[...token].reduce((sum, c) => sum + c.charCodeAt(0), 0)}`;

/** Gabungkan Set-Cookie ke string cookie yang ada. Murni. */
export const mergeCookies = (cookie: string, setCookies: string[]): string => {
    let next = cookie;
    for (const set of setCookies) {
        const [pair] = set.split(';');
        const at = pair.indexOf('=');
        const name = pair.slice(0, at);
        const value = pair.slice(at + 1);
        if (!name || !value || value === 'deleted') {
            continue;
        }
        const pattern = new RegExp(`(^|;\\s*)${name}=[^;]*`);
        next = pattern.test(next) ? next.replace(pattern, `$1${name}=${value}`) : `${next}; ${name}=${value}`;
    }
    return next;
};

export const tokensFromHtml = (html: string) => ({
    lsd: /"LSD",\[\],\{"token":"([^"]+)"/.exec(html)?.[1],
    dtsg: /"DTSGInitialData",\[\],\{"token":"([^"]+)"/.exec(html)?.[1],
    actor: /"actorID":"(\d+)"/.exec(html)?.[1] ?? /"ACCOUNT_ID":"(\d+)"/.exec(html)?.[1],
    rev: /"client_revision":(\d+)/.exec(html)?.[1],
    hsi: /"hsi":"(\d+)"/.exec(html)?.[1],
});

export const requireMetaCookie = (site: MetaSite): string => {
    const cookie = getEnv(site.cookieName);
    if (!cookie) {
        throw needsCredential(`${site.label} posting needs ${site.cookieName}.`);
    }
    return cookie;
};

/** Muat beranda: csrftoken, lsd, fb_dtsg, id aktor. Cookie yang diperbarui dicatat ke X-Gate-Session. */
export const openMeta = async (site: MetaSite, cookie: string, headers: Record<string, string> = {}): Promise<MetaTokens> => {
    const response = await request(`${site.base}/`, { headers: { ...headers, cookie } });
    const path = new URL(response.url || site.base).pathname;
    if (response.status === 401 || response.status === 403 || /^\/(accounts\/login|login|checkpoint)/.test(path)) {
        throw needsCredential(`${site.label} refused ${site.cookieName}, it is expired or blocked.`);
    }
    const html = await response.text();
    const next = mergeCookies(cookie, response.headers.getSetCookie());
    const { lsd, dtsg, actor, rev, hsi } = tokensFromHtml(html);
    const csrf = cookieValue(next, 'csrftoken') ?? /"csrf_token":"([A-Za-z0-9]+)"/.exec(html)?.[1];
    // The signed-out facebook.com page also has an lsd token; it has no fb_dtsg and says user 0
    if (site.cookieName === 'FACEBOOK_COOKIE' && !dtsg) {
        if (/"USER_ID":"0"/.test(html)) {
            throw needsCredential(`${site.label} served the signed-out page: ${site.cookieName} is expired, blocked or refused from this proxy.`);
        }
        throw new HttpError(502, `${site.label} page changed: fb_dtsg not found.`);
    }
    if (!lsd) {
        throw new HttpError(502, `${site.label} page changed: lsd token not found.`);
    }
    if (next !== cookie) {
        recordSession({ [site.cookieName]: next });
    }
    return { cookie: next, csrf, lsd, dtsg, actor, rev, hsi };
};

export const metaHeaders = (site: MetaSite, t: MetaTokens, extra: Record<string, string> = {}): Record<string, string> => ({
    accept: '*/*',
    'content-type': 'application/x-www-form-urlencoded',
    origin: site.base,
    referer: `${site.base}/`,
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
    'x-asbd-id': '359341',
    'x-fb-lsd': t.lsd,
    ...(t.csrf && { 'x-csrftoken': t.csrf }),
    ...(site.appId && { 'x-ig-app-id': site.appId }),
    cookie: t.cookie,
    ...extra,
});

/** Envelope `{"error":1357001}` ("Log in to continue", HTTP 200): the request was not signed in, so nothing ran. */
export const assertSignedIn = (site: MetaSite, body: any): void => {
    if (body?.error === 1357001) {
        throw needsCredential(`${site.label} says the request is not signed in (error 1357001): ${site.cookieName} is expired, blocked or refused from this proxy.`);
    }
};

/** Mutation GraphQL web (satu kali kirim, tanpa retry: pengulangan bisa menggandakan). */
export const metaMutation = async (site: MetaSite, t: MetaTokens, name: string, docId: string, variables: unknown, path = '/api/graphql', form: Record<string, string> = {}): Promise<any> => {
    const response = await request(`${site.base}${path}`, {
        method: 'POST',
        mode: 'xhr',
        retries: 0,
        headers: metaHeaders(site, t, { 'x-fb-friendly-name': name }),
        body: new URLSearchParams({
            ...form,
            lsd: t.lsd,
            ...(t.dtsg && { fb_dtsg: t.dtsg }),
            fb_api_caller_class: 'RelayModern',
            fb_api_req_friendly_name: name,
            variables: JSON.stringify(variables),
            server_timestamps: 'true',
            doc_id: docId,
        }),
    });
    const text = await response.text();
    const secrets = secretsOf(t.cookie, t.lsd, t.dtsg, t.csrf);
    // A 5xx error page says nothing about the session, and the action may have run: only a page below 500 is a login wall
    if (text.startsWith('<') && response.status < 500) {
        throw diagnosed(needsCredential(`${site.label} refused ${site.cookieName}, it is expired or blocked.`), response, text, secrets);
    }
    let body: any;
    try {
        body = JSON.parse(text.replace(/^for \(;;\);/, ''));
    } catch {
        throw diagnosed(new HttpError(502, `${site.label} returned an unreadable answer.`), response, text, secrets);
    }
    assertSignedIn(site, body);
    return { status: response.status, body };
};

/** Petakan kegagalan Meta ke status HTTP yang sama dengan X. */
export const mapMetaError = (site: MetaSite, status: number, message: string): HttpError => {
    if (status === 401 || status === 403 || /login_required|checkpoint|not logged in|session/i.test(message)) {
        return needsCredential(`${site.label} refused the session: ${message}`);
    }
    if (status === 429 || /rate|limit|too many|wait a few minutes/i.test(message)) {
        return new HttpError(429, `${site.label} rate limit: ${message}`);
    }
    if (status === 404 || /not found|unavailable|does not exist/i.test(message)) {
        return new HttpError(404, `${site.label} target not found: ${message}`);
    }
    if (/duplicate|already/i.test(message)) {
        return new HttpError(409, `${site.label} duplicate: ${message}`);
    }
    if (/spam|automated|restrict|blocked|feedback_required|challenge|suspicious|not allowed|disabled/i.test(message)) {
        return new HttpError(422, `${site.label} refused the action: ${message}`);
    }
    return new HttpError(status >= 400 && status < 500 ? 400 : 502, `${site.label} action failed: ${message}`);
};
