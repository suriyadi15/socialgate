# socialgate

A small stateless service for a backend of your own: it **reads** feeds (JSON Feed 1.1) of Twitter/X, Instagram, Threads, Facebook, TikTok and YouTube, **posts** to X, and **checks and renews the session** of an account.
Credentials and a proxy travel with each request, nothing is stored. It is the merge of rssgate (read) and postgate (write): both used the same cookie, so there is one session per account now. The scraping logic is ported from [RSSHub](https://github.com/DIYgod/RSSHub), see `UPSTREAM.md`.

## Run

```bash
docker run -d -p 3000:3000 -e ACCESS_KEY=change-me ghcr.io/suriyadi15/socialgate:latest
# or build it yourself: docker build -t socialgate .
# or without Docker: bun install && ACCESS_KEY=change-me bun src/index.ts
```

Image tags on `ghcr.io/suriyadi15/socialgate` (linux/amd64 only: Google Chrome has no arm64 build for Linux): `latest` is the head of `main`, `sha-<commit>` is one build, `X.Y.Z` and `X.Y` follow the git tags `vX.Y.Z`.

| Env           | Default | Meaning                                                  |
| ------------- | ------- | -------------------------------------------------------- |
| `ACCESS_KEY`  | none    | Required, the process stops without it                   |
| `PORT`        | 3000    |                                                          |
| `CACHE_TTL`   | 300     | Seconds a finished feed is kept                          |
| `CONTENT_TTL` | 3600    | Seconds details (user ids, tokens, ...) are kept         |
| `MEDIA_DIRECT_HOSTS` | | Your own media storage, comma separated `host` or `host:port`: `media.url` on these is fetched without the proxy, redirects not followed |
| `BROWSER_DRIVER` | `extension` | Browser of the password logins: `extension` (Google Chrome driven by the gateway's extension) or `cloakbrowser`, see [Browser](#browser) |
| `BROWSER_POOL` | 1 | Browsers that may run at once, for every browser feature (password logins, TikTok posting). A launch beyond that waits for a free one. A free CloakBrowser key allows one |
| `BROWSER_POOL_WAIT` | 120 | Seconds a launch waits for a free browser before `429` |
| `BROWSER_HEADED` | auto | `1`/`0` forces a headed/headless browser; by default headed when a display (`DISPLAY`/`WAYLAND_DISPLAY`) is there. x.com refuses headless browsers (403) |
| `BROWSER_PROFILE_DIR` | system temp dir | Where the throwaway browser profiles are created (each one is deleted when its browser closes) |
| `CHROME_DIR` | `~/.socialgate/chrome` | Extension driver: its signing key and packed extension. When set (Docker: `/home/bun/.chrome`), Google Chrome is also downloaded here |
| `CHROME_PATH` | | Extension driver: a Chrome binary to use instead of the downloaded one or `google-chrome-stable` |
| `CHROME_NO_SANDBOX` | | `1` starts Chrome with `--no-sandbox` (set in the Docker image) |
| `BROWSER_EXTENSION_PORT` | 17345 | Extension driver: the loopback port the extension connects to |
| `CLOAKBROWSER_LICENSE_KEY` | | `BROWSER_DRIVER=cloakbrowser` only: key for [CloakBrowser](https://github.com/CloakHQ/CloakBrowser). A free one: `bunx cloakbrowser login` |
| `CLOAKBROWSER_CACHE_DIR` | `~/.cloakbrowser` | Where the CloakBrowser binary (~200 MB) is downloaded on the first launch |
| `CLOAKBROWSER_BINARY_PATH` | | Local browser binary to run instead of the downloaded one |

The credential keys below and `PROXY_URI` may also be set as process env, they are the defaults for requests that bring none.

## Browser

The password logins and TikTok posting drive a real browser. Each launch gets a fresh profile that is deleted afterwards, so every login starts signed out. In Docker run the container with `--shm-size=1g` (compose: `shm_size: 1gb`) and set `TZ` to the timezone of the exit IP.

**`BROWSER_DRIVER=extension`** (default, and always used for TikTok posting): an ordinary Google Chrome, started as a normal process (no remote debugging port, no Playwright). The gateway's extension connects to it over a WebSocket on `127.0.0.1` and clicks and types with JavaScript events (`isTrusted` is `false`). A SOCKS or HTTP proxy with a password works. The browser's timezone is the machine's (`TZ`), not the proxy's.

- **Docker**: Chrome is downloaded from Google when the container starts (checksum verified, updated on each start) into the volume `/home/bun/.chrome`, before the server listens; the first start therefore takes a few minutes and needs access to `dl.google.com`. If it fails, the rest of the gateway still runs and the browser features answer `502`. The image holds no Chrome.
- **Without Docker** (Linux): install Google Chrome, then let the gateway register its extension. Branded Chrome only installs an extension by itself from a managed policy, which needs root once: the first login answers `502` with the `sudo` command to run (or run `bun src/chrome/install.ts`, which prints it). The policy applies to **every Chrome profile of that machine** ("Managed by your organization"); the extension stays idle outside the gateway's own windows but keeps its permissions. Delete `/etc/opt/chrome/policies/managed/socialgate.json` to remove it. A server or container is the better place.

**`BROWSER_DRIVER=cloakbrowser`** (the logins only): [CloakBrowser](https://github.com/CloakHQ/CloakBrowser), a stealth Chromium driven through Playwright. It needs `CLOAKBROWSER_LICENSE_KEY`. The browser's timezone follows the exit IP: each launch asks a public IP echo service (ipify, AWS checkip or ifconfig.me), and a GeoIP database (~70 MB) is downloaded on first use. A browser that crashes or is killed keeps a free key's only session taken for up to 4 minutes. The binary is downloaded on the first launch; keep it with a volume on `/home/bun/.cloakbrowser`. It has its [own license](https://github.com/CloakHQ/CloakBrowser/blob/main/BINARY-LICENSE.md): no redistribution, and serving third parties needs an OEM/SaaS license.

## Request

```bash
curl -H 'Authorization: Bearer change-me' \
     -H 'X-Gate-Config: {"TWITTER_COOKIE":"<cookie jar, or just auth_token=...>","PROXY_URI":"socks5h://user:pass@host:1080"}' \
     'http://localhost:3000/twitter/user/jack?limit=10'
```

- `Authorization: Bearer <ACCESS_KEY>` (or `?key=`) is required, except for `/healthz`.
- `X-Gate-Config` (`X-Rssgate-Config` and `X-Postgate-Config` still work) is a JSON object, only the credential keys of the table [below](#credentials-and-example-values) and `PROXY_URI` (`http`, `https`, `socks5`, `socks5h`) are accepted. Values are never logged or echoed.
- `limit=N` (1..100) trims the items. `Cache-Control: no-cache` skips the feed cache.
- Cache entries are keyed by the credentials of the request: data fetched with one account is never served to another account or to a request without credentials.

## Routes

Every route answers JSON Feed 1.1. `limit`, `Cache-Control: no-cache` and the credentials work the same on all of them. The query options of a route are listed in its table, for the rest of RSSHub's `:routeParams` (display tweaks such as `showAuthorInTitle`) there is no equivalent.

Feed items may carry a `_socialgate` object (every platform except the community, shows, charts, subscriptions and live-status feeds) with the structured facts of the post: `platform`, `post_id`, `type` (`post`/`reply`/`quote`/`repost`), `created_at`, `author` (`handle`, `name`, `followers`, `verified`, ...), `metrics` (`likes`, `replies`, `reposts`, `quotes`, `views`), `refs` (`reply_to`, `quoted`, `reposted`), `hashtags`, `mentions`. Missing facts are omitted. A repost is its own item (own id, time and author) that points to the original; it carries no numbers of its own. How much a platform fills depends on its feed payload: X is the fullest; Facebook gives no counters, TikTok only `views`, YouTube only exact `views` and no time (see CHANGELOG 0.11.0).

Single posts by id: see [Post details](#post-details).

Platforms: [Mastodon](#mastodon) · [Telegram](#telegram) · [X / Twitter](#x--twitter) · [Instagram](#instagram) · [Threads](#threads) · [Facebook](#facebook) · [TikTok](#tiktok) · [YouTube](#youtube)

### X / Twitter

Query options of the timeline routes: `includeReplies` (user only, default false), `includeRts` (default true), `onlyMedia` (default false).

| Route                               | Credential                                       | Query                                       | Returns                                        |
| ----------------------------------- | ------------------------------------------------ | ------------------------------------------- | ---------------------------------------------- |
| `/twitter/user/:id`                 | `TWITTER_AUTH_TOKEN`                             | `includeReplies`, `includeRts`, `onlyMedia` | Tweets of a user, `:id` is a username or `+<numeric id>` |
| `/twitter/media/:id`                | `TWITTER_AUTH_TOKEN`                             | `includeRts`, `onlyMedia`                   | Media tab of a user                            |
| `/twitter/likes/:id`                | `TWITTER_AUTH_TOKEN`                             | `includeRts`, `onlyMedia`                   | Tweets a user liked                            |
| `/twitter/home`                     | `TWITTER_AUTH_TOKEN`                             | `includeRts`, `onlyMedia`                   | "For you" timeline of the account              |
| `/twitter/home_latest`              | `TWITTER_AUTH_TOKEN`                             | `includeRts`, `onlyMedia`                   | "Following" timeline of the account            |
| `/twitter/list/:id`                 | `TWITTER_AUTH_TOKEN`                             | `includeRts`, `onlyMedia`                   | Tweets of a list                               |
| `/twitter/keyword/:keyword`         | `TWITTER_AUTH_TOKEN`                             | `includeRts`, `onlyMedia`                   | Search results (latest)                        |
| `/twitter/tweet/:id/status/:status` | `TWITTER_AUTH_TOKEN`                             |                                             | A tweet and its thread                         |
| `/twitter/spaces/:username`         | `TWITTER_AUTH_TOKEN`                             |                                             | Whether the user hosts or speaks in a live Space |
| `/twitter/trends/:woeid?`           | `TWITTER_CONSUMER_KEY` + `TWITTER_CONSUMER_SECRET` |                                           | Trends of a place, `woeid` defaults to 1 (world); needs a developer app, not the web session |

```bash
curl -H 'Authorization: Bearer replace-with-a-long-random-string' \
     -H 'X-Gate-Config: {"TWITTER_AUTH_TOKEN":"0a1b2c3d4e5f60718293a4b5c6d7e8f901234567"}' \
     'http://localhost:3000/twitter/media/jack?limit=10'
```

### Instagram

| Route                          | Credential                                          | Returns                                   |
| ------------------------------ | --------------------------------------------------- | ----------------------------------------- |
| `/instagram/user/:user`        | optional `INSTAGRAM_COOKIE` (needed for private)    | Posts of a user                           |
| `/instagram/stories/:user`     | `INSTAGRAM_COOKIE`                                  | Current stories of a user                 |
| `/instagram/highlights/:user`  | `INSTAGRAM_COOKIE`                                  | Highlighted stories of a user             |
| `/instagram/tags/:tag`         | `INSTAGRAM_COOKIE`                                  | Top posts of a hashtag, without the `#`   |
| `/instagram/comments/:id`      | `INSTAGRAM_COOKIE`                                  | Newest top-level comments of a post (shortcode, media id or URL), as replies; about 15 |

```bash
curl -H 'Authorization: Bearer replace-with-a-long-random-string' \
     -H 'X-Gate-Config: {"INSTAGRAM_COOKIE":"sessionid=12345678%3AAbCdEf%3A5; csrftoken=AbCdEfGh123"}' \
     'http://localhost:3000/instagram/stories/someuser'
```

### Threads

No credential. Query options: `replies` (user, default false), `serpType` (search, `tags` / `default` / `recent`, default `tags`).

| Route                         | Query       | Returns                          |
| ----------------------------- | ----------- | -------------------------------- |
| `/threads/:user`              | `replies`   | Threads of a user                |
| `/threads/:user/post/:id`     |             | A post and its replies           |
| `/threads/search/:keyword`    | `serpType`  | Search results                   |

```bash
curl -H 'Authorization: Bearer replace-with-a-long-random-string' 'http://localhost:3000/threads/zuck?limit=10'
```

### Facebook

| Route                  | Credential                                                        | Returns                              |
| ---------------------- | ----------------------------------------------------------------- | ------------------------------------ |
| `/facebook/page/:id`   | optional `FACEBOOK_COOKIE`                                        | Posts of a page                      |
| `/facebook/group/:id`  | optional `FACEBOOK_COOKIE` (public groups; most need it)         | Posts of a group, `:id` is a number or a group name |
| `/facebook/photos/:id` | optional `FACEBOOK_COOKIE`                                        | Photos of a page or profile          |
| `/facebook/search/:keyword` | `FACEBOOK_COOKIE`                                          | Posts matching a keyword, newest first |
| `/facebook/comments/:id`    | `FACEBOOK_COOKIE`                                          | Comments embedded in a post page (post link, percent-encoded): top-level, up to about 20, as replies |
| `/facebook/reels/:id`  | optional `FACEBOOK_COOKIE`                                        | Reels of a page or profile           |

One post is read with `/facebook/post/:id` and `/instagram/post/:id` (see Post details). A Facebook `:id` may be a percent-encoded link: `/<page>/posts/<id or pfbid>`, `permalink.php?story_fbid=&id=`, `story.php?story_fbid=&id=`, `watch?v=`, `/reel/<id>`, `/<page>/videos/<id>`, `photo?fbid=`, `/groups/<group>/posts|permalink/<id>`, `/share/p|r|v/<token>` and `fb.watch/<token>`. Any other host or link is `400` before anything is fetched, tracking parameters are dropped, and redirects are followed only while they stay on Facebook. A login wall is `503` (send the cookie).

```bash
curl -H 'Authorization: Bearer replace-with-a-long-random-string' \
     -H 'X-Gate-Config: {"FACEBOOK_COOKIE":"c_user=100012345678901; xs=12%3AAbCdEf%3A2%3A1712345678%3A-1%3A-1"}' \
     'http://localhost:3000/facebook/group/613870175328566'
```

### TikTok

Reading a user and the live status needs no credential; search, hashtag and comments need `TIKTOK_COOKIE` of a logged-in account.

| Route                     | Needs                | Returns                                                                  |
| ------------------------- | -------------------- | ------------------------------------------------------------------------ |
| `/tiktok/user/:user`      | none                 | Videos of a user                                                         |
| `/tiktok/live/:user`      | none                 | Whether the user is live; the status is part of the item id, so a change shows up as a new item |
| `/tiktok/search/:keyword` | `TIKTOK_COOKIE`      | Videos for a keyword (two pages of about 12), with likes, comments, shares, views and the author's followers |
| `/tiktok/tag/:name`       | `TIKTOK_COOKIE`      | Latest 30 videos of a hashtag (one word, with or without `#`) |
| `/tiktok/comments/:id`   | `TIKTOK_COOKIE`      | Top-level comments of a video (first page, about 30; `:id` = video id or URL) |

Search, hashtag and comments call the site's own web API with the session cookie; no anti-bot signature is made or faked, and a verification request is an error (`503`). **Experimental:** after a few calls TikTok challenges an automated client with a captcha (empty body plus a `bdturing-verify` header), also a real Chrome that only carries the same cookies; this is reported as `503` and never solved. Poll rarely and expect gaps.

```bash
curl -H 'Authorization: Bearer replace-with-a-long-random-string' 'http://localhost:3000/tiktok/live/@tiktok'
```

### Mastodon

The public API of one instance, no account and no key. The instance is part of the target: `tag@instance` or `account@instance`. It must be a public hostname resolving to public addresses; redirects are not followed.

| Route                         | Needs | Returns                                                      |
| ----------------------------- | ----- | ------------------------------------------------------------ |
| `/mastodon/tag/:target`       | none  | Latest public statuses with a hashtag, e.g. `banjir@mastodon.social` |
| `/mastodon/user/:target`      | none  | Latest statuses of an account, e.g. `Gargron@mastodon.social` |

Counts are exact (the server gives them). Boosts are `repost` items that point to the original with its time; replies are `reply` items.

### Telegram

Public channels only, read from the web preview (`t.me/s/<channel>`): no account, no key. Not for groups, private channels, or channels with the preview off (`404`).

| Route                                  | Needs | Returns                                                                                           |
| -------------------------------------- | ----- | ------------------------------------------------------------------------------------------------- |
| `/telegram/channel/:name`              | none  | Latest messages of a channel, newest first. `?before=<message number>` pages back (about 20 each) |

Views and subscriber counts are rounded by Telegram above a thousand (`1.45M`), so they are approximate. Replies and forwards from a public channel are `reply` and `repost` items with `refs`.

### YouTube

Only subscriptions needs credentials. `:username` is a handle (`@NASA`) or a channel id (`UC...`).

| Route                                      | Credential                                                              | Returns                                                        |
| ------------------------------------------ | ----------------------------------------------------------------------- | -------------------------------------------------------------- |
| `/youtube/channel/:id`                     | none                                                                    | Videos of a channel id                                         |
| `/youtube/user/:handle`                    | none                                                                    | Videos of a handle                                             |
| `/youtube/c/:username`                     | none                                                                    | Videos of a custom URL (`youtube.com/c/name`)                  |
| `/youtube/playlist/:id`                    | none                                                                    | Videos of a playlist                                           |
| `/youtube/community/:handle`               | none                                                                    | Community posts                                                |
| `/youtube/live/:username`                  | none                                                                    | Live, upcoming and past streams; the state is the item `tags`  |
| `/youtube/shows/:username`                 | none                                                                    | Shows of a channel                                             |
| `/youtube/charts/:category?/:country?`     | none                                                                    | YouTube Music charts. `category`: `TopVideos` (default), `TopSongs`, `TopArtists`, `TrendingVideos`; `country` a code such as `us`, default global. `?country=` also works for the default category |
| `/youtube/search/:keyword`                 | `YOUTUBE_API_KEY`                                                       | Newest videos for a keyword (Data API, 100 quota units a call). `?limit=`, `?lang=`, `?region=`, `?after=` |
| `/youtube/comments/:id`                    | `YOUTUBE_API_KEY`                                                       | Newest top-level comments of a video id, as replies (1 quota unit) |
| `/youtube/profile/:handle`                 | `YOUTUBE_API_KEY`                                                       | JSON, not a feed: public channel facts (`followers` = subscribers, rounded by the API for big channels). Handle or channel id |
| `/youtube/subscriptions`                   | `YOUTUBE_CLIENT_ID` + `YOUTUBE_CLIENT_SECRET` + `YOUTUBE_REFRESH_TOKEN` | Latest uploads of the channels an account subscribes to        |

`/youtube/charts` depends on a web key of the charts site that RSSHub ships and Google may revoke; it answers 502 while that is the case.

```bash
curl -H 'Authorization: Bearer replace-with-a-long-random-string' 'http://localhost:3000/youtube/live/@NASA'
```

Errors are `{"error":{"message":"..."}}`: 400 bad parameter or header, 401 wrong key, 404 not found, 429 platform rate limit, 502 platform failure, 503 credential missing/expired/blocked.

## Post details

One post by its id, with the same JSON shape on every platform (not JSON Feed): text, author, media, counters. The `id` is the id of the platform or a post URL (percent-encoded in the path); the username is not needed. Cached like the feeds (`CACHE_TTL`, `Cache-Control: no-cache` skips it), same credentials and `X-Gate-Config`.

| Route | `:id` | Credential |
| --- | --- | --- |
| `/twitter/tweet/:id` | tweet id or x.com URL | `TWITTER_AUTH_TOKEN` |
| `/threads/post/:id` | shortcode, numeric id or URL | none |
| `/instagram/post/:id` | shortcode, media id or `/p/` `/reel/` `/tv/` URL | optional `INSTAGRAM_COOKIE` (private posts) |
| `/facebook/post/:id` | post id, `pfbid…` or URL | `FACEBOOK_COOKIE` (needed for most posts) |
| `/tiktok/video/:id` | video id or URL (`vm.tiktok.com` short links are not followed) | none |
| `/youtube/video/:id` | video id or watch / shorts / `youtu.be` URL | none |

```bash
curl -H 'Authorization: Bearer change-me' 'http://localhost:3000/threads/post/DgfgliqGxvH'
curl -H 'Authorization: Bearer change-me' 'http://localhost:3000/youtube/video/https%3A%2F%2Fyoutu.be%2FdQw4w9WgXcQ?raw=1'
```

```json
{
  "platform": "tiktok", "id": "7106594312292453675", "url": "https://www.tiktok.com/@tiktok/video/7106594312292453675",
  "type": "video", "text": "how many frogs did you find? ...", "createdAt": "2022-06-07T20:15:29.000Z",
  "author": { "id": "107955", "username": "tiktok", "name": "TikTok", "verified": true },
  "media": [{ "type": "video", "url": "https://…", "thumbnail": "https://…", "width": 576, "height": 1024, "durationInSeconds": 24 }],
  "metrics": { "likes": 98900, "replies": 1277, "shares": 520, "views": 599000, "saves": 59203 },
  "hashtags": ["minecraft"]
}
```

- Fields the platform does not give are left out (`metrics` only holds the counters that exist). Also possible: `html`, `links`, `replyTo`, `quoted` (the quoted or reposted post, same shape), `language`.
- `?raw=1` adds the platform object as `raw`, for when a field is missing from the normalized shape.
- Errors as elsewhere: `400` bad id or URL, `404` not found or not visible, `503` credential needed or refused.
- Verified against the live platforms: X (tweets with text, photo, video, quote and retweet), Threads, Instagram (public), TikTok, YouTube, Facebook (text posts, reels and videos of a page, with a cookie, no proxy). Not tried yet: Facebook photo posts and groups, Instagram with a cookie, private posts.
- Facebook has no stable post page for a bare id, so the page is read like a browser. Counts in the page are rounded and localized (`8,8 rb`), so `likes` of a popular post is approximate. When no post data is found, only the Open Graph tags are returned.
- A retweet answers with its own id, account and time, and the retweeted post in `quoted` (the top-level `text`, `media` and `metrics` are empty).
- YouTube: without `YOUTUBE_API_KEY` there is no like count or publish date (the player data does not carry them) and `createdAt` is only set for streams; with a key they come from the Data API.

## Write API

Posting, commenting, deleting and session checks. The machine-readable spec is [`docs/openapi.yaml`](docs/openapi.yaml) (OpenAPI 3.1); this section is the human version.

### Conventions

- **Auth and credentials** work as in [Request](#request): `Authorization: Bearer <ACCESS_KEY>` plus `X-Gate-Config` with the account's cookie (and optionally `PROXY_URI`). The credential of each platform is in [Credentials](#credentials-and-example-values).
- **Never cached, never retried.** A repeated write could publish twice, so one request is one attempt. Retrying is the caller's decision; after a `502` or a timeout, check the account before sending again.
- **Success** is `200` with JSON. Posting returns `{ "id": "...", "url": "..." }`, deleting returns `{ "id": "...", "deleted": true }`.
- **Errors** are `{ "error": { "message": "..." } }`:

  | Status | Meaning |
  | --- | --- |
  | 400 | Bad input (body, URL, media), or the target is not visible to the account |
  | 401 | Wrong `ACCESS_KEY` |
  | 404 | Target post not found |
  | 409 | Duplicate content |
  | 413 | Media too large |
  | 422 | Refused by the platform (looks automated, restricted, not allowed), or a timeline post that failed before it was created ("Nothing was posted on <platform>.") |
  | 429 | Platform rate limit or daily limit |
  | 502 | Platform failure or a changed web app (the call needs to be re-captured) |
  | 503 | Credential missing, expired, blocked or locked |

- **Renewed cookies** come back in the response header `X-Gate-Session` (same shape as `X-Gate-Config`). The caller stores them and sends them next time; the gateway keeps nothing.
- **Session check**, `GET /<platform>/session`, always asks the platform: `200` alive, `503` expired or locked, `429` limited.
- **Profile picture**, `avatar_url` (0.16.0): the platform's own link to the picture of the account, given only where the call already made carries it, so it costs no extra request. X (`/twitter/session`, `/twitter/me`) and TikTok (`/tiktok/session`) give it with the session check; the public `GET /<platform>/profile/:handle` routes of Instagram, Threads and TikTok give it too. Instagram, Threads and Facebook session checks do not (their pages are not read for it). A platform that gives none leaves the field out (never `null`); the link is always `https`. It is a CDN address of the platform: the caller fetches it once through the account's proxy and serves its own copy, never the platform link to a browser.
- **Password login (X)**, `POST /twitter/login`: runs X's web login with `TWITTER_PASSWORD` plus `TWITTER_USERNAME` or `TWITTER_EMAIL`, answering the 2FA challenge with `TWITTER_TOTP_SECRET` (base32) when X asks for it, and X's identity check ("verify it's you") with the username (or the email when the screen asks for one); the account's `PROXY_URI` is used for every step. The fresh cookie jar comes back in `X-Gate-Session` (`200`), so the caller does not need to paste cookies. The body is `{}`. An email confirmation-code or phone challenge is not supported (`503`). One login per account at a time and one per account per minute, beyond that `429`. Every step is a single attempt, never retried. The login drives X's web login page in the [browser](#browser) of `BROWSER_DRIVER` (the old onboarding API flow no longer logs in). Without Docker, run the gateway where a display is available (or under `xvfb-run`): x.com refuses headless browsers. At most `BROWSER_POOL` browsers run at once; a login beyond that waits for a free one (up to `BROWSER_POOL_WAIT` seconds, then `429`). The login uses the browser's own user agent, not `TWITTER_USER_AGENT`; the cookies it returns still work with the account's usual user agent.
- **Password login (Instagram, Facebook, Threads)**, `POST /<platform>/login` with body `{}`: `<PLATFORM>_USERNAME`, `<PLATFORM>_PASSWORD` and, for a 2FA account, `<PLATFORM>_TOTP_SECRET` (base32, authenticator app only), for example `INSTAGRAM_USERNAME`. Facebook's username may be the numeric id, email or phone; Threads takes the Instagram account. The jar comes back as `<PLATFORM>_COOKIE` in `X-Gate-Session`. A check only a person can pass is reported as `503` and not worked around: a CAPTCHA, approval on a device already signed in, a checkpoint, or an emailed or texted code. The browser, proxy, pool and one-attempt-per-minute rules are those of the X login. Tried live: Instagram and Threads log in with 2FA (another Threads account was stopped by device approval); the test Facebook account was stopped by a CAPTCHA, so its 2FA and success steps are covered by scripted tests only. With the extension driver, X and Threads have logged in live; Instagram and Facebook have not been tried with it.

| Platform | Post | Comment / reply | Delete | Session | Login |
| --- | --- | --- | --- | --- | --- |
| X | `POST /twitter/tweet` (text, media, quote) | same route with `replyTo` | `DELETE /twitter/tweet/:id` | `GET /twitter/session` | `POST /twitter/login` |
| Threads | `POST /threads/post` (text, image, video) | same route with `replyTo` | `DELETE /threads/post/:id` | `GET /threads/session` | `POST /threads/login` |
| Facebook | `POST /facebook/post` (text, images, video) | same route with `replyTo` | `DELETE /facebook/post/:id` | `GET /facebook/session` | `POST /facebook/login` |
| Instagram | `POST /instagram/post` (photo, carousel, reel) | same route with `replyTo` | `DELETE /instagram/post/:id` | `GET /instagram/session` | `POST /instagram/login` |
| TikTok | `POST /tiktok/post` (one video) | not supported | not supported | `GET /tiktok/session` | not supported |

Reporting a post or an account: see [Report](#report) (X, Instagram, Facebook and Threads).

### Report

`POST /<platform>/report` starts a report of a post or an account (`/twitter/...`, `/instagram/...`, `/facebook/...`, `/threads/...`) and `POST /<platform>/report/next` answers the question the platform asks. The gateway only relays the platform's own report flow, so the questions and options are X's, and nothing is stored: what the next call needs travels in `state`.

```bash
# 1. start: a tweet (URL or id) or an account (@name or profile URL); `kind` ("post" or "account") overrides the guess
curl -X POST http://localhost:3000/twitter/report -H 'Authorization: Bearer change-me' \
  -H 'X-Gate-Config: {"TWITTER_AUTH_TOKEN":"..."}' -d '{"target":"https://x.com/jack/status/20"}'
# {"state":"...","step":{"id":"single-selection","type":"single","title":"What are you reporting?","options":[{"id":"SpamSimpleOption","label":"Spam"},...]}}

# 2. answer with the state of the last answer; repeat until {"done":true,"message":"..."}
curl -X POST http://localhost:3000/twitter/report/next ... -d '{"state":"...","choices":["SpamSimpleOption"]}'
```

- A step has `type`: `single` (pick exactly one id of `options`), `multi` (one or more), `text` (send `text`) or `info` (nothing to choose, send `choices: []` to go on).
- **A choice can already submit the report.** On X the category screen of a tweet report ends the flow after one choice (Spam, Hate/Abuse, ...), so treat every `/report/next` as a write. The first call only reads, and `done: true` means X accepted the report.
- Instagram: `target` is a post or reel URL (or media id) or an account (@name or profile URL); the options are Instagram's `tag_type`s and a choice at the last level (for example `ig_spam_v3`, `misleading_annoying_or_scam-annoying_or_spam`) submits the report, there is no separate submit call. Credential `INSTAGRAM_COOKIE`.
- Facebook: `target` is a post, reel or video URL (`/share/…` links and `pfbid` ids are resolved), a numeric id, or an account (profile or Page: `profile.php?id=`, a name, a `/share/…` link). The first answer carries the whole question tree: going down a tag needs no call, and choosing a last-level tag (for example `MISLEADING_ANNOYING_OR_SCAM_ANNOYING_OR_SPAM`) submits the report. An account report may ask again ("something about this Page" or "a specific post"). Credential `FACEBOOK_COOKIE`.
- Threads: `target` is a post URL (`/@user/post/<code>`, `/t/<code>`, `/share/<token>`) or id, or an account (@name or profile URL). Threads serves the flow as Bloks screens; the gateway reads the options out of them and relays them like the others. A choice at the last level (for example `misleading_annoying_or_scam-annoying_or_spam`, `ig_spam_v3`) submits the report, and the end is `done: true`. On an account, "Report Post, Message or Comment" needs a post and is not supported (send the post as `target`). Credential `THREADS_COOKIE`.
- Never cached, never retried; an old or foreign `state` is `400`. Errors map like the other write routes (`503` credential refused, `429` limited, `404` tweet or account not found).

### Request bodies

Threads, Facebook and Instagram share one body (JSON):

| Field | Type | Meaning |
| --- | --- | --- |
| `text` | string | Post text or caption. Required unless the post has `media` (Facebook, Instagram) |
| `replyTo` | string | Makes the call a comment on that post: a post URL, or the numeric post id. Without it the call creates a post |
| `media` | array | Items of `{ "url": "https://…" }` or `{ "data": "<base64>", "type": "image/png" }` |
| `audience` | `public` \| `friends` \| `only_me` | Facebook only, default `public` |

X keeps its own body, see [X / Twitter](#x--twitter-1).

`media` items are fetched through the request's proxy (`url`; hosts in `MEDIA_DIRECT_HOSTS` directly) or decoded (`data`). Size limits: image 5 MB, GIF 15 MB, video 512 MB; the JSON body is capped at 32 MB, so use `url` for large files.

### Threads

| | |
| --- | --- |
| Credential | `THREADS_COOKIE`: the `sessionid` of the Instagram login |
| Post | `{ "text": "..." }`, at most 500 characters. Optional `media`: exactly one image (JPEG/PNG) or one MP4 video; Threads picks the video cover itself. Carousels and GIFs are not supported yet |
| Reply | `{ "text": "...", "replyTo": "https://www.threads.com/@user/post/<code>" }` (also `/t/<code>`, a bare code or the numeric id) |
| Delete | `DELETE /threads/post/:id` with the numeric `id` from the post call |

```bash
curl -X POST http://localhost:3000/threads/post \
  -H 'Authorization: Bearer change-me' -H 'Content-Type: application/json' \
  -H 'X-Gate-Config: {"THREADS_COOKIE":"sessionid=12345678%3AAbCdEf%3A5; ds_user_id=12345678"}' \
  -d '{"text":"hello","replyTo":"https://www.threads.com/@user/post/DgXBiaUEnhC"}'
# {"id":"4041706835807450520","url":"https://www.threads.com/@me/post/DgXBvQKkjWY"}
```

### Facebook

| | |
| --- | --- |
| Credential | `FACEBOOK_COOKIE` with `c_user` and `xs` |
| Text post | `{ "text": "...", "audience": "only_me" }` on the account's own timeline |
| Photo post | `media`: 1 to 10 images (JPEG/PNG) |
| Video post | `media`: exactly one video (MP4). Images and video cannot be mixed; GIFs are not supported |
| Comment | `{ "text": "...", "replyTo": "https://www.facebook.com/<page>/posts/<id>" }`. Accepted URL shapes: `/posts/<id>`, `/permalink/<id>`, `/videos/<id>`, `/reel/<id>`, `?story_fbid=<id>`, `?fbid=<id>`, or a bare id. Text up to 8000 characters |
| Delete | `DELETE /facebook/post/:id`. A comment id (`Y29tbWVudDo…`) is deleted; a post id (`UzpfSTEw…`) is **moved to the trash** (Facebook keeps it 30 days) |

The `id` returned by a post call is what the delete call takes: for a comment the base64 comment id, for a post the base64 story id. Video posts finish processing after the call returns (`publishing_flow` async), so a video may take a short while to show on the timeline.

`audience` defaults to `public`. Use `only_me` while testing.

```bash
curl -X POST http://localhost:3000/facebook/post \
  -H 'Authorization: Bearer change-me' -H 'Content-Type: application/json' \
  -H 'X-Gate-Config: {"FACEBOOK_COOKIE":"c_user=100012345678901; xs=12%3AAbCdEf%3A2%3A1712345678%3A-1%3A-1"}' \
  -d '{"text":"hello","media":[{"url":"https://example.com/a.jpg"}],"audience":"friends"}'
# {"id":"UzpfSTEw…","url":"https://www.facebook.com/permalink.php?story_fbid=…&id=…"}
```

### Instagram

| | |
| --- | --- |
| Credential | `INSTAGRAM_COOKIE` with `sessionid` (and `csrftoken` when present) |
| Photo post | `media`: one JPEG or PNG whose width/height ratio is between 4:5 and 1.91:1. The gateway does not crop; a photo outside the range is answered `400` |
| Carousel | `media`: 2 to 10 JPEG/PNG images, each within the same aspect range |
| Reel | `media`: one MP4 (H.264) video, optionally followed by one image used as the cover. The gateway reads size and duration from the MP4 header |
| Comment | `{ "text": "...", "replyTo": "https://www.instagram.com/p/<code>/" }` (also `/reel/`, `/tv/`, or the numeric media id). Up to 2200 characters |
| Delete a post or reel | `DELETE /instagram/post/:id` with the media id `<pk>_<userId>` returned by the post call |
| Delete a comment | `DELETE /instagram/post/:commentId?media=<post URL or media id>` |

`text` is the caption (up to 2200 characters). Reels are processed asynchronously by Instagram: the gateway repeats the final `configure_to_clips` call until Instagram stops answering `202`, up to about 90 seconds; if it still has not finished it answers `502` and the reel may appear later, so check the profile before retrying.

Instagram can accept a post (200) and silently drop its caption. The gateway therefore sends photo, carousel and reel posts with the headers of the web app (one browser identity and a real `x-ig-www-claim`); which of them matters is not known, so keep them together. When the answer carries the media object without a caption, the response adds `"captionDropped": true`: the post is live, so do not retry it (that would publish a duplicate); check the account and add the caption by hand.

```bash
curl -X POST http://localhost:3000/instagram/post \
  -H 'Authorization: Bearer change-me' -H 'Content-Type: application/json' \
  -H 'X-Gate-Config: {"INSTAGRAM_COOKIE":"sessionid=12345678%3AAbCdEf%3A5; csrftoken=AbCdEfGh123"}' \
  -d '{"text":"caption","media":[{"url":"https://example.com/a.jpg"}]}'
# {"id":"4041738673258969615_1600807094","url":"https://www.instagram.com/p/DgXI-jGjzoP/"}
```

### X / Twitter

| | |
| --- | --- |
| Credential | `TWITTER_AUTH_TOKEN`, or `TWITTER_COOKIE` with `auth_token` (and `TWITTER_USER_AGENT`, see below) |
| Body | `{ "text", "replyTo"?, "quoteUrl"?, "sensitive"?, "media"?, "warmup"? }` |
| `replyTo` / `quoteUrl` | A tweet id or URL |
| `media` | Up to 4 images, or exactly one GIF or video |
| Delete | `DELETE /twitter/tweet/:id` |
| Other | `GET /twitter/me` returns `{ id, username, name }`; `GET /twitter/session?username=<account>` (recommended) checks with a logged-in `UserByScreenName` read, without `username` the id comes from the `twid` cookie |

```bash
curl -X POST -H 'Authorization: Bearer change-me' \
     -H 'X-Gate-Config: {"TWITTER_COOKIE":"auth_token=0a1b2c3d4e5f60718293a4b5c6d7e8f901234567"}' \
     -H 'Content-Type: application/json' -d '{"text":"hello"}' \
     http://localhost:3000/twitter/tweet
```

Error codes of X are mapped to the statuses above (duplicate 409, suspended or locked 503, daily limit 429, looks automated 422). See [Replies and bot detection](#replies-and-bot-detection) for how replies are sent.

> Posting through the web session is against X's terms and can get an account locked (error codes 226 / 326). Use a test account first. Query ids change with X's web builds, when a call breaks compare with [TwitterInternalAPIDocument](https://github.com/fa0311/TwitterInternalAPIDocument).

### TikTok

`POST /tiktok/post` with `TIKTOK_COOKIE` (needs `sessionid`) posts one video: `{"text": "caption", "media": [{"url": "...", "type": "video/mp4"}], "audience": "public" | "friends" | "only_me"}`. The answer is `{"id", "posted": true}`; `id` is `null` when TikTok accepted the post but its id could not be read.

This drives TikTok Studio's upload page in Google Chrome with the gateway's extension ([Browser](#browser)), whatever `BROWSER_DRIVER` says: not CloakBrowser, no changed user agent or fingerprint, no signature made or faked, no solver. The extension reads the page's own answers to learn the id of the new video; it changes no request. A captcha, a verification or the login page stops the call. The account's `PROXY_URI` is used, SOCKS with a password included. Tried against a stand-in page only: with this browser it has not yet posted to the live TikTok.

| Answer | Meaning |
| --- | --- |
| `503` | The session is dead (login page, or `GET /tiktok/session` says so). Nothing was posted |
| `422` | Nothing was posted: captcha or verification, upload failed, the audience or caption could not be set, TikTok warned that the content may be restricted |
| `502` | The Post button was pressed and the outcome is unknown: the video **may** be online. Check before repeating |

The call takes minutes (upload and processing), so give it a long timeout (ten minutes). Comments are not supported: the call behind them needs request signatures made by the page's anti-bot SDK. Automating the upload page is not an official TikTok API: the account can be limited, and the page can change and break the route.

### How the writes work, and what can break

Threads, Instagram and Facebook are written with the same calls the logged-in web app makes (GraphQL mutations and upload endpoints), using the account's own cookie. There is no official API behind them. Consequences:

- The persisted query ids (`doc_id`) and some field names are fixed in `src/platforms/{threads,instagram,facebook}-post.ts`. They change when a platform ships a new web build. A call that starts answering `502` or `field_exception` usually needs its request re-captured from the Network tab of a logged-in browser and the constant updated.
- Automation can get an account restricted or locked. Use a test account first, post at a human pace, and expect `422` and `503` to appear.
- Not supported yet: Instagram stories, GIFs, Threads carousels, Facebook pages and groups, TikTok comments.
- What is verified, each replayed live from a logged-in browser against a real account: Threads (text, image, video, reply, delete), Facebook (text, photo, comment, delete), Instagram (photo, carousel, reel with cover, comment, delete). Not replayed: Facebook video (the web app accepts it, but replaying the byte upload from outside the app was refused with `NotAuthorizedError`, so expect it to need more work), Facebook multi-photo posts, Facebook `audience` values other than `only_me`, Instagram reels without a cover, and everything through the gateway with a real cookie.

## Credentials and example values

All values below are fake.

```bash
# Process env
ACCESS_KEY=replace-with-a-long-random-string   # required
PORT=3000
CACHE_TTL=300        # seconds a finished feed is cached
CONTENT_TTL=3600     # seconds details (user ids, tokens, ...) are cached
```

| Key                  | Example value                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------------- |
| `TWITTER_AUTH_TOKEN` | `0a1b2c3d4e5f60718293a4b5c6d7e8f901234567` (only the value of the `auth_token` cookie from x.com)    |
| `INSTAGRAM_COOKIE`   | `sessionid=12345678%3AAbCdEf%3A5; csrftoken=AbCdEfGh123; ds_user_id=12345678`                       |
| `THREADS_COOKIE`     | `sessionid=12345678%3AAbCdEf%3A5; ds_user_id=12345678` (the Instagram login; used by session checks and writes, feeds are public) |
| `TIKTOK_COOKIE`      | `sessionid=abcdef0123456789` (session check only)                                                   |
| `FACEBOOK_COOKIE`    | `c_user=100012345678901; xs=12%3AAbCdEf%3A2%3A1712345678%3A-1%3A-1; datr=AbCdEfGhIjKl`               |
| `TWITTER_CONSUMER_KEY` / `TWITTER_CONSUMER_SECRET` | API key and secret of a developer app (`/twitter/trends` only)                                      |
| `YOUTUBE_API_KEY` | A YouTube Data API v3 key. With it, `/youtube/search`, `/youtube/comments` work and the channel, playlist and video routes get the exact publish time, likes and comment count (header `X-Gate-Config` only; quota is the key's own: 10,000 units a day by default) |
| `YOUTUBE_CLIENT_ID` / `YOUTUBE_CLIENT_SECRET` / `YOUTUBE_REFRESH_TOKEN` | OAuth client of a Google Cloud project with the YouTube Data API enabled, and a refresh token of the account for the scope `https://www.googleapis.com/auth/youtube.readonly` (`/youtube/subscriptions` only) |
| `TWITTER_USER_AGENT` | `Mozilla/5.0 (Macintosh; ...) Chrome/142.0.0.0 Safari/537.36` (the user agent of the browser the cookies came from; `sec-ch-ua*` headers are derived from it, Firefox/Safari send none) |
| `TWITTER_USERNAME` / `TWITTER_PASSWORD` / `TWITTER_EMAIL` | Login credentials of the X account (`POST /twitter/login` only): the password plus the username or the email as the identifier |
| `TWITTER_TOTP_SECRET` | `GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ` (base32 secret of the account's 2FA authenticator, `POST /twitter/login` only; the 2FA code is computed at the moment X asks for it) |
| `INSTAGRAM_USERNAME` / `INSTAGRAM_PASSWORD` / `INSTAGRAM_TOTP_SECRET` | Login credentials (`POST /instagram/login` only). The same three names with `FACEBOOK_` and `THREADS_` serve their login routes |
| `PROXY_URI`          | `socks5h://user:pass@127.0.0.1:1080` or `http://user:pass@proxy.example.com:8080`                   |

Example request per credential:

```bash
# Twitter + proxy
curl -H 'Authorization: Bearer replace-with-a-long-random-string' \
     -H 'X-Gate-Config: {"TWITTER_AUTH_TOKEN":"0a1b2c3d4e5f60718293a4b5c6d7e8f901234567","PROXY_URI":"socks5h://user:pass@127.0.0.1:1080"}' \
     'http://localhost:3000/twitter/user/jack?limit=10'

# Instagram, private account
curl -H 'Authorization: Bearer replace-with-a-long-random-string' \
     -H 'X-Gate-Config: {"INSTAGRAM_COOKIE":"sessionid=12345678%3AAbCdEf%3A5; csrftoken=AbCdEfGh123"}' \
     'http://localhost:3000/instagram/user/someprivateuser'

# Facebook
curl -H 'Authorization: Bearer replace-with-a-long-random-string' \
     -H 'X-Gate-Config: {"FACEBOOK_COOKIE":"c_user=100012345678901; xs=12%3AAbCdEf%3A2%3A1712345678%3A-1%3A-1; datr=AbCdEfGhIjKl"}' \
     'http://localhost:3000/facebook/page/Meta'
```

Notes:

- `PROXY_URI` accepts the protocols `http`, `https`, `socks5` and `socks5h`.
- A SOCKS5 proxy (`socks5`, `socks5h`, with or without `user:pass@`) is used by every request of the platforms, not only by the browser: socialgate runs a small bridge inside the process (an HTTP proxy on `127.0.0.1`, random port, protected by a random password, closed after a minute without use) that relays through the SOCKS proxy. `socks5h` lets the proxy resolve host names, `socks5` resolves them in socialgate. If the proxy refuses or cannot be reached the answer is `502` with the reason (`rejected the login`, `connection refused`, ...), never the proxy URL or its credentials. Percent-encode special characters of the user name and password (`p@ss` becomes `p%40ss`).
- Instagram and Facebook cookies are sent exactly like the browser `Cookie` header: `name=value` pairs separated by `; `. The easiest way to get them is to copy the header from the Network tab of DevTools.
- Instagram needs `sessionid` (and `csrftoken` when present). Facebook needs `c_user` and `xs`.
- Inside JSON, quotes within a value must be escaped. Leave `%3A` as it is.
- Feeds of Threads, TikTok and YouTube (except subscriptions) need no credentials, only `PROXY_URI` applies to them. Their session checks and the writes need the cookie.

## Develop

```bash
bun install
bun test
bunx tsc --noEmit
scripts/check-upstream.sh   # RSSHub fixes to adopt (clones the official repo into ~/.cache/socialgate)
```

Layout: `src/platforms/*` talk to one platform each (`twitter-post.ts` is the write side of X), `src/routes/*` map URLs to them (`routes/session.ts` holds the write and session routes), `src/{context,cache,http,feed}.ts` are the shared parts.
A GitHub Action (`.github/workflows/upstream.yml`) runs the same check every Monday and opens or updates an issue when RSSHub changed a ported file.
Platforms change often; when a feed breaks, compare with the RSSHub files in `UPSTREAM.md` first.

## Releasing

```bash
bun pm version patch      # or minor / major: updates package.json, commits and tags vX.Y.Z
git push --follow-tags    # the Docker workflow then publishes X.Y.Z and X.Y
gh release create vX.Y.Z --generate-notes
```

While the version is 0.x, minor bumps may change routes or response shapes.

## License

AGPL-3.0, see `LICENSE`. The scraping logic is derived from [RSSHub](https://github.com/DIYgod/RSSHub) (AGPL-3.0), see `UPSTREAM.md` for the mapping.

## Replies and bot detection

X hides replies that look automated ("probable spam") without refusing them. To avoid the signals the gateway itself can cause:

- Calls to `x.com/i/api` are sent like the web app's own XHR (no `accept: text/html`, `sec-fetch-user`, `upgrade-insecure-requests`); `sec-fetch-site` is `same-origin` there and `same-site` only for `upload.x.com`.
- `TWITTER_USER_AGENT` (per request) replaces the built-in user agent for x.com calls, and the client hints follow it. Without it a fixed Chrome UA is used.
- The `x-client-transaction-id` keys are fetched through the same proxy and user agent as the account.
- `POST /twitter/tweet` with `replyTo` first opens the target tweet (`TweetDetail`, read only), checks it is visible to the account (`400` if not, nothing is posted), waits 2-6 s, then posts with the target as referer. Send `"warmup": false` to skip this (tests).

What it cannot fix: account age, phone verification, followers and the content itself weigh more than any header.
