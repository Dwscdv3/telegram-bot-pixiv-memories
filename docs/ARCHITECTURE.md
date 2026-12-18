# Architecture

## Runtime model

One Node process, one Telegram bot, long polling (`bot.start()` in `src/index.ts:152`).
There is no webhook, no server, no queue, no database.

Two consequences drive most of the design:

* **Updates are handled sequentially.** grammY's polling loop processes one update at a
  time by default. A slow pixiv call blocks every other user until it resolves. The
  inline-query handler works around this from the Telegram side only, with a 5-second
  watchdog, and does not free the loop.
* **All state is local.** Sessions live in `data/`, caches live in process memory.
  Restarting the process loses the cache (harmless) but must not lose `data/`
  (that would log everyone out).

## Update pipeline

```
Telegram update
      │
      ▼
ErrorHandlerMiddleware                 try/catch around everything after it
      │
      ▼
SessionMiddleware                      loads data/<telegram user id> into ctx.session
      │
      ▼
AxiosInstanceMiddleware                builds ctx.axios bound to pixiv.net + this cookie
      │
      ▼
bot.on('::bot_command')
  └─ ArgumentsMiddleware               parses /command args into ctx.arguments
      │
      ▼
PixivAPIMiddleware                     attaches ctx.pixiv, maps pixiv 401/403
      │
      ▼
text_link normalizer                   rewrites <a> entities into Markdown links
      │
      ├─ /start  /help  /privacy
      ├─ /login_via_cookie   /logout
      ├─ branch(has cookie) ─► authorizedCommands
      │                        /random /random_private /random_from_user
      │                        /mytags /mytags_private /theirtags
      ├─ inline_query
      └─ bot.on('message')             artwork by pixiv link or ID
```

`autoRetry()` is not part of this chain: it is installed on `bot.api` as an API
transformer (`src/index.ts:19`) and only intercepts outbound Telegram calls.

Registration order is the contract (`src/index.ts:19-25`). Because everything is
onion-style, the outermost middleware sees every update, and each later middleware only
runs if the earlier ones call `next()`.

`ArgumentsMiddleware` is registered for `::bot_command` rather than globally, so
`ctx.arguments` is only populated for command messages. The artwork handler reads the raw
message text instead and never touches it.

### Middleware reference

| Middleware | File | Runs for | Responsibility |
| --- | --- | --- | --- |
| `autoRetry()` | grammY plugin | every outbound API call | Retries `429 retry_after` and 5xx. Configured as `{ maxRetryAttempts: 3, maxDelaySeconds: 60 }` — the plugin's defaults are `Infinity` for both, and since updates are handled one at a time, an unbounded retry would stall every other user. A `retry_after` longer than 60 s is surfaced as an error instead of being waited out. |
| `ErrorHandlerMiddleware` | `src/middleware/error-handler.ts` | every update | Catches `UserError` and replies with its message; anything else is logged and replaced with the generic error text. |
| `SessionMiddleware` | `src/middleware/session.ts` | updates with `ctx.from` | Loads the session file, runs the rest of the chain, then writes it back *only if* `JSON.stringify` changed. |
| `AxiosInstanceMiddleware` | `src/middleware/axios-instance.ts` | every update | Creates a fresh axios instance per update with `baseURL: https://www.pixiv.net/`, the session cookie, a hard-coded Chrome 96 User-Agent, and `Referer: https://www.pixiv.net/`. |
| `ArgumentsMiddleware` | `src/middleware/arguments.ts` | command messages | Splits the command text into `ctx.arguments`, installs `ctx.assertArgumentsAtLeast` and `ctx.castArgument`. |
| `PixivAPIMiddleware` | `src/middleware/pixiv-api.ts` | every update | Constructs `ctx.pixiv` from `ctx.axios` + `ctx.session.pixivUserId`; converts pixiv `401`/`403` into the "cookie expired" reply. |

### The `text_link` normalizer

`src/index.ts:26-35` walks every `text_link` entity in the incoming message and rewrites
its text into `[text](url)` inside `ctx.msg.text` / `ctx.msg.caption`. Telegram emits
`text_link` entities for auto-detected URLs and for links in forwarded messages; the bot
wants plain markdown in the message body so downstream code can echo it. This mutates
the update object in place, so any handler registered later sees the rewritten text.

