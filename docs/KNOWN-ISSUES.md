# Known Issues and Repository State

Everything below was observed by reading the working tree, not inferred from the README.
Line numbers refer to the tree as of this writing and will drift as code changes.

## Repository state

| Layer | State |
| --- | --- |
| `package.json` | `2.1.1` |
| Git `HEAD` | `bed51cd "fix crash"` (2025-08-19) — Telegraf 4, still reading the `token` file |
| Index (staged) | **First pass** of the migration: grammY swapped in, still `await readFile('token')`, no `dotenv`, no multi-page albums, no `text_link` normalizer |
| Working tree | **Second pass** on top of it: `dotenv`, `Referer`, `getArtworkPages`, `PXIMG_REVERSE_PROXY` albums, page-count captions — then a **third pass** (2026-10-30) that replaces the whole artwork path with a link handler in `src/artwork.ts` |
| `dist/` | Compiled 2025-12-18 from the working tree. A fresh build reproduces it file for file, except the stale `dist/util/telegraf.js` left over from before the swap |
| Tests | Not runnable |

A `git commit` today would commit the **first pass only** — a grammY build that still
reads the token file — and leave the second pass sitting in the working tree. That split
is the most likely reason the migration feels unfinished.

Verified by inspection rather than assumed:

* No `telegraf` reference survives in `src/`, `dist/`, `package.json` or `package-lock.json`.
* Installed tree is `grammy@1.38.4`, `@grammyjs/auto-retry@2.0.2`, `dotenv@17.2.3`;
  `telegraf`, `jest` and `ts-node` are gone from the lockfile.
* `npx tsc --noEmit` passes.
* Compiling into a scratch directory reproduces `dist/` exactly, plus the orphan
  `dist/util/telegraf.js`, which nothing imports.
* Every non-entry module imports cleanly under plain Node ESM, so the `.js`-suffixed
  import chain works without a loader. The entry point was deliberately not started: a
  second long-poller on the live token would cause `409 Conflict`.

The change set, grouped by pass:

*First pass (staged)*

* Replaces Telegraf with grammY (`Bot`, `Composer`, `bot.command`, `bot.hears`, `branch`).
* Moves the inline-query handler from `src/bot.ts` into `src/index.ts` and adds the
  artwork-ID path, the timeout watchdog and page counts.
* Adds `bot.hears(/\d+/)` and deletes `src/util/telegraf.ts`.
* Drops `jest`, `ts-node` and `@jest/globals` from `devDependencies`.

*Second pass (unstaged)*

* Reads `TOKEN` from `.env` via `dotenv` instead of the `token` file.
* Adds `Referer: https://www.pixiv.net/` to the pixiv axios instance.
* Adds `getArtworkPages()` and `PXIMG_REVERSE_PROXY`: multi-page artworks become media
  groups of up to 10 photos.
* Adds the `text_link` normalizer.
* Makes `format()` HTML-escape its substitutions.

*Third pass (unstaged, 2026-10-30)*

* Replaces `bot.hears(/\d+/)` with a `message` handler that recognises pixiv links and bare
  IDs (`src/index.ts`), delegating to the new `src/artwork.ts`.
* Downloads pages through the caller's axios instance and uploads the bytes, which retires
  `PXIMG_REVERSE_PROXY`.
* Adds page selection (`2,4`, `4-6`, `1/9`, …), the collapsible description blockquote, the
  ten-page ceiling with `+N more pages`, media groups beyond ten pages, and the
  login reminder plus magic-byte check for restricted artworks.
* Removes the double HTML escaping in inline results and exports `escapeHtml()` from
  `src/locale.ts`.
* Adds a temporary progress message (`src/progress.ts`) that is edited during transfers and
  deleted afterwards, a chat-action keep-alive so the header reads "sending photo…", and a
  size-capped disk cache (`src/cache.ts`, `CACHE_MAX_MB`) that is only consulted for
  logged-in callers.
* Drops `PXIMG_REVERSE_PROXY` from `.env`; the variable is no longer read.
* Bounds `autoRetry()` (issue 5), unwraps `BotError` in `bot.catch`, and moves startup to
  `await bot.start({ onStart })` so a failed start is logged instead of becoming an
  unhandled rejection.

Because of this, **anything you read in the GitHub history may describe Telegraf**, and
the two frameworks differ in handler signatures, filters (`::bot_command`), and chat
action API. Read the files, not the commits.

## Defects

Severity reflects user-visible impact on a live bot, not effort to fix.

### High

**1. `hears(/\d+/)` was unanchored and matched captions. — resolved 2026-10-30**
The handler was replaced by `bot.on('message')` (`src/index.ts:127`), which requires a
pixiv artwork URL or a bare ID of at least five digits. A message containing digits but no
link no longer triggers anything. Kept here because the old behaviour is easy to
reintroduce with a loose regex.

