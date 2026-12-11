import { getEnv } from './context';
import { badRequest, HttpError, needsCredential, notFound } from './errors';
import { assertTunnelOpened, fetchProxy, proxyErrorMessage } from './socks';

const defaultUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36';

// Several platforms (Threads, Instagram) only serve the full page to requests that look like a browser navigation
const browserHeaders: Record<string, string> = {
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
    'accept-language': 'en-US,en;q=0.9',
    'sec-ch-ua': '"Not;A=Brand";v="99", "Google Chrome";v="139", "Chromium";v="139"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-dest': 'document',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-site': 'none',
    'sec-fetch-user': '?1',
    'upgrade-insecure-requests': '1',
};

/**
 * Client hints that agree with the user agent: a Chromium UA gets its own major version and platform, anything else
 * (Firefox, Safari) sends none, as those browsers do. A fixed `sec-ch-ua` next to a different UA is a bot tell.
 */
export const clientHints = (ua: string): Record<string, string> => {
    const major = ua.match(/\b(?:Chrome|Chromium)\/(\d+)/)?.[1];
    if (!major || /Firefox\//.test(ua)) {
        return {};
    }
    const brand = /\bEdg\//.test(ua) ? `"Microsoft Edge";v="${major}"` : `"Google Chrome";v="${major}"`;
    const mobile = /Mobile|Android|iPhone/.test(ua);
    const platform = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : 'Unknown';
    return { 'sec-ch-ua': `"Not;A=Brand";v="99", ${brand}, "Chromium";v="${major}"`, 'sec-ch-ua-mobile': mobile ? '?1' : '?0', 'sec-ch-ua-platform': `"${platform}"` };
};

const isXHost = (url: string) => {
    const host = new URL(url).hostname;
    return host === 'x.com' || host.endsWith('.x.com') || host === 'twitter.com' || host.endsWith('.twitter.com');
};

export type FetchOptions = {
    /** `xhr` = the calls of the web app itself (no navigation headers); the default `navigate` looks like opening a page. */
    mode?: 'navigate' | 'xhr';
    method?: string;
    headers?: Record<string, string>;
    body?: string | URLSearchParams | FormData | Uint8Array;
    json?: unknown;
    /** Seconds. */
    timeout?: number;
    retries?: number;
    redirect?: 'follow' | 'manual';
    /** Go out without PROXY_URI. Only for the operator's own hosts (media), never for a platform. */
    direct?: boolean;
};

// Domains whose hosts share one session cookie. fetch() drops `Cookie` on any redirect to another host (www.facebook.com
// answers 302 to web.facebook.com), which turns a signed-in request into a signed-out one.
const cookieSites = ['facebook.com', 'instagram.com', 'threads.com', 'threads.net', 'x.com', 'twitter.com', 'tiktok.com', 'youtube.com'];
const siteOf = (url: URL) => cookieSites.find((site) => url.hostname === site || url.hostname.endsWith(`.${site}`));

