import axios from 'axios';
import { InputFile } from 'grammy';
import { InputMediaPhoto } from 'grammy/types';
import { getCachedImage, putCachedImage } from './cache.js';
import { escapeHtml, format, Templates } from './locale.js';
import { PixivAPI } from './pixiv-api.js';
import { ChatActionKeepAlive, ProgressMessage } from './progress.js';
import { MyContext } from './types/context.js';
import { PixivArtwork, PixivArtworkPage } from './types/pixiv.js';

/** Telegram rejects a media group with more than ten items. */
const MAX_MEDIA_GROUP = 10;
/** Telegram's caption limit, counted after HTML parsing. */
const MAX_CAPTION_LENGTH = 1024;
/** pixiv is not a bulk host; four parallel downloads is plenty. */
const FETCH_CONCURRENCY = 4;

interface DownloadedPage {
    buffer: Buffer;
    /** 1-based page number, used for the upload filename. */
    page: number;
}

/** Matches a pixiv artwork URL, with or without scheme, www and locale segment. */
const ARTWORK_URL = /(?<![a-z0-9.-])(?:https?:\/\/)?(?:www\.)?pixiv\.net\/(?:[a-z]{2}\/)?artworks\/(\d+)/i;
/** Matches a bare artwork ID of at least five digits at a word boundary. */
const ARTWORK_ID = /(?:^|\s)(\d{5,})(?!\d)/;

export interface ArtworkRequest {
    pid: number;
    /** 1-based pages, empty when the message did not ask for specific ones. */
    pages: number[];
}

/**
 * Extracts an artwork reference from a message: a pixiv link, or a bare ID.
 * Returns null when the message is not about an artwork, so ordinary chat
 * never reaches pixiv.
 */
export function extractArtworkRequest(text: string): ArtworkRequest | null {
    const match = ARTWORK_URL.exec(text) ?? ARTWORK_ID.exec(text);
    if (!match) return null;

    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) return null;

    return { pid, pages: parsePageSelection(text.slice(match.index + match[0].length)) };
}

/**
 * Parses the "1,3,5-7" tail that may follow an artwork link.
 * Accepts ASCII and full-width commas, ideographic commas, slashes and spaces.
 * Returns 1-based page numbers, de-duplicated and ascending.
 */
export function parsePageSelection(rest: string): number[] {
    const pages = new Set<number>();
    for (const token of rest.split(/[\s,，、/]+/)) {
        if (!token) continue;
        const single = /^(\d{1,4})$/.exec(token);
        if (single) {
            pages.add(Number(single[1]));
            continue;
        }
        const range = /^(\d{1,4})(?:-|~|\.\.)(\d{1,4})$/.exec(token);
        if (range) {
            const from = Number(range[1]);
            const to = Number(range[2]);
            // Refuse absurd ranges like 1-9999 rather than hammering pixiv.
            if (Math.abs(to - from) > 200) continue;
            for (let i = Math.min(from, to); i <= Math.max(from, to); i++) pages.add(i);
        }
    }
    return [...pages].filter(page => page > 0).sort((a, b) => a - b);
}

/**
 * Sends an artwork by pixiv ID, downloading the image bytes with the caller's
 * pixiv session so that the CDN receives the Referer it insists on.
 *
 * With no explicit `selection`, at most ten pages are sent and the caption
 * reports how many were left out. With a selection, every requested page is
 * sent — split across several media groups when it exceeds Telegram's limit.
 */
export async function sendArtwork(ctx: MyContext, pid: number, selection: number[]): Promise<void> {
    const artwork = await ctx.pixiv.getArtwork(pid);
    if (!artwork?.id) {
        await ctx.reply(format(Templates.artworkNotFound, pid));
        return;
    }

    // Telegram drops a chat action after five seconds, so keep refreshing it:
    // the header shows "sending photo…" for the whole download and upload.
    const action = ChatActionKeepAlive.start(ctx);
    try {
        await deliverArtwork(ctx, artwork, pid, selection);
    } finally {
        action.stop();
    }
}

