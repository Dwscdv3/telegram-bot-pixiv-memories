import { Templates, format } from './locale.js';
import { pixivLimiter } from './limiter.js';
import { PixivAPI } from './pixiv-api.js';
import { MyContext } from './types/context.js';
import { toInt } from './util/convert.js';

export async function sendRandomArtwork(ctx: MyContext, isPrivate?: boolean, uid?: number) {
    const tag = ctx.arguments[0] ?? '';
    const artwork = await ctx.pixiv.getRandomBookmark({ tag, isPrivate, uid });
    if (!artwork) {
        await ctx.reply(format(tag ? Templates.tagEmpty : Templates.bookmarkEmpty, tag));
        return;
    }
    const url = PixivAPI.toLargeURL(artwork.url!);
    await ctx.replyWithPhoto(url, {
        caption: format(Templates.artwork,
            artwork.id, artwork.title, artwork.userId, artwork.userName),
        parse_mode: 'HTML',
    });
}

export async function sendTagList(ctx: MyContext, isPrivate?: boolean, uid?: number) {
    const count = ctx.arguments[0] ? ctx.castArgument(0, toInt) : 30;
    let tags = (await ctx.pixiv.getTagList({ uid, isPrivate })).slice(0, count);
    let text = format(Templates.tagListHeader, tags.length) + '\n\n';
    for (let i = 0; i < tags.length; i++) {
        if (i && i % 50 == 0) {
            await ctx.reply(text, { parse_mode: 'MarkdownV2' });
            text = '';
        }
        const tag = tags[i];
        text += `\`${tag.cnt.toString().padStart(5)}\` \`${tag.tag}\`\n`;
    }
    await ctx.reply(text, { parse_mode: 'MarkdownV2' });
}

export async function login(ctx: MyContext) {
    ctx.session.cookie = ctx.arguments.join(' ');
    // This one bypasses PixivAPI, so it takes a token on its own.
    await pixivLimiter().acquire();
    const response = await ctx.axios.get('/touch/ajax/user/self/status', {
        headers: { 'Cookie': ctx.session.cookie },
    });
    const { user_id, user_name } = response.data?.body?.user_status;
    if (response.status == 200 && user_id) {
        ctx.session.pixivUserId = user_id;
        await ctx.reply(Templates.success);
        await ctx.reply(format(Templates.loginSuccess, user_name, user_id));
    } else {
        ctx.session.cookie = '';
        await ctx.reply(Templates.cookieInvalid);
    }
}
