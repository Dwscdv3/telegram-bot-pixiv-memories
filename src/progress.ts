import { MyContext } from './types/context.js';

/** The chat-action union, taken from grammY so it cannot drift. */
type ChatActionName = Parameters<MyContext['api']['sendChatAction']>[1];

/** Telegram tolerates roughly one edit per second per chat; stay well below that. */
const MIN_EDIT_INTERVAL_MS = 1500;
/** A chat action is dropped by Telegram after five seconds. */
const CHAT_ACTION_REFRESH_MS = 4000;
/** How often the message is re-rendered, even when no progress event arrives. */
const TICK_MS = 500;
/** Do not bother appending an elapsed time to the very first state. */
const ELAPSED_MIN_SECONDS = 2;

/**
 * A single throwaway chat message that is edited while a download progresses
 * and deleted afterwards.
 *
 * Updates are *state based*, not event based: callers push the text they want to
 * see and a heartbeat re-renders it, so the message keeps moving even during a
 * long stretch without callbacks (a ten-photo media group takes many seconds to
 * upload while reporting progress exactly once).
 *
 * Edits are serialised — never more than one in flight — and throttled, because
 * Telegram allows roughly one edit per second per chat. Every failure is
 * swallowed: progress reporting must never break the send.
 */
export class ProgressMessage {
    private messageId: number | null = null;
    private chatId: number | null = null;
    /** Latest text a caller asked for. */
    private desired: string | null = null;
    /** Text currently visible in the chat. */
    private shown = '';
    private lastEditAt = 0;
    private lastError = '';
    private inFlight: Promise<void> | null = null;
    private readonly startedAt = Date.now();
    private heartbeat: NodeJS.Timeout | null = null;
    private closed = false;

    private constructor(private readonly ctx: MyContext) { }

    static async start(ctx: MyContext, text: string): Promise<ProgressMessage> {
        const progress = new ProgressMessage(ctx);
        try {
            const message = await ctx.reply(text);
            progress.messageId = message.message_id;
            progress.chatId = message.chat.id;
            progress.desired = text;
            progress.shown = text;
            progress.lastEditAt = Date.now();
        } catch (ex) {
            // Without a message there is nothing to edit; stay inert.
            console.error('Could not post the progress message:', ex);
            progress.closed = true;
            return progress;
        }
        progress.heartbeat = setInterval(() => void progress.pump(), TICK_MS);
        progress.heartbeat.unref();
        return progress;
    }

    /** Records the newest state. Rendering happens on the next tick. */
    update(text: string): void {
        if (this.closed) return;
        this.desired = text;
        void this.pump();
    }

    private async pump(): Promise<void> {
        if (this.closed || this.inFlight) return;
        if (this.messageId === null || this.chatId === null || this.desired === null) return;

        const now = Date.now();
        if (now - this.lastEditAt < MIN_EDIT_INTERVAL_MS) return;

        const text = this.render(this.desired);
        if (text === this.shown) return;

        this.shown = text;
        this.lastEditAt = now;
        const chatId = this.chatId;
        const messageId = this.messageId;
        this.inFlight = (async () => {
            try {
                await this.ctx.api.editMessageText(chatId, messageId, text);
            } catch (ex) {
                this.reportOnce(ex);
            } finally {
                this.inFlight = null;
            }
        })();
        await this.inFlight;
    }

    /** Appends how long the user has been waiting, so the message visibly moves. */
    private render(text: string): string {
        const seconds = Math.floor((Date.now() - this.startedAt) / 1000);
        return seconds >= ELAPSED_MIN_SECONDS ? `${text} (${seconds}s)` : text;
    }

    private reportOnce(ex: unknown): void {
        const message = ex instanceof Error ? ex.message : String(ex);
        if (message === this.lastError) return;
        this.lastError = message;
        console.error('Progress update failed:', ex);
    }

    async finish(): Promise<void> {
        this.closed = true;
        if (this.heartbeat) {
            clearInterval(this.heartbeat);
            this.heartbeat = null;
        }
        // Let an edit already on the wire land before removing the message,
        // otherwise it fails with "message to edit not found".
        if (this.inFlight) await this.inFlight.catch(() => undefined);
        if (this.messageId === null || this.chatId === null) return;
        try {
            await this.ctx.api.deleteMessage(this.chatId, this.messageId);
        } catch (ex) {
            console.error('Could not delete the progress message:', ex);
        }
    }
}

/**
 * Keeps Telegram showing "sending photo…" under the bot's name for the whole
 * operation. The action expires after five seconds, so it is refreshed on a
 * timer rather than sent once.
 */
export class ChatActionKeepAlive {
    private timer: NodeJS.Timeout | null = null;
    private stopped = false;

    private constructor(private readonly ctx: MyContext, private readonly action: ChatActionName) { }

    static start(ctx: MyContext, action: ChatActionName = 'upload_photo'): ChatActionKeepAlive {
        const keepAlive = new ChatActionKeepAlive(ctx, action);
        void keepAlive.send();
        keepAlive.timer = setInterval(() => void keepAlive.send(), CHAT_ACTION_REFRESH_MS);
        keepAlive.timer.unref();
        return keepAlive;
    }

    private async send(): Promise<void> {
        if (this.stopped) return;
        try {
            await this.ctx.replyWithChatAction(this.action);
        } catch {
            // A missing chat action is cosmetic; never let it fail the send.
        }
    }

    stop(): void {
        this.stopped = true;
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }
}
