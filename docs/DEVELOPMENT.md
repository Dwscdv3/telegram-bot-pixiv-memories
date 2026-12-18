# Development Guide

`telegram-bot-pixiv-memories` is a Telegram bot that pulls random artworks out of a
pixiv account's bookmarks — the account owner's public bookmarks, their private
bookmarks, or somebody else's public bookmarks. It also lists the most-used bookmark
tags, answers inline queries in any chat, and renders an artwork when it is handed a
bare pixiv ID.

There is no database. Each Telegram user's pixiv cookie is kept in one small JSON file
under `data/`, named after their Telegram user ID, and every pixiv request is made with
that cookie. In other words the product is a thin Telegram shell over the pixiv web
AJAX endpoints, plus a bit of presentation work.

> **Read [`KNOWN-ISSUES.md`](./KNOWN-ISSUES.md) before touching code.**
> The published GitHub history stops at v2.1.1, which is Telegraf-based. The working
> tree on the maintainer's machine contains an unreleased migration to grammY, and
> `dist/` is already compiled from that newer code. If you assume the wrong HTTP
> framework, nothing else here will line up.

## Document map

| File | What it covers |
| --- | --- |
| `DEVELOPMENT.md` (this file) | Stack, setup, configuration, layout, conventions, rules for agents |
| [`ARCHITECTURE.md`](./ARCHITECTURE.md) | Middleware pipeline, session/storage model, error taxonomy, request flows |
| [`COMMANDS.md`](./COMMANDS.md) | Every command, argument grammar, inline-query grammar, text handlers, templates |
| [`PIXIV-API.md`](./PIXIV-API.md) | pixiv endpoints used, auth model, caching, URL rewriting, failure modes |
| [`KNOWN-ISSUES.md`](./KNOWN-ISSUES.md) | Repository state, defects with evidence, gaps, suggested first tasks |

## Stack

| Component | Version | Notes |
| --- | --- | --- |
| Node.js | >= 18 (verified on 22.22.2) | ESM; uses global `fetch`; no build step for dependencies |
| TypeScript | 5.9.3 | `strict`, `module: Node16`, `target: ES2020`, `lib: ESNext` |
| grammY | 1.38.4 | Working tree only — GitHub `HEAD` is Telegraf 4 |
| @grammyjs/auto-retry | 2.0.2 | Telegram API retries, bounded at 3 attempts / 60 s |
| axios | 1.13.2 | One instance per update, pointed at `https://www.pixiv.net/` |
| dotenv | 17.2.3 | Loads `.env` from the current working directory |

No test runner, no linter, no CI, no logging library. Output is `console.log` /
`console.error`.

## Quick start

```bash
npm install

# Bot token from @BotFather. Required: the Bot constructor throws without it.
echo 'TOKEN=123456:ABC-DEF...' > .env

npm run build     # npx tsc  -> dist/
npm start         # node dist/index.js
```

For development, the supported loop is still build-then-run; running `src/` directly
needs a TypeScript loader (`tsx`/`ts-node`) that is no longer a dependency, and Node's
built-in type stripping does not rewrite the `.js` specifiers this project relies on.
`npm run debug` is broken for the same reason — see `KNOWN-ISSUES.md`.

Start the process **from the repository root**. Both `.env` and `data/` are resolved
relative to the current working directory, not to the source file.

## Configuration

| Variable | Required | Meaning |
| --- | --- | --- |
| `TOKEN` | yes | Telegram bot token. Read once at startup (`src/index.ts:17`). |
| `CACHE_MAX_MB` | no | Upper bound for the on-disk page cache in `cache/`, in megabytes. Defaults to 512; `0` disables caching entirely. |
| `PIXIV_REQUESTS_PER_SECOND` | no | Refill rate of the global pixiv token bucket. Defaults to `1`. Applies to *every* request to pixiv.net, images included. |
| `PIXIV_REQUEST_BURST` | no | Bucket capacity, i.e. how many requests may go out back to back. Defaults to `10`. |

