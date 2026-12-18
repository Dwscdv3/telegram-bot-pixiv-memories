# pixiv Integration

The bot talks to the pixiv *web* frontend, not to the official public API. There is no
client registration, no OAuth, no API key: it replays the same AJAX calls that
`www.pixiv.net` makes in a browser, authenticated by the user's own session cookie.
Everything in `src/pixiv-api.ts` therefore depends on undocumented endpoints that can
change without notice.

## Authentication model

* The user copies a cookie out of their browser and sends it with `/login_via_cookie`.
* The cookie must contain `device_token` and `PHPSESSID` (stated in the README and in the
  `/help` copy). `device_token` is what pixiv uses to trust a session for AJAX access; a
  cookie with only `PHPSESSID` is rejected.
* The cookie is stored verbatim in `data/<telegram user id>` and attached to every
  request. The bot never refreshes or re-issues it — when pixiv expires the session, the
  user must log in again.
* Validation is a single call to `GET /touch/ajax/user/self/status`; success is defined
  as HTTP 200 **and** a truthy `body.user_status.user_id`. The response also yields
  `user_name`, which is only used for the welcome message, and `user_id`, which is stored
  as `pixivUserId` and used as the default bookmark owner.

### Required headers

| Header | Value | Why |
| --- | --- | --- |
| `Cookie` | the user's cookie | Authentication. |
| `User-Agent` | a hard-coded Chrome 96 string | pixiv rejects requests without a browser UA. |
| `Referer` | `https://www.pixiv.net/` | Required by pixiv's AJAX endpoints and by the image CDN. Added in the grammY migration; older builds omitted it. |

The same headers are repeated in `PixivAPI.getImage()` (which uses global `fetch` rather
than axios). That method is currently unused.

## Endpoints

| Purpose | Request | Response body used |
| --- | --- | --- |
| Session check | `GET /touch/ajax/user/self/status` | `user_status.user_id`, `user_status.user_name` |
| Artwork metadata | `GET /ajax/illust/{pid}` | `body` → artwork object |
| Artwork pages | `GET /ajax/illust/{pid}/pages` | `body` → array of pages |
| Bookmark page | `GET /ajax/user/{uid}/illusts/bookmarks` | `body.works`, `body.total` |
| Bookmark tag table | `GET /ajax/user/{uid}/illusts/bookmark/tags` | `body.public`, `body.private` |

`/ajax/user/{uid}/illusts/bookmarks` parameters:

| Param | Value | Meaning |
| --- | --- | --- |
| `tag` | tag string, `''` for all | Exact tag filter, URL-encoded by axios |
| `offset` | integer | Zero-based pagination offset |
| `limit` | integer | Page size |
| `rest` | `show` \| `hide` | `show` = public bookmarks, `hide` = private bookmarks |