This is the only middleware that modifies the update payload. Keep it before handlers.

## Context and session

`MyContext` (`src/types/context.ts`) is a grammY `Context` plus five fields, all
populated by middleware:

| Field | Set by | Shape |
| --- | --- | --- |
| `session` | `SessionMiddleware` | `{ cookie: string, pixivUserId: number }` |
| `axios` | `AxiosInstanceMiddleware` | axios instance aimed at pixiv.net |
| `arguments` | `ArgumentsMiddleware` | `string[]`, command tokens without the command itself |
| `assertArgumentsAtLeast(count)` | `ArgumentsMiddleware` | throws `CommandNotEnoughArgumentsError` |
| `castArgument(index, fn)` | `ArgumentsMiddleware` | applies `fn`, rethrows as `ArgumentInvalidError` |
| `pixiv` | `PixivAPIMiddleware` | `PixivAPI` instance |

`MySession` has exactly two fields. The session is keyed by **Telegram user ID**, not by
chat, so a user who has logged in once can use private bookmarks from any chat that the
bot is in, and the cookie is shared between private chats and groups.

### Storage model

`src/storage.ts` is a 30-line key/value store: one file per key under `./data/`, value
is the raw file content.

```
data/123456789   →  {"cookie":"device_token=...; PHPSESSID=...","pixivUserId":1234567}
```

Notes that matter when debugging:

* `DataPath` is relative (`'./data/'`), and the directory is created at import time.
  Starting the process from another directory silently creates an empty store and
  everyone appears logged out.
* `get()` throws when the key is absent; `SessionMiddleware` checks `has()` first.
* `set(key, value)` **deletes** the file when the value is `undefined` or serialises to
  `'{}'`. An object with any field survives, so logging out leaves a file behind with
  `cookie: ""` and the old `pixivUserId`. See `KNOWN-ISSUES.md`.
* Writes are plain `writeFile`, not write-to-temp-then-rename. A crash mid-write can
  truncate a session file.
* Keys are used directly as filenames. In practice they are Telegram user IDs; there is
  no sanitising layer.

## Error taxonomy

| Thrown | Handled by | User sees |
| --- | --- | --- |
| `UserError` / `CommandNotEnoughArgumentsError` / `ArgumentInvalidError` | `ErrorHandlerMiddleware` | the exception message verbatim |
| axios error with `401` or `403` from pixiv.net | `PixivAPIMiddleware` | `cookieExpired` template ("pixiv API refused the request…") |
| any other axios error | `ErrorHandlerMiddleware` | generic `unknownError`, details to stderr |
| anything else | `ErrorHandlerMiddleware` | generic `unknownError`, details to stderr |
| an error thrown *inside* a middleware that has already replied | `bot.catch(console.error)` | nothing further; logged only |

`UserError` exists so that "you typed the wrong thing" and "we have a bug" can be
separated without string matching. Subclasses carry the argument-specific copy.

The generic reply is deliberately vague; the actual error never reaches the user because
it may contain a URL with a token, a cookie fragment, or a stack trace.

## Flows

### `/random [tag]`

1. `ArgumentsMiddleware` splits `/random オリジナル` into `['オリジナル']`.
2. `branch` checks `ctx.session.cookie`; empty means the "log in first" reply and the
   chain stops. Otherwise `authorizedCommands` routes to `sendRandomArtwork`.
3. `sendRandomArtwork` (`src/bot.ts:6`) takes `arguments[0]` as the tag (empty string
   means "any"), calls `ctx.pixiv.getRandomBookmark`.
4. `getRandomBookmark` asks for the bookmark *count* (cached 5 min), picks a random
   index in `[0, total)`, then fetches one bookmark at that offset.
5. Empty result means either "no bookmark with this tag" or "no bookmarks at all" —
   the two templates differ.
6. Success rewrites the preview URL to a large version and sends one photo with an HTML
   caption linking to the artwork page and the artist.

### `/login_via_cookie <cookie>`

1. The whole argument tail is joined back with spaces and stored in
   `ctx.session.cookie` *before* validation.
2. `GET /touch/ajax/user/self/status` is called with that cookie explicitly, overriding
   the axios default header (which still holds the *old* session cookie, because the
   instance was built before this handler ran).