`.env`, `token`, `data/`, `cache/` and `dist/` are git-ignored. Keep it that way.

`PXIMG_REVERSE_PROXY` no longer exists. It belonged to the era when the bot handed image
URLs to Telegram, which fetches without a `Referer`; the artwork handler now downloads and
uploads bytes itself. If the variable is still in an old `.env`, it is simply ignored.

A legacy `token` file still sits in the working tree and is still described by
`README.md`, but nothing reads it any more — the entry point switched to
`dotenv` + `process.env.TOKEN`. Do not "restore" the file-based token.

## Repository layout

```
src/
  index.ts                     Bot construction, middleware wiring, all handlers
  bot.ts                       Shared handler bodies: random artwork, tag list, login
  artwork.ts                   Sends an artwork by ID: page selection, downloads, caption
  cache.ts                     Size-capped on-disk cache for page bytes (CACHE_MAX_MB)
  progress.ts                  Temporary progress message (heartbeat) + chat-action keep-alive
  limiter.ts                   Process-wide token bucket guarding every pixiv request
  pixiv-api.ts                 PixivAPI class: endpoints, TTL cache, URL rewriting
  storage.ts                   File-backed key/value store used for sessions
  locale.ts                    Templates lookup + format() with HTML escaping
  locale/en.ts                 All user-facing strings (single locale, no switching)
  middleware/error-handler.ts  UserError type + top-level catch-all reply
  middleware/session.ts        Per-Telegram-user session load/save with dirty check
  middleware/axios-instance.ts Per-update axios instance bound to pixiv.net
  middleware/arguments.ts      Command argument parser + argument validation helpers
  middleware/pixiv-api.ts      Attaches ctx.pixiv, maps pixiv 401/403 to a user message
  types/context.ts             MyContext augmentation (the contract every handler sees)
  types/session.ts             MySession shape: { cookie, pixivUserId }
  types/pixiv.ts               pixiv response shapes we rely on
  util/convert.ts              toInt()
test/
  arguments.test.js            Parser tests — currently not runnable
dist/                          tsc output; git-ignored; never hand-edit
data/                          Session files; git-ignored; runtime state, must persist
cache/                         Cached page images; git-ignored; safe to delete
```

## Build and verification

```bash
npx tsc --noEmit     # type check only, touches nothing
npm run build        # emit dist/
node dist/index.js   # smoke test; requires a valid TOKEN and Telegram reachability
```

`tsc` compiles everything under the project except `node_modules` (there is no
`include` list), so a stray `.ts` file anywhere becomes part of `dist/`.

There is no automated test suite in practice: `test/arguments.test.js` imports a
`parse` symbol that is no longer exported, and `jest` is gone from
`devDependencies`. Until that is repaired, a change is only "verified" if it type-checks
*and* you exercised the affected command against a test bot.

## Common change recipes

| Goal | Where to touch |
| --- | --- |
| Reword a reply | `src/locale/en.ts`. Keep `$0`-style placeholders and any MarkdownV2 escaping. |
| Add a command | Add a template, then register it in `authorizedCommands` (`src/index.ts:47`) if it needs a cookie, or directly on `bot` if it does not. |
| Change argument rules | `src/middleware/arguments.ts` for parsing, then `assertArgumentsAtLeast` / `ctx.castArgument` at the call site. Add a case to `test/arguments.test.js`. |
| Add a pixiv endpoint | A method on `PixivAPI` (`src/pixiv-api.ts`) that returns `response.data.body`; add the response shape to `src/types/pixiv.ts`. |
| Extend inline queries | The single handler at `src/index.ts:65`; branch order is significant, so place narrower conditions earlier. |
| Change how images are sent | `src/artwork.ts` — downloads, grouping and captions all live there. |
| Adjust what a link message accepts | `src/index.ts:127` (URL/ID matching) and `parsePageSelection` in `src/artwork.ts`. |
| Change what is stored per user | `MySession` (`src/types/session.ts`) plus the loader in `src/middleware/session.ts`. Existing files simply lack the new field, and it reads as `undefined` at runtime — handle that case explicitly. |