/** A GET with a cookie: redirects are followed here, keeping it between hosts of one platform and dropping it anywhere else. */
const fetchKeepingCookie = async (url: string, init: RequestInit & { headers: Record<string, string>; proxy?: string }, proxy: string | undefined): Promise<Response> => {
    const headers = { ...init.headers };
    let current = new URL(url);
    for (let hop = 0; ; hop++) {
        // eslint-disable-next-line no-await-in-loop
        const response = await fetch(current.toString(), { ...init, headers, redirect: 'manual' } as RequestInit);
        assertTunnelOpened(current.toString(), response, proxy);
        const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
        if (!location || hop === 10) {
            return response;
        }
        const next = new URL(location, current);
        const sameSite = next.host === current.host || (siteOf(next) !== undefined && siteOf(next) === siteOf(current));
        if (!sameSite || (current.protocol === 'https:' && next.protocol !== 'https:')) {
            delete headers.cookie;
        }
        // eslint-disable-next-line no-await-in-loop
        await response.body?.cancel();
        current = next;
    }
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Sends a request through the proxy of the running request (PROXY_URI), retrying network errors and 5xx. */
export const request = async (url: string, options: FetchOptions = {}): Promise<Response> => {
    // The account brings its own user agent (the browser its cookies came from); the hints must agree with it
    const ua = (isXHost(url) && getEnv('TWITTER_USER_AGENT')) || defaultUa;
    const base = options.mode === 'xhr' ? { 'accept-language': browserHeaders['accept-language'], ...clientHints(ua) } : { ...browserHeaders, ...clientHints(ua) };
    if (ua !== defaultUa && options.mode !== 'xhr' && Object.keys(clientHints(ua)).length === 0) {
        for (const name of ['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform']) {
            delete (base as Record<string, string>)[name];
        }
    }
    const headers: Record<string, string> = { 'user-agent': ua, ...base, ...options.headers };
    let body = options.body;
    if (options.json !== undefined) {
        body = JSON.stringify(options.json);
        headers['content-type'] ??= 'application/json';
    }
    // Callers that write (posting) pass retries: 0, a repeated POST could publish twice
    const retries = options.retries ?? 2;
    const method = options.method ?? (body === undefined ? 'GET' : 'POST');
    const proxy = options.direct ? undefined : getEnv('PROXY_URI');
    let lastError: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            // eslint-disable-next-line no-await-in-loop
            const init = {
                method,
                headers,
                body: body as BodyInit | undefined,
                redirect: options.redirect ?? 'follow',
                signal: AbortSignal.timeout((options.timeout ?? 30) * 1000),
                // Bun's own option, undici dispatchers are ignored by Bun; a SOCKS proxy goes through the local bridge
                proxy: await fetchProxy(proxy),
            };
            const response = headers.cookie && method === 'GET' && init.redirect === 'follow' ? await fetchKeepingCookie(url, init, proxy) : await fetch(url, init as RequestInit);
            assertTunnelOpened(url, response, proxy);
            if (response.status >= 500 && attempt < retries) {
                lastError = new Error(`${response.status} from ${new URL(url).host}`);
                // eslint-disable-next-line no-await-in-loop
                await sleep(300 * (attempt + 1));
                continue;
            }
            return response;
        } catch (error) {
            lastError = error;
            if (attempt < retries) {
                // eslint-disable-next-line no-await-in-loop
                await sleep(300 * (attempt + 1));
            }
        }
    }
    const failed = new HttpError(502, `Request to ${new URL(url).host} failed: ${proxyErrorMessage(lastError, proxy)}`);
    // With one attempt, a refused tunnel proves nothing reached the destination
    failed.notSent = retries === 0 && method !== 'GET' && (lastError as { code?: string })?.code === 'ERR_PROXY_TUNNEL';
    throw failed;
};

/**
 * Like `request`, but follows redirects only while they stay on hosts `allowed` accepts (at most 5 hops). A redirect to any
 * other host is refused (400), so a caller-supplied URL can never make the service fetch a foreign host. `response.url`
 * of the answer is the final URL.
 */
export const requestWithin = async (url: string, allowed: (host: string) => boolean, options: Omit<FetchOptions, 'redirect'> = {}): Promise<{ response: Response; url: string }> => {
    let current = url;
    for (let hop = 0; hop <= 5; hop++) {
        const target = new URL(current);
        if (target.protocol !== 'https:' || !allowed(target.hostname.toLowerCase())) {
            throw badRequest(`Refusing to fetch ${target.protocol === 'https:' ? target.hostname : current.split(':', 1)[0]}: not a host of this platform.`);
        }
        // eslint-disable-next-line no-await-in-loop
        const response = await request(current, { ...options, redirect: 'manual' });
        const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
        if (!location) {
            return { response, url: current };
        }
        // eslint-disable-next-line no-await-in-loop
        await response.body?.cancel();
        current = new URL(location, current).toString();
    }
    throw new HttpError(502, `Too many redirects from ${new URL(url).host}.`);
};

/** Turns a failed response into an error without echoing request headers or credentials. */
export const assertOk = (response: Response, what: string): Response => {
    if (response.ok) {
        return response;
    }
    if (response.status === 401 || response.status === 403) {
        throw needsCredential(`${what}: ${response.status}, the credential is missing, expired or blocked.`);
    }
    if (response.status === 404) {
        throw notFound(`${what}: not found.`);
    }
    throw new HttpError(502, `${what}: upstream answered ${response.status}.`);
};

export const getText = async (url: string, options?: FetchOptions) => (assertOk(await request(url, options), new URL(url).host)).text();
export const getJson = async <T = any>(url: string, options?: FetchOptions) => (assertOk(await request(url, options), new URL(url).host)).json() as Promise<T>;

/** A fetch for libraries that bring their own request logic, it follows the proxy of the running request. */
export const proxiedFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    const proxy = getEnv('PROXY_URI');
    try {
        const response = await fetch(url, { method: input instanceof Request ? input.method : undefined, ...init, proxy: await fetchProxy(proxy) } as RequestInit);
        assertTunnelOpened(url, response, proxy);
        return response;
    } catch (error) {
        // The library shows this error to its caller: keep the proxy credentials out of it
        if (error instanceof Error) {
            error.message = proxyErrorMessage(error, proxy);
        }
        throw error;
    }
};
