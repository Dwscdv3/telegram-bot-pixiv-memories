# Commands and Message Handling

Everything the bot can be asked to do, the exact argument rules, and the formatting
constraints that go with each reply.

## Command reference

`Auth` means the command is registered inside `authorizedCommands` and therefore requires
a stored pixiv cookie (`branch` on `ctx.session.cookie` in `src/index.ts:60`).

| Command | Auth | Arguments | Behaviour |
| --- | --- | --- | --- |
| `/start` | no | — | Welcome text. |
| `/help` | no | — | Full usage text. |
| `/privacy` | no | — | What is stored and how to erase it. |
| `/login_via_cookie` | no | `<cookie>` (required, at least one token) | Stores the cookie, validates it against pixiv, keeps or clears it. |
| `/logout` | no | — | Sets the stored cookie to an empty string and replies `✅`. |
| `/random` | yes | `[tag]` | One random artwork from the caller's public bookmarks. |
| `/random_private` | yes | `[tag]` | Same, from private bookmarks. |
| `/random_from_user` | yes | `<pixiv user id>` `[tag]` | One random artwork from another user's public bookmarks. |
| `/mytags` | yes | `[count]`, default 30 | Most-used tags in public bookmarks, with counts. |
| `/mytags_private` | yes | `[count]`, default 30 | Same, private bookmarks. |
| `/theirtags` | yes | `<pixiv user id>` `[count]` | Same, another user's public bookmarks. |

Notes:

* A tag containing spaces must be quoted: `/random "blue archive"`. See the parser below.
* `/login_via_cookie` consumes the whole argument tail and joins it with single spaces, so
  quoting the cookie is optional but harmless. It needs at least one argument
  (`assertArgumentsAtLeast(1)`).
* Unknown commands are not answered. Logged in, they fall through
  `authorizedCommands` with no match and produce silence; logged out, they hit the
  branch's else-arm and answer "You need to log in first."
* `/help` advertises `/mytags [count = 20]` while the code defaults to 30. The code is
  authoritative; the copy is stale (`KNOWN-ISSUES.md`).

## Argument parser

`parse()` in `src/middleware/arguments.ts:47` is a deliberately small tokenizer.

Rules, in order:

1. If the text does not start with `/`, return `[]`. (It is only called for command
   messages anyway.)
2. Split on `/\s/` — one character of whitespace, so runs of spaces produce empty tokens
   that are dropped at the end.
3. Drop the first token (the command itself, including any `@botname` suffix).
4. Quote grouping: if a token starts with `"`, scan forward for the first token ending
   with `"`; join the span with spaces and strip one leading and one trailing quote
   character. Unclosed quotes are left untouched, quote included.
5. Filter out empty strings.

Behaviour that the tests pin down (`test/arguments.test.js`):

| Input | Result |
| --- | --- |
| `/x` | `[]` |
| ` /x a ` (leading space) | `[]` — does not start with `/` |
| `/x abc  123` | `['abc', '123']` |
| `/x "abc d" "123  45"` | `['abc d', '123  45']` |
| `/x " abc 123 "` | `['abc', '123']` — note it splits on the inner spaces |
| `/x "abc "x" 123"` | `['abc "x', '123"']` — grouping stops at the first closing quote |
| ` /x "abc "123` | `['"abc', '"123']` — quote never closes |

Helpers installed on the context:

* `ctx.assertArgumentsAtLeast(n)` throws `CommandNotEnoughArgumentsError`, whose message
  is "This command requires n arguments, but you provided m."
* `ctx.castArgument(i, fn)` runs a conversion and wraps failures in
  `ArgumentInvalidError` ("Argument n \"value\" is invalid.").
* The standalone `assertArgumentsAtLeast(n)` is middleware sugar for the same check.

**Inconsistency to be aware of:** the ID arguments of `/random_from_user` and
`/theirtags` are converted with a bare `toInt()` call rather than through
`castArgument`, so a non-numeric ID throws a plain `Error` and the user gets the generic
"Unknown error" reply instead of the argument message.

## Inline query

Triggered by typing `@botName ...` in any chat that the bot can be used in.

The query is split with `split(/\s/)` into positional tokens, and the branches are
evaluated in this order (`src/index.ts:65-121`):

| Condition | Interpretation | Result |
| --- | --- | --- |
| first token contains a digit run | artwork reference | One photo result for that pixiv ID. Works for `12345678` and for a full `https://www.pixiv.net/artworks/12345678` URL. |
| 3+ tokens | bookmark search | `<visibility> <tag|all> [index]`. Without a numeric index: 4 random results. With an index: 4 results starting at that offset. |
| exactly 2 tokens and first is `public`/`private` | tag suggestion | Up to 50 tag articles whose name *contains* the second token. Empty second token means all tags. |
| 1 token or empty query | help | Four non-functional hints: `public`, `private`, a sample URL, a sample ID. |
| anything else (e.g. 2 tokens with an invalid visibility word) | nothing | The result array stays empty, so the user sees "No results". |