## Conventions

**Module system.** `"type": "module"` plus `module: Node16` means every *relative*
import must carry the `.js` extension, even in TypeScript (`./bot.js`, not `./bot`).
Forgetting it compiles but fails at runtime with `ERR_MODULE_NOT_FOUND`.

**Do not use `baseUrl` imports.** `src/middleware/arguments.ts:3` imports
`'src/types/context.js'`. It only survives because the symbol is a type and gets
erased at emit time. Anything value-imported that way will break at runtime; use a
relative path instead.

**Context augmentation.** New per-update helpers go on `MyContext`
(`src/types/context.ts`) and are attached by a middleware, never inside handlers.
Handlers can then assume the field exists.

**Middleware order is behaviour.** Each middleware wraps everything registered after
it: the session loader must come before anything that reads `ctx.session`, the axios
factory before anything that calls pixiv, and the error handler before all of them.
Reorder with care and re-read `ARCHITECTURE.md`.

**Strings.** All user-facing text lives in `src/locale/en.ts`. Handlers format it with
`format(Templates.x, ...)`, which HTML-escapes every substitution. Do not inline prose
in handlers, and do not pre-escape values that go through `format()` — it will
double-escape (there is already one instance of this in the inline-query path).

**Parse modes.** Every message declares its `parse_mode` explicitly. `HTML` for
captions and artwork links, `MarkdownV2` for the tag list. `format()` escapes for HTML
only; it must not be used to interpolate dynamic content into a MarkdownV2 template.
See `COMMANDS.md` for the reserved-character trap in the tag list.

**Rate limits.** The only outbound protection is `autoRetry`, and it is deliberately
bounded. There is no `@grammyjs/transformer-throttler` and no per-user `@grammyjs/ratelimiter`:
updates are handled one at a time, and a large page selection can reach Telegram's
twenty-messages-per-minute ceiling, at which point the send fails after three retries
rather than queueing. If the per-request caps are ever raised, add a throttler first.

**Errors.** Expected, user-visible failures throw `UserError` (or a subclass such as
`CommandNotEnoughArgumentsError`) whose message is a finished, human-readable string.
Anything else is treated as a bug: logged with `console.error` and replaced by a
generic apology. Never leak a cookie or a raw axios error into a reply.

## Rules for automated agents

These exist because this bot runs against real accounts and a live token.

1. **Do not rewrite `README.md`.** The owner maintains it. If a change makes the README
   wrong, report it; do not edit it unasked.
2. **Never commit or print secrets.** `.env`, `token`, `data/` and `dist/` are
   git-ignored on purpose. Session files contain live pixiv cookies in plaintext —
   never echo them into logs, issues, chat transcripts, or documentation, and never
   paste a real cookie into a test fixture.
3. **Do not hand-edit `dist/`.** It is generated. Change `src/`, rebuild, and keep
   `dist/` out of commits (it is ignored).
4. **Verify with `npx tsc --noEmit` before and after a change.** The project is
   `strict`; a clean type check is the only automated signal available.
5. **One poller per token.** The bot uses long polling. Starting a second instance with
   the same token causes `409 Conflict` and both sides start dropping updates.
6. **Do not restart production processes, touch hosts, or rotate credentials** unless
   explicitly asked. Operational details for the live deployment are deliberately kept
   out of this repository.
7. **Update `docs/` in the same change** as any behaviour change, and add newly
   discovered defects to `KNOWN-ISSUES.md` rather than leaving them in a commit
   message.
8. **Do not invent a data migration.** `data/` holds other people's sessions; treat any
   bulk rewrite of it as destructive and ask first.