/** Downloads and sends the pages of an artwork whose metadata is already known. */
async function deliverArtwork(
    ctx: MyContext,
    artwork: PixivArtwork,
    pid: number,
    selection: number[],
): Promise<void> {
    const isAnimation = artwork.illustType === 2;
    const pageCount = artwork.pageCount || 1;

    let pages: PixivArtworkPage[] = [];
    if (!isAnimation && pageCount > 1) {
        try {
            pages = await ctx.pixiv.getArtworkPages(pid);
        } catch (ex) {
            // Age-restricted works answer 404 here unless the caller is logged in.
            if (!isPageListDenied(ex)) throw ex;
        }
    }

    if (!pages.length) {
        await sendFirstPageOnly(ctx, artwork, pageCount, isAnimation);
        return;
    }
    const available = pages.length;
    let indices: number[];
    let hiddenCount = 0;

    if (selection.length) {
        indices = selection.filter(page => page <= available).map(page => page - 1);
        if (!indices.length) {
            await ctx.reply(format(Templates.pageSelectionInvalid, available));
            return;
        }
    } else {
        const take = Math.min(available, MAX_MEDIA_GROUP);
        indices = Array.from({ length: take }, (_, i) => i);
        hiddenCount = available - take;
    }

    // The cache is only consulted for logged-in callers: an anonymous user must not
    // receive restricted bytes that somebody else's session fetched earlier.
    const useCache = Boolean(ctx.session.cookie);
    const total = indices.length;
    const progress = total > 1
        ? await ProgressMessage.start(ctx, format(Templates.progressDownloading, 0, total))
        : null;

    try {
        const photos = await downloadPages(ctx, pages, indices, useCache, done => {
            progress?.update(format(Templates.progressDownloading, done, total));
        });
        if (!photos.length) {
            await ctx.reply(Templates.imageDownloadFailed);
            return;
        }

        await sendPhotos(ctx, pid, photos, buildCaption(artwork, hiddenCount), (sent, total) => {
            // Never claim 100%: the last bytes are still in flight, and Telegram
            // has yet to answer. The message disappears right after that anyway.
            const percent = Math.min(99, Math.floor(sent / total * 100));
            progress?.update(format(
                Templates.progressUploading, percent, toMegabytes(sent), toMegabytes(total)));
        });
    } finally {
        await progress?.finish();
    }
}

/** Fallback used when pixiv will not tell us about pages 2..n. */
async function sendFirstPageOnly(
    ctx: MyContext,
    artwork: PixivArtwork,
    pageCount: number,
    isAnimation: boolean,
): Promise<void> {
    const cover = artwork.urls?.regular
        ?? (artwork.url ? PixivAPI.toLargeURL(artwork.url) : undefined);
    if (!cover) {
        await ctx.reply(format(Templates.artworkNotFound, artwork.id));
        return;
    }

    let buffer: Buffer | null = null;
    try {
        buffer = await loadPage(ctx, cover, Boolean(ctx.session.cookie));
    } catch (ex) {
        console.error(`Failed to download the cover of ${artwork.id}:`, ex);
    }

    const delivered = !!buffer && isImage(buffer);
    if (delivered) {
        await ctx.replyWithPhoto(new InputFile(buffer!, `pixiv-${artwork.id}-p1.jpg`), {
            caption: buildCaption(artwork, 0),
            parse_mode: 'HTML',
        });
    }

    if (!isAnimation && pageCount > 1) {
        const template = ctx.session.cookie ? Templates.pagesUnavailable : Templates.pagesNeedLogin;
        await ctx.reply(format(template, pageCount));
    } else if (!delivered) {
        await ctx.reply(Templates.imageDownloadFailed);
    }
}

async function downloadPages(
    ctx: MyContext,
    pages: PixivArtworkPage[],
    indices: number[],
    useCache: boolean,
    onProgress?: (done: number) => void,
): Promise<DownloadedPage[]> {
    const results: (Buffer | null)[] = new Array(indices.length).fill(null);
    let cursor = 0;
    let done = 0;

    const worker = async () => {
        while (cursor < indices.length) {
            const slot = cursor++;
            const index = indices[slot];
            try {
                results[slot] = await loadPage(ctx, pages[index].urls.regular, useCache);
            } catch (ex) {
                console.error(`Failed to download page ${index + 1}:`, ex);
            }
            onProgress?.(++done);
        }
    };

    await Promise.all(
        Array.from({ length: Math.min(FETCH_CONCURRENCY, indices.length) }, worker),
    );

    const downloaded: DownloadedPage[] = [];
    for (let i = 0; i < results.length; i++) {
        const buffer = results[i];
        // pixiv answers restricted images with an HTML page, so trust the bytes, not the status.
        if (buffer && isImage(buffer)) downloaded.push({ buffer, page: indices[i] + 1 });
    }
    return downloaded;
}

/** Size of one slice handed to the HTTP client. Smaller slices, finer progress. */
const UPLOAD_CHUNK = 64 * 1024;

/**
 * Yields a page in slices and reports each one only *after* the HTTP client has
 * pulled it, so the counter follows the bytes actually handed to the socket.
 *
 * The Bot API has no upload-progress method and `sendMediaGroup` is a single
 * request, so this is the only place where per-byte feedback can come from.
 * grammY streams the multipart body (`payloadToMultipartItr` -> `Readable.from`),
 * which is what makes the counter meaningful: backpressure keeps it in step
 * with the transfer instead of racing ahead.
 */
export async function* countedChunks(buffer: Buffer, onBytes: (bytes: number) => void) {    for (let offset = 0; offset < buffer.length; offset += UPLOAD_CHUNK) {
        const end = Math.min(offset + UPLOAD_CHUNK, buffer.length);
        yield buffer.subarray(offset, end);
        onBytes(end - offset);
    }
}

function toMegabytes(bytes: number): string {
    return (bytes / (1024 * 1024)).toFixed(1);
}