**2. A nonexistent pixiv ID crashed the handler. — resolved 2026-10-30**
`sendArtwork()` checks the metadata before touching it and replies with `artworkNotFound`
when pixiv returns nothing usable (`src/artwork.ts`).

**3. No runnable test suite.**
`test/arguments.test.js:2` imports `parse` from `../src/middleware/arguments`, but `parse`
is not exported (`src/middleware/arguments.ts:47`). `jest` and `@jest/globals` were removed
from `devDependencies`, while `package.json` still declares
`"test": "node --experimental-vm-modules node_modules/jest/bin/jest.js"`. Fix direction
(decided, see the end of this file): export `parse`, port the cases to the built-in
`node:test` runner, and point `npm test` at it — no new dependency.

**4. Double HTML escaping in inline results. — resolved 2026-10-30**
The `htmlEscape()` call sites were removed; `format()` in `src/locale.ts` is now the only
escaper. `escapeHtml()` is exported for code that needs to escape text that does not go
through `format()` (the artwork caption uses it for the description).

**5. Infinite Telegram retries. — resolved 2026-10-30**
`autoRetry()` is now called with `{ maxRetryAttempts: 3, maxDelaySeconds: 60 }`
(`src/index.ts:19`). The plugin's defaults are `Infinity` for both, and a `retry_after`
above the delay cap is now surfaced instead of waited out. Verified against the plugin:
three attempts produce four calls, and `retry_after: 120` with a 60 s cap produces one.

### Medium

**6. MarkdownV2 tag list does not escape tag names.**
`src/bot.ts:31` interpolates `tag.tag` into a code span. A tag containing a backtick (or a
stray backslash) makes Telegram reject the whole message with "can't parse entities", so
that chunk never arrives; the send error then surfaces as the generic "Unknown error"
reply, and chunks sent before it stay visible. Fix direction: escape
backticks/backslashes, or switch to HTML with `<code>`.

**7. Inline query hides its own errors.**
`src/index.ts:73` throws a bare `''` when no cookie is stored, and the catch block at
`src/index.ts:114-120` answers `[]`. Telegram renders "No results", so a logged-out user
gets no hint that they need `/login_via_cookie`. Same silence for any upstream failure.
Fix direction: answer with an explanatory article result instead of an empty array.

**8. `/logout` leaves the session file behind.**
`src/index.ts:42-45` sets `cookie = ''` but keeps `pixivUserId`. `storage.set`
(`src/storage.ts:18`) only deletes a file when the serialised value is `'{}'`, so the file
survives with an empty cookie and the pixiv user ID. Not a credential leak — the cookie is
gone — but it contradicts `/privacy`, which says the cookie is erased, and it leaves
orphan files. Fix direction: `ctx.session = {}` (and let the store unlink), or add an
explicit delete helper.

**9. A failed login can persist a bad cookie.**
`src/bot.ts:37` writes the cookie into the session *before* validating it. If the
validation request itself throws (network failure, timeout), the handler never reaches the
`cookie = ''` reset, the session middleware still saves the dirty session, and every later
command answers "cookie expired". Fix direction: validate into a local variable, assign to
the session only on success.

**10. Random picks use a stale total.**
`getRandomBookmarks` (`src/pixiv-api.ts:61-70`) computes the offset from a 5-minute-cached
`total`. Near the end of a large bookmark set, or right after unbookmarking, the page is
short or empty and the bot says "You don't have any bookmarks yet." Fix direction: on an
empty result, retry once with a fresh count, or retry at a lower offset.

**11. Non-numeric user IDs produce the generic error.**
`src/index.ts:53` and `src/index.ts:58` call `toInt()` directly instead of
`ctx.castArgument(0, toInt)`, so a bad ID throws a plain `Error` and the user sees
"Unknown error occured" rather than "Argument 1 … is invalid."

**12. The old album path sent its first page from `i.pximg.net` directly. — obsolete**
Both that code and `PXIMG_REVERSE_PROXY` are gone: the artwork handler downloads bytes and
uploads them, so no URL reaches Telegram. The proxy existed because Telegram's own fetcher
sends no `Referer` and pixiv answers 403 — a transport problem, never an authentication
one. The variable is still present in `.env` but is no longer read.

**13. Stale copy and configuration.**
* `README.md` documents `echo YOUR_BOT_TOKEN > token`, but the entry point reads
  `process.env.TOKEN` (`src/index.ts:1,17`). The `token` file is dead weight.
* `/help` says `/mytags [count = 20]` (`src/locale/en.ts:18`); the code defaults to 30
  (`src/bot.ts:22`).
* `package.json` has `"main": "index.js"` (there is no such file; the entry is
  `dist/index.js`) and a `test` script pointing at a removed dependency.
* `npm run debug` invokes `ts-node`, which is no longer installed.

### Low

**14. Non-atomic session writes.** `src/storage.ts:21` writes directly to the target file.
A crash mid-write truncates a session and the next load throws a JSON parse error inside
`SessionMiddleware`, before any handler can reply. Write to a temp file and rename.