3. `body.user_status.user_id` present → store `pixivUserId`, reply success plus a
   welcome message with the pixiv user name.
4. Otherwise clear the cookie and reply "cookie invalid".

`/logout` just sets `cookie = ''` and replies. It does not remove the session file and
does not call pixiv.

### Inline query

The grammar and branch order are documented in `COMMANDS.md`; architecturally the
interesting bits are:

* It is the only handler that answers within a hard deadline. A 5-second timer answers
  with a "Timed out" hint article and sets `cancelled`, so the real result — if it
  arrives later — is dropped instead of producing a second answer for the same query
  (which Telegram rejects).
* Any failure, including "not logged in", is swallowed into an empty result array, so
  the user sees "No results" with no explanation.
* Results are not explicitly cached by the bot, so Telegram applies its own default
  inline cache (5 minutes), which is what makes the `index` re-roll syntax feel stable.

### Artwork links and IDs

`bot.on('message')` (`src/index.ts:127`) is the "paste a link" path. It is registered
last, so command and inline-query traffic never reaches it. It matches a pixiv artwork URL
or a bare ID of five digits or more, in the text or in a photo caption, and hands the rest
of the message to `sendArtwork()` in `src/artwork.ts` as an optional page selection.

`sendArtwork` is the most involved handler in the project, so it lives in its own module:

1. Fetch metadata. Nothing usable → `artworkNotFound`, done.
2. Start a chat-action keep-alive (`ChatActionKeepAlive` in `progress.ts`) so the header
   shows "sending photo…" for the whole operation. A single `sendChatAction` would expire
   after five seconds, hence the 4-second refresh timer.
3. Ask for the page list. Age-restricted works answer 404 unless the caller is logged in;
   that failure is caught, not propagated, because the fallback is a designed path.
4. No page list → send the cover alone, then one follow-up message explaining that a login
   would unlock the rest (or that the stored cookie looks expired). Restricted covers can
   arrive as an HTML error page, so the bytes are checked before upload.
5. Otherwise download the chosen pages (default: first ten) four at a time, preferring
   bytes from the disk cache, and keep only the ones that really are images. Every cache
   miss waits for a rate-limit token, so anything beyond the burst of ten arrives at one
   page per second — see "Rate limiting" below.
6. While that runs, a temporary message reports progress (`progress.ts`), and is deleted
   in a `finally` block whether the send succeeds or not.
7. Upload in media groups of at most ten. The caption — title, artist, and the description
   inside `<blockquote expandable>` — rides on the first photo only and is trimmed to fit
   Telegram's 1024-character limit.

### Why the progress message looks the way it does

The progress message is **state based, not event based**: `update()` only records the text
the caller wants, and a 500 ms heartbeat renders it when at least 1.5 s have passed since
the last edit. That decoupling matters because the two phases report progress in completely
different units:

| Phase | Real duration on the production host | What can be observed |
| --- | --- | --- |
| Download from `i.pximg.net` | ~65 ms per 500 KB page; 9 pages in ~0.3 s with four workers | one callback per finished page — far more often than the throttle allows |
| Upload to Telegram | tens of seconds for a ten-photo group | bytes handed to the socket, sampled every 64 KB |

Download counters therefore jump straight from 0 to N (the whole transfer is shorter than
one edit interval), which is physics, not a bug.

#### Counting uploaded bytes

The Bot API has **no** upload-progress method. `sendMediaGroup` is a single request that
answers only once every photo has been processed, and there is nothing to poll in between.
What makes a percentage possible is how grammY sends files: it builds the multipart body as
a stream (`payloadToMultipartItr` → `Readable.from`) and hands it to `fetch` as the request
body. A file part may therefore be an async iterable, so `countedChunks()` in
`src/artwork.ts` yields 64 KB slices and adds to the counter only after the HTTP client has
pulled a slice. Backpressure keeps that counter in step with the socket instead of racing
ahead of it.

Consequences worth remembering:

* The number is a **share of the total bytes of the whole send**, not per photo — a media
  group is one request, so per-photo boundaries do not exist even in principle. It reads
  `Uploading 63% (1.4/2.3 MB)`.
* It saturates at 99% until the request returns. Claiming 100% while Telegram is still
  processing would be a lie the user can catch.