async function sendPhotos(
    ctx: MyContext,
    pid: number,
    photos: DownloadedPage[],
    caption: string,
    onProgress?: (sentBytes: number, totalBytes: number) => void,
): Promise<void> {
    const filename = (page: number) => `pixiv-${pid}-p${page}.jpg`;
    const totalBytes = photos.reduce((sum, photo) => sum + photo.buffer.length, 0);
    let sentBytes = 0;
    const count = (bytes: number) => {
        sentBytes += bytes;
        onProgress?.(sentBytes, totalBytes);
    };

    if (photos.length === 1) {
        await ctx.replyWithPhoto(
            new InputFile(countedChunks(photos[0].buffer, count), filename(photos[0].page)),
            { caption, parse_mode: 'HTML' },
        );
        return;
    }

    for (let start = 0; start < photos.length; start += MAX_MEDIA_GROUP) {
        const chunk = photos.slice(start, start + MAX_MEDIA_GROUP);
        const media: InputMediaPhoto[] = chunk.map((photo, i) => {
            const item: InputMediaPhoto = {
                type: 'photo',
                media: new InputFile(countedChunks(photo.buffer, count), filename(photo.page)),
            };
            if (start === 0 && i === 0 && caption) {
                item.caption = caption;
                item.parse_mode = 'HTML';
            }
            return item;
        });
        await ctx.replyWithMediaGroup(media);
    }
}

/** Reads a page from the cache when allowed, otherwise downloads and stores it. */
async function loadPage(ctx: MyContext, url: string, useCache: boolean): Promise<Buffer> {
    if (useCache) {
        const cached = await getCachedImage(url);
        if (cached && isImage(cached)) return cached;
    }

    const buffer = await ctx.pixiv.getArtworkImage(url);
    if (useCache && isImage(buffer)) {
        await putCachedImage(url, buffer);
    }
    return buffer;
}

/**
 * Title and artist line, plus the artwork description inside a collapsible
 * blockquote. When pages were withheld, "+n more pages" is appended to the
 * description. Everything is kept inside Telegram's 1024-character caption.
 */
function buildCaption(artwork: PixivArtwork, hiddenCount: number): string {
    const header = format(
        Templates.artwork,
        artwork.id,
        clip(artwork.title ?? '', 200),
        artwork.userId,
        clip(artwork.userName ?? '', 100),
    );

    const description = cleanDescription(artwork.description);
    const overflow = hiddenCount > 0 ? `+${hiddenCount} more pages` : '';
    // The newline before the blockquote counts too.
    const wrapperLength = '<blockquote expandable></blockquote>'.length + 1;
    const budget = MAX_CAPTION_LENGTH - header.length - wrapperLength
        - (overflow ? overflow.length + 2 : 0);

    const text = description.length > budget
        ? (budget > 1 ? description.slice(0, budget - 1).trimEnd() + '…' : '')
        : description;

    const inner = [text, overflow].filter(Boolean).join('\n\n');
    return inner ? `${header}\n<blockquote expandable>${escapeHtml(inner)}</blockquote>` : header;
}

/** Turns pixiv's HTML-ish comment into plain text suitable for a caption. */
function cleanDescription(html?: string): string {
    if (!html) return '';
    const stripped = html
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(?:p|div)>/gi, '\n')
        .replace(/<[^>]*>/g, '');
    return decodeEntities(stripped)
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

const NAMED_ENTITIES: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: '\'',
    nbsp: ' ',
};

function decodeEntities(str: string): string {
    return str.replace(/&(#[xX]?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, entity: string) => {
        if (entity.startsWith('#')) {
            const hex = entity[1] === 'x' || entity[1] === 'X';
            const code = parseInt(hex ? entity.slice(2) : entity.slice(1), hex ? 16 : 10);
            return Number.isInteger(code) && code > 0 && code <= 0x10ffff
                ? String.fromCodePoint(code)
                : match;
        }
        return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
    });
}

function clip(str: string, max: number): string {
    return str.length > max ? str.slice(0, max - 1) + '…' : str;
}

/** pixiv answers 404 for the page list of age-restricted works without a login. */
function isPageListDenied(ex: unknown): boolean {
    return axios.isAxiosError(ex) && [401, 403, 404].includes(ex.response?.status ?? 0);
}

/**
 * pixiv sometimes serves an HTML login/error page with status 200, so check the
 * magic bytes instead of the content type before handing bytes to Telegram.
 */
function isImage(buffer: Buffer): boolean {
    if (buffer.length < 12) return false;
    const [a, b, c, d] = buffer;
    if (a === 0xff && b === 0xd8 && c === 0xff) return true;                // JPEG
    if (a === 0x89 && b === 0x50 && c === 0x4e && d === 0x47) return true;  // PNG
    if (a === 0x47 && b === 0x49 && c === 0x46) return true;                // GIF
    if (a === 0x52 && b === 0x49 && c === 0x46 && d === 0x46) return true;  // RIFF (WebP)
    return false;
}