**15. Unbounded, never-evicted cache.** `src/pixiv-api.ts:9` keeps expired entries forever.
Slow growth, bounded in practice by the number of distinct users × tags.

**16. Debug leftover.** `PixivAPI.getImage()` (`src/pixiv-api.ts:16`) is unused and logs
the whole `Response` object with `console.log`. Either delete it or move it behind a debug
flag.

**17. Shutdown does not wait.** `src/index.ts:156-157` calls `bot.stop()` without awaiting
it, so an in-flight update can be cut off and the process exit code is not meaningful.

**18. `format()` placeholder overlap.** `src/locale.ts:7` builds `/\$1/g`, which also
matches the `$1` inside `$10`. Harmless today (no template uses ten placeholders), but it
will bite whoever adds an eleventh.

**19. `text_link` rewriting uses blind string replacement.**
`src/index.ts:29-31` replaces the first occurrence of the entity text. If the same text
appears twice, or one entity's text is a substring of another, the wrong span is rewritten.
Fixing properly needs offset-aware entity slicing.

**20. `baseUrl` import in one middleware.** `src/middleware/arguments.ts:3` imports
`'src/types/context.js'`. It works only because the symbol is a type and is erased at
emit; a value import written the same way would fail at runtime.

**21. A large page selection has no ceiling.**
`parsePageSelection` accepts ranges up to 200 pages wide and the ten-page cap is skipped
whenever a selection is present. A request for `1-200` therefore downloads roughly 240 MB
and posts twenty media groups, which is exactly Telegram's per-minute ceiling for a chat —
the tail of such a request can stall behind `autoRetry()`'s backoff. The global limiter
now spreads the downloads over minutes rather than seconds, which makes hitting Telegram's
ceiling *less* likely but the request *much* longer. Consider a hard cap (say 50 pages).

**22. Inline queries now share a budget with downloads.**
`src/limiter.ts` gives all pixiv traffic one bucket (burst 10, one per second). A large
artwork download therefore delays an inline query that arrives at the same moment, and the
inline handler's five-second watchdog (`src/index.ts:71`) can fire first, showing "Timed
out" even though the query would have succeeded a moment later. This is the deliberate
trade-off of a single shared limit; if it becomes annoying, give metadata requests their
own smaller bucket instead of raising the shared rate.

## Security and privacy notes

* `data/` contains plaintext pixiv cookies for every logged-in user. It is git-ignored,
  but nothing restricts file permissions, and nothing encrypts it.
* `/privacy` promises that `/logout` erases the cookie. Issue 8 means the file and the
  pixiv user ID remain.
* Session files are keyed by Telegram user ID, so anyone with shell access to the host can
  map a Telegram account to a pixiv account. Treat host access as equivalent to those
  accounts.
* Error replies never include cookies or request URLs — keep it that way when adding
  logging.
* The bot stores no artwork data; images are sent as URLs that Telegram fetches.

## Gaps in coverage

* No tests for `PixivAPI`, the middleware chain, or any handler. The artwork path was
  exercised once with a fake context (a local, git-ignored harness), but nothing in the
  repository guards against regressions there.
* No CI, no linting, no formatting config (code style is hand-maintained 4-space indent).
* No structured logging or request IDs, so correlating a user report with a stack trace is
  manual.
* No timeout or retry policy for pixiv requests.
* No per-user rate limiting; `/random` costs two pixiv calls per invocation.
* No i18n machinery despite `src/locale/` — `Templates` is a direct re-export of `en.ts`.
* No pagination for tag lists beyond the 50-row message split.
* No graceful-degradation path when Telegram's inline cache serves stale results.

## Suggested first tasks

Ordered roughly by ratio of risk removed to code touched. None of these are commitments —
confirm with the owner before starting, and see `DEVELOPMENT.md` for the ground rules.

1. Restore a test runner and export `parse`, so parser changes stop being blind.
2. Escape tag names, or move the tag list to HTML (issue 6).
3. Make `/logout` actually delete the session file (issues 8 and 9).
4. Commit the grammY migration, or split it into reviewable commits, so `HEAD` matches
   what runs.

## Recorded decisions (not yet applied)

Settled while auditing the unfinished migration, deliberately left unimplemented: the
working tree has not been touched since.

| Decision | Detail |
| --- | --- |
| Test stack | Export `parse` from `src/middleware/arguments.ts` and port `test/arguments.test.js` to the built-in `node:test` runner, so `npm test` works with zero new dependencies. Jest is not coming back. |
| Stale copy | When work resumes, update **both** `README.md` (replace the token-file instructions with the `.env` flow) and the `/help` template (`count = 20` → the real default of 30). |
| Commit shape | Split the eventual commit in two: the framework swap, then the feature additions (`dotenv`, `Referer`, multi-page albums, `text_link`, HTML escaping). The staged index already forms the first half, so both halves exist locally. |