Note the inverted-looking naming: private bookmarks are `rest=hide` ("hide from the
public listing"), public ones are `rest=show`. The bot's `isPrivate` flag maps onto it in
`getBookmarks()`.

### Two artwork shapes

The endpoints do not return identical objects, and the code leans on that:

* **Bookmark works** carry a single `url` — a CDN thumbnail such as
  `https://i.pximg.net/c/250x250_80_a2/img-master/.../12345678_p0_square1200.jpg` — and no
  `urls` object.
* **`/ajax/illust/{pid}`** carries a `urls` object (`original`, `regular`, `small`,
  `thumb`, `mini`) plus `pageCount`, `title`, `userId`, `userName`.

That is why every send site reads `artwork.urls?.regular ?? PixivAPI.toLargeURL(artwork.url)`.
`PixivArtwork` in `src/types/pixiv.ts` models the union of both.

## `PixivAPI` reference

One instance per update, constructed in `PixivAPIMiddleware` from `ctx.axios` and
`ctx.session.pixivUserId`. The owner defaults to the logged-in user, so handlers can omit
`uid` for "my bookmarks".

| Method | Network | Returns |
| --- | --- | --- |
| `getArtwork(pid)` | 1 call | Artwork object from `/ajax/illust/{pid}` |
| `getArtworkPages(pid)` | 1 call | `PixivArtworkPage[]` from `/ajax/illust/{pid}/pages`; **404 for age-restricted works without a login** |
| `getArtworkImage(url)` | 1 call | `Buffer` of one page, `responseType: 'arraybuffer'`, 30 s timeout |
| `getBookmarks({ isPrivate, tag, index, count, uid })` | 1 call | `PixivArtwork[]`, possibly shorter than `count` near the end |
| `getBookmark({ ... })` | 1 call | First item of a 1-item page, may be `undefined` |
| `getBookmarkCount({ isPrivate, tag, uid })` | 1 call, **cached 5 min** | `total` |
| `getRandomBookmarks({ isPrivate, tag, count, uid })` | 2 calls | A page of `count` artworks at a random offset |
| `getRandomBookmark({ ... })` | 2 calls | One artwork at a random offset, may be `undefined` |
| `getTagList({ uid, isPrivate })` | 1 call, **cached 5 min** | The requested list (`public` or `private`) as `PixivTag[]`, sorted by count descending |
| `getImage(url)` | 1 call via `fetch` | `Response` — unused, logs the response object |
| `toLargeURL(url)` | — | static string rewrite |
| `toThumbURL(url)` | — | static string rewrite, unused |
| `toPixivCatURL(url)` | — | static string rewrite, unused |

### Random selection is approximate

`getRandomBookmarks` picks `Math.floor(Math.random() * total)` and asks for `count` items
from that offset. Two consequences:

* Near the tail of a large bookmark set the page comes back partial or empty, which the
  UI reports as "no bookmarks" even though there are some.
* `total` is cached for 5 minutes, so after the user adds or removes bookmarks the offset
  can be out of range until the cache expires.

The same tag list cache backs `/mytags`; a newly used tag may take up to five minutes to
appear.

## Caching

Implemented by `cachedRequest()` (`src/pixiv-api.ts:99`):

* Cache key: `axios.getUri({ url, params })` — includes the URL, the user ID and the tag,
  but **not** the cookie. Two users with different cookies share entries for the same
  user ID, which is fine because the payload is public bookmark metadata and the request
  is made with whichever cookie arrived first.
* TTL: 5 minutes, checked on read.
* Store: a `static` object on the class, i.e. process-wide, never evicted, no size cap.
* Only `getBookmarkCount` and `getTagList` use it. Artwork and bookmark pages always hit
  the network, which is what makes repeated `index` re-rolls feel fresh.

## URL rewriting

pixiv serves the same artwork at several sizes; the bot always wants the large one for
sending and the small one for thumbnails.

`toLargeURL` performs three rewrites in order:

1. `(?<=pximg.net\/).+(?=\/img\/)` → `img-master`
2. `custom` → `master`
3. `square` → `master`

Example:

```
in : https://i.pximg.net/c/250x250_80_a2/img-master/img/2022/11/20/12/34/56/12345678_p0_square1200.jpg
out: https://i.pximg.net/img-master/img/2022/11/20/12/34/56/12345678_p0_master1200.jpg
```

The first rule collapses the `c/<size>/img-master` prefix into a bare `img-master`, the
third upgrades the `square1200` filename variant to `master1200`. `custom` covers the
original-upload case.

`toThumbURL` swaps `c/<anything>/` for `c/260x260_80/`. `toPixivCatURL` swaps the host
`i.pximg.net` for the public `i.pixiv.cat` mirror. Neither is called anywhere today; they
are leftovers from earlier experiments.

## Images and Telegram

The original design handed photo URLs to Telegram and let its servers do the download.
Telegram's fetcher sends no `Referer`, and `i.pximg.net` answers 403 to that, so only a
mirror that injected the missing header could make albums work. That is exactly why
`PXIMG_REVERSE_PROXY` existed — it was never about authentication.

**The current implementation does not hand URLs to Telegram at all.** It downloads the
bytes with `getArtworkImage()` — through the same axios instance that carries the pixiv
cookie, the browser User-Agent and the `Referer` — and uploads them as files. So:

* No reverse proxy is needed and `PXIMG_REVERSE_PROXY` is no longer read.
* The `Referer` is what actually unlocks the CDN, not the cookie: measured with a
  33-page artwork, every page returned 200 with `Referer` alone, and 403 without it, with
  or without a cookie. (Measured from a normal client IP; if page one ever did render
  through Telegram's fetcher in the past, that was CDN or Telegram-side caching, not a
  rule we can rely on.)
* Age-restricted artworks are different: their **page list** (`/ajax/illust/{pid}/pages`)
  is 404 without a login, and their images can come back as an HTML error page with a
  200 status. The handler checks magic bytes (`isImage()` in `src/artwork.ts`) before
  uploading, so an HTML page is never sent as a photo.
* Uploading costs bandwidth in both directions: a 33-page artwork is roughly 40 MB
  downloaded and re-uploaded. Telegram's per-photo limit (10 MB) is comfortably met by
  the `regular` variant (~1.2 MB); the `original` variant is not used. Repeated requests
  for the same pages hit the disk cache (`CACHE_MAX_MB`) instead of pixiv.

## Failure modes

| Condition | What happens |
| --- | --- |
| Cookie expired or revoked | pixiv answers 401/403 → `PixivAPIMiddleware` replies with the "cookie expired, log in again" template and swallows the error. |
| Cookie missing but command gated | Never reaches pixiv; the `branch` replies "You need to log in first." |
| Cookie missing in inline query | Handler throws, empty results are returned, user sees "No results". |
| Age-restricted artwork, no login | Page list 404, images may be HTML → bot sends what it can and adds the `/login_via_cookie` reminder. |
| Artwork ID does not exist | `getArtwork` returns nothing usable → the artwork path replies with `artworkNotFound` instead of dereferencing `undefined`. |
| Some pages fail to download | Failed pages are skipped; the rest of the album is still sent. |
| pixiv rate-limits or returns 5xx | Not handled specially. No retry, no backoff, no user-facing hint. `auto-retry` applies to the Telegram API only. |
| Network hang | Only `getArtworkImage` sets a timeout (30 s). The AJAX calls still have none, so the single update loop can block on those. |
| Response shape change | `body.body`, `body.works`, `body.public`/`private` are assumed without validation; a change produces `undefined` and a downstream `TypeError`, not a clear error. |

## Etiquette

Every request is a normal authenticated web request attributed to the user's own account.
Avoid adding polling loops, bulk scans, or parallel fan-out: the account, not the bot,
takes the risk. The existing code is deliberately one-request-per-action apart from the
two-call random pick.