Semantics worth knowing:

* `visibility` is only compared against the literal strings `public` and `private`.
  Anything else matches no branch: with two tokens the result set is empty ("No
  results"), while a single token always lands in the hint branch regardless of its
  content. `private` maps to `rest=hide`, i.e. private bookmarks.
* `all` is a keyword for "no tag filter"; any other word is passed to pixiv as a tag.
* `search` is passed through unchanged, so multi-word tags are not supported in inline
  mode.
* Consecutive spaces produce empty tokens. `public  all` (two spaces) is three tokens
  with an empty tag and a non-numeric third token, which yields 4 *random* artworks
  instead of a tag list. Users who paste double spaces get surprising results.
* Tag articles are `InlineQueryResultArticle`s whose `input_message_content` is the
  string "This prompt is not clickable. Please type it manually." — tapping one sends
  that sentence to the chat rather than refining the query.
* Artwork results are `InlineQueryResultPhoto`s with `id = artwork.id`, a caption built
  from the artwork template plus a page count when `pageCount > 1`.
* **Login is required.** Without a cookie the handler throws, the catch block answers
  with an empty array, and Telegram shows "No results" with no explanation.
* A 5-second watchdog answers with a "Timed out" article and cancels the late answer, so
  a slow pixiv call cannot produce a duplicate answer for the same query ID.
* The bot does not set `cache_time`, so Telegram's default inline cache (~5 minutes)
  applies. That is what makes repeated identical queries stable enough for the `index`
  syntax to be usable.

## Artwork links and bare IDs

`bot.on('message')` (`src/index.ts:127`) is the "paste a link" path. It is registered
last, so commands and inline queries have already had their chance. It accepts two forms,
in the message text **or** in a photo caption:

* a pixiv artwork URL — `https://www.pixiv.net/artworks/12345678`, with or without `www.`,
  optionally with a locale segment (`/en/artworks/…`);
* a bare ID of at least five digits, at the start of the message or after whitespace.

The first match wins; everything before it is ignored. A message containing neither form
is left untouched, so ordinary chat no longer triggers artwork lookups.

### Page selection

Whatever follows the link or ID is parsed as a page list:

| Message tail | Pages sent |
| --- | --- |
| *(nothing)* | first ten, or all pages when there are ten or fewer |
| `2,4,6` | 2, 4, 6 |
| `3、5，7` | 3, 5, 7 — ideographic and full-width commas work |
| `4-6` | 4, 5, 6 |
| `1/9` | 1, 9 |
| `2 3` | 2, 3 |

`parsePageSelection` in `src/artwork.ts` handles this: 1-based, de-duplicated, sorted
ascending, out-of-range numbers dropped, reversed ranges accepted (`7-5` means 5..7), and
ranges wider than 200 pages ignored. If the selection names no page that exists, the user
gets a short refusal instead of an album.

### What is sent

* Images are downloaded server-side and uploaded as bytes. Telegram's own fetcher sends no
  `Referer`, and pixiv's CDN answers 403 without one — see `PIXIV-API.md`.
* **No selection:** at most ten photos per request, because that is Telegram's media-group
  limit. Anything withheld is reported as `+N more pages` after the description.
* **With a selection:** every requested page, split across as many groups of ten as
  needed. The ten-page cap does not apply.
* The caption rides on the first photo only:

  ```
  <a href="https://www.pixiv.net/artworks/12345678">Title</a>
  by <a href="https://www.pixiv.net/users/1234567">Artist</a>
  <blockquote expandable>description… +23 more pages</blockquote>
  ```

  The block collapses by default and expands on tap. It is omitted when the artwork has
  no description and no withheld pages.
* The description is pixiv's comment with `<br>` turned into newlines, remaining tags
  stripped, HTML entities decoded, then escaped for Telegram. It is truncated so the whole
  caption stays inside the 1024-character limit.
* Ugoira (animated) works are sent as their still cover; frames are not expanded.
* While more than one page is being transferred, a temporary message reports progress —
  `Downloading 3/9 pages…`, then `Uploading 63% (1.4/2.3 MB)… (7s)`. The download counter
  is per page; the upload counter is a share of the total bytes of the whole album, because
  the Bot API exposes no per-photo progress (see `ARCHITECTURE.md`). Edits are throttled to
  one per 1.5 s and the elapsed seconds come from a heartbeat, so the message keeps moving
  even while a ten-photo media group is on the wire. It is deleted as soon as the album is
  delivered, or the attempt fails. Single-page sends skip it, to avoid chatter.
* The bot's status shows "sending photo…" for the whole operation: `upload_photo` is
  re-sent every four seconds because Telegram drops a chat action after five.
* Pages already in the disk cache (`cache/`, capped by `CACHE_MAX_MB`) are not downloaded
  again. The cache is only used for logged-in callers — see `ARCHITECTURE.md`.
* Every pixiv request goes through a global token bucket (burst 10, then one per second).
  A ten-page artwork is therefore not slowed down at all; a 33-page selection takes about
  23 seconds, which is why the progress message keeps counting.
* Pages that fail to download are skipped. If none survives, the user gets a short apology
  rather than an empty album.

### When pixiv withholds pages

`/ajax/illust/{pid}/pages` answers **404** for age-restricted works unless the caller is
logged in, and restricted cover images come back as an HTML error page rather than an
image. The bot detects both (status code, then magic bytes) and adds one follow-up
message:

| Situation | Follow-up |
| --- | --- |
| No stored cookie, artwork claims more than one page | "…pixiv will not serve every page without a login. Send /login_via_cookie…" |
| Cookie stored, page list still refused | "…pixiv refused the page list even with your login. Your cookie may have expired…" |

Public multi-page works are readable without a login, so the reminder does not appear for
them — and the bot does not artificially hide pages from logged-out users.

`PXIMG_REVERSE_PROXY` is no longer consulted: uploading bytes supersedes the CDN rewrite.
The variable may stay in `.env`; it is simply unused.

## Templates and formatting

All copy lives in `src/locale/en.ts` as a single flat `Templates` object. There is no
locale negotiation and no pluralisation logic; every string is a finished sentence with
`$0`, `$1`, … placeholders.

`format(template, ...args)` in `src/locale.ts` replaces each `$n` globally and
**HTML-escapes** the substituted value (`&`, `<`, `>`). Consequences:

* Any template filled through `format()` is safe to send with `parse_mode: 'HTML'`.
* `format()` must not be used to inject values into MarkdownV2 text; the escaping rules
  are different and the HTML entities would appear literally.
* Callers must not escape values before passing them in — `format()` already does. The
  inline-query path used to pre-escape with `htmlEscape()`, double-escaping `&` into
  `&amp;amp;`; that call was removed, so pass raw values.
* `$1` also matches the start of `$10`, so templates with ten or more placeholders would
  corrupt on the tenth. No current template comes close.

Templates and their parse modes:

| Template | Parse mode | Used by |
| --- | --- | --- |
| `start`, `help`, `privacy` | plain text | `/start`, `/help`, `/privacy` |
| `artwork` | HTML | photo captions, inline photo results |
| `success`, `unknownError`, `cookieInvalid`, `requireLogin`, `cookieExpired` | plain text | replies |
| `argInvalid`, `argsMismatch` | plain text | argument errors |
| `loginSuccess` | HTML-safe via `format()` | after successful login |
| `tagListHeader` | MarkdownV2 | first tag-list message |
| `tagEmpty`, `bookmarkEmpty` | plain text | empty random results |
| `artworkNotFound`, `pageSelectionInvalid`, `imageDownloadFailed` | plain text | artwork path refusals |
| `pagesNeedLogin`, `pagesUnavailable` | plain text | the follow-up after a partial artwork |
| `progressDownloading`, `progressUploading` | plain text | the temporary progress message |
| `nopQueryResult` | plain text | inline hint articles |

### Tag list rendering

`sendTagList` (`src/bot.ts:21`) builds a body of backticked rows:

```
`  123` `オリジナル`
`   45` `blue archive`
```

Each tag list is capped at the requested count, then sent in chunks of 50 rows: the first
message carries the header, later messages contain rows only. Every chunk is sent with
`parse_mode: 'MarkdownV2'`.

Two traps:

* Tag names are **not** MarkdownV2-escaped. Inside a code span only backticks and
  backslashes need escaping, so a tag containing a backtick makes Telegram reject that
  chunk ("can't parse entities"). The send error propagates to the error handler, so the
  user gets a generic error reply instead of the list — or a truncated list plus an error
  when a later chunk fails.
* The header template escapes its own parentheses (`\\(Click to copy\\)`) precisely
  because MarkdownV2 requires it — keep that when editing copy.

### Captions

Artwork captions are HTML:

```
<a href="https://www.pixiv.net/artworks/12345678">Title</a>
by <a href="https://www.pixiv.net/users/1234567">Artist</a>
```

Title and artist go through `format()`, which escapes them. Telegram's caption limit is
1024 characters, which is also the effective limit on titles; nothing truncates longer
ones, so an unusually long title plus artist name can fail the send.