* It measures bytes accepted by the kernel, not acknowledged by Telegram; a few hundred KB
  of socket buffer means it can run slightly ahead of reality.
* Validation lives in `.workbuddy/test-upload-multipart.mjs`: it posts the same album to a
  fake Bot API twice, once with buffers and once with counted streams, and asserts the two
  multipart bodies are the same length and byte-identical in content.

Edits are serialised (never two in flight) and `finish()` awaits the last one before
deleting the message; otherwise the final edit races the delete and logs
`400: message to edit not found`, which is what happened before this was fixed.

`PXIMG_REVERSE_PROXY` was the previous answer to "Telegram cannot fetch `i.pximg.net`".
Uploading bytes makes it unnecessary, and the variable is no longer read.

## Caching and lifetime

There are two unrelated caches. The one below is in memory and short-lived; the other is
on disk and survives restarts.

### Metadata cache (memory)

`PixivAPI` keeps one **static** map shared by all instances (`src/pixiv-api.ts:9`).
Cache keys are built with `axios.getUri({ url, params })`, so they include the user ID
and the tag, but not the cookie. Only two methods use it:

| Method | Cached | Why |
| --- | --- | --- |
| `getBookmarkCount` | 5 min | Random picks call it on every request; the total changes slowly |
| `getTagList` | 5 min | The full public+private tag table is expensive and stable |

`getArtwork`, `getArtworkPages`, `getBookmarks` are never cached, so paging through
results always hits the network.

The cache is never evicted: entries expire logically but stay in memory for the life of
the process, and there is no size limit. Restarting drops everything, which is fine —
nothing else depends on it.

### Page cache (disk)

`src/cache.ts` stores downloaded page bytes in `cache/`, keyed by `sha1(url)` and capped by
`CACHE_MAX_MB` (default 512 MB, `0` disables it). pixiv page URLs are immutable, so entries
never go stale; only space matters, and the least recently used files are unlinked until
the total fits again. The index is in memory and rebuilt from the directory on first use,
with mtime standing in for "last used", so a restart keeps a sensible eviction order.

Two rules matter:

* It is **only used when the caller is logged in** (`ctx.session.cookie`). Otherwise a
  logged-out user could be handed restricted pages that another session had cached. Public
  artworks download fine anonymously; they just skip the cache.
* Writes and evictions run through a single promise chain, so the byte counter cannot drift
  when four downloads land at once. A failed write is logged and swallowed — a broken cache
  must never break a send.

Deleting `cache/` at any time is safe.

## Rate limiting

Every request that leaves for `pixiv.net` takes a token from one process-wide bucket
(`src/limiter.ts`). That covers image bytes as well as metadata, page lists, bookmarks and
`/login_via_cookie`, because `PixivAPI` funnels all of them through its private `get()`
helper.

| Knob | Default | Effect |
| --- | --- | --- |
| `PIXIV_REQUESTS_PER_SECOND` | `1` | Refill rate |
| `PIXIV_REQUEST_BURST` | `10` | How many requests may go out back to back |

Ten comes from measurement, not taste: pixiv is known to tolerate 30 consecutive image
fetches from this session, so ten leaves a three-fold margin while keeping the common
1–10 page artwork completely unthrottled. Past ten pages an artwork downloads at about one
page per second — a 33-page work takes roughly 23 s, which the progress message narrates.

It is a **token bucket, deliberately not a reservation queue**. If waiters booked their slot
up front, a 33-page download would reserve the next 33 seconds and an inline query arriving
in the middle would hit its five-second watchdog. With a bucket, latecomers compete for
each refilled token and are served within a second or two. The price is that ordering is
not FIFO; with at most four download workers plus the odd metadata call, starvation is not
a practical concern.

Anything that bypasses `PixivAPI` must acquire a token itself — `login()` in `src/bot.ts`
is the only such place today. `PixivAPI.getImage()` still uses bare `fetch`; it is unused,
and should not be resurrected without adding a token.

Axios has no retry of its own: `autoRetry` covers the Telegram API only, and a hung pixiv
request is bounded solely by the 30 s timeout on `getArtworkImage`. Every other pixiv call
still has **no timeout** and can quietly stall the update loop.
