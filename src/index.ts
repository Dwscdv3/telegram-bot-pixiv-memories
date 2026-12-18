import 'dotenv/config.js'
import { Bot, Composer } from 'grammy';
import { autoRetry } from '@grammyjs/auto-retry';
import ErrorHandlerMiddleware from './middleware/error-handler.js';
import SessionMiddleware from './middleware/session.js';
import AxiosInstanceMiddleware from './middleware/axios-instance.js';
import ArgumentsMiddleware, { assertArgumentsAtLeast } from './middleware/arguments.js';
import PixivAPIMiddleware from './middleware/pixiv-api.js';
import { format, Templates } from './locale.js';
import { MyContext } from './types/context.js';
import { login, sendRandomArtwork, sendTagList } from './bot.js';
import { extractArtworkRequest, sendArtwork } from './artwork.js';
import { toInt } from './util/convert.js';
import { InlineQueryResult, InlineQueryResultArticle } from 'grammy/types';
import { PixivArtwork } from './types/pixiv.js';
import { PixivAPI } from './pixiv-api.js';

const bot = new Bot<MyContext>(process.env.TOKEN!);

// Bounded on purpose. The plugin defaults to retrying forever (and to waiting out a
// `retry_after` of up to an hour), which is fatal here: updates are handled one at a
// time, so a single stuck call stalls every other user.
bot.api.config.use(autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 60 }));

bot.use(ErrorHandlerMiddleware);
bot.use(SessionMiddleware);
bot.use(AxiosInstanceMiddleware);
bot.on('::bot_command', ArgumentsMiddleware);
bot.use(PixivAPIMiddleware);
bot.on('::text_link', async (ctx, next) => {
    ctx.entities('text_link').forEach(e => {
        if (ctx.msg.caption) {
            ctx.msg.caption = ctx.msg.caption.replace(e.text, `[${e.text}](${e.url})`);
        } else {
            ctx.msg.text = ctx.msg.text!.replace(e.text, `[${e.text}](${e.url})`);
        }
    });
    await next();
});

bot.command('start', async ctx => await ctx.reply(Templates.start));
bot.command('help', async ctx => await ctx.reply(Templates.help));
bot.command('privacy', async ctx => await ctx.reply(Templates.privacy));

bot.command('login_via_cookie', assertArgumentsAtLeast(1), login);
bot.command('logout', async ctx => {
    ctx.session.cookie = '';
    await ctx.reply(Templates.success);
});

const authorizedCommands = new Composer<MyContext>();
authorizedCommands
    .command('random', async ctx => await sendRandomArtwork(ctx))
    .command('random_private', async ctx => await sendRandomArtwork(ctx, true))
    .command('random_from_user',
        assertArgumentsAtLeast(1),
        async ctx => await sendRandomArtwork(ctx, false, toInt(ctx.arguments.shift()!)))
    .command('mytags', async ctx => sendTagList(ctx))
    .command('mytags_private', async ctx => sendTagList(ctx, true))
    .command('theirtags',
        assertArgumentsAtLeast(1),
        async ctx => await sendTagList(ctx, false, toInt(ctx.arguments.shift()!)));

bot.on('::bot_command')
    .branch(async ctx => !!ctx.session.cookie,
        authorizedCommands,
        async ctx => await ctx.reply(Templates.requireLogin));

bot.on('inline_query', async ctx => {
    let cancelled = false;
    const watchdog = setTimeout(() => {
        cancelled = true;
        ctx.answerInlineQuery([inlineQueryPrompt('Timed out')], { cache_time: 0 })
            .catch(console.error);
    }, 5000);
    try {
        if (!ctx.session?.cookie) throw '';
        const queries = ctx.inlineQuery.query.split(/\s/);
        const [visibility, search] = queries;
        const index = parseInt(queries[2]);
        let results: InlineQueryResult[] = [];
        const pid = parseInt(queries[0].match(/\d+/)?.[0]!);
        if (pid) {
            const artwork = await ctx.pixiv.getArtwork(pid);
            results = [artworkToInlineQueryResult(artwork)];
        } else if (queries.length >= 3) {
            const artworks = isNaN(index)
                ? await ctx.pixiv.getRandomBookmarks({
                    tag: search == 'all' ? undefined : search,
                    isPrivate: visibility == 'private',
                    count: 4,
                })
                : await ctx.pixiv.getBookmarks({
                    tag: search == 'all' ? undefined : search,
                    isPrivate: visibility == 'private',
                    count: 4,
                    index,
                });
            results = artworks.map(artworkToInlineQueryResult);
        } else if (visibility == 'public' || visibility == 'private') {
            results = (await ctx.pixiv.getTagList({
                isPrivate: visibility == 'private',
            })).filter(tag => search?.length ? tag.tag.includes(search) : true)
                .slice(0, 50)
                .map(tag => inlineQueryPrompt(tag.tag, tag.cnt.toString()));
        } else if (queries.length <= 1) {
            results = [
                inlineQueryPrompt('public'),
                inlineQueryPrompt('private'),
                inlineQueryPrompt('https://www.pixiv.net/artworks/12345678'),
                inlineQueryPrompt('12345678'),
            ];
        }
        clearTimeout(watchdog);
        if (!cancelled) {
            await ctx.answerInlineQuery(results);
        }
    } catch (ex) {
        console.error(ex);
        clearTimeout(watchdog);
        if (!cancelled) {
            await ctx.answerInlineQuery([], { cache_time: 0 });
        }
    }
});

bot.on('message', async ctx => {
    const text = ctx.msg?.text ?? ctx.msg?.caption;
    if (!text) return;

    const request = extractArtworkRequest(text);
    if (!request) return;

    await sendArtwork(ctx, request.pid, request.pages);
});

bot.catch(err => {
    // `err` is a BotError; the useful parts are the update it came from and the cause.
    console.error(`Error while handling update ${err.ctx.update.update_id}:`, err.error);
});

process.once('SIGINT', () => void bot.stop());
process.once('SIGTERM', () => void bot.stop());

// `start()` only resolves once the bot is stopped, so it has to come last.
await bot.start({
    onStart: me => console.log(`Bot is now online as @${me.username ?? me.id}.`),
}).catch(ex => {
    console.error('The bot could not start:', ex);
    process.exitCode = 1;
});

function inlineQueryPrompt(title: string, description?: string): InlineQueryResultArticle {
    return {
        type: 'article',
        id: 'hint_' + title.slice(0, 59).replace(/\s/g, '_'),
        title,
        description,
        input_message_content: { message_text: Templates.nopQueryResult },
    };
}

const artworkToInlineQueryResult = (artwork: PixivArtwork): InlineQueryResult => ({
    type: 'photo',
    id: artwork.id,
    thumbnail_url: artwork.urls?.thumb ?? artwork.url!,
    photo_url: artwork.urls?.regular ?? PixivAPI.toLargeURL(artwork.url!),
    title: artwork.title,
    description: artwork.userName,
    caption: format(Templates.artwork,
        artwork.id,
        artwork.title ?? '',
        artwork.userId,
        artwork.userName ?? '',
    ) + (artwork.pageCount > 1 ? `\n${artwork.pageCount} pages` : ''),
    parse_mode: 'HTML',
});
