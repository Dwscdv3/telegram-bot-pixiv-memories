/**
 * One rate limiter for every request this process sends to pixiv.
 *
 * pixiv's anti-bot measures request *rate and burstiness* per session, and the
 * artwork handler is the only heavy user (a 33-page work is 33 image fetches in
 * a row). Throttling at the HTTP layer rather than in the handler means the
 * limit also covers metadata, page lists, bookmarks and login.
 *
 * The bucket is deliberately a token bucket and not a queue of reservations:
 * a downloading artwork must not be able to reserve the next 33 seconds, or an
 * inline query would sit behind it and hit its five-second watchdog.
 */
export class TokenBucket {
    private tokens: number;
    private lastRefill = Date.now();

    constructor(
        private readonly capacity: number,
        private readonly perSecond: number,
    ) {
        this.tokens = capacity;
    }

    private refill(): void {
        const now = Date.now();
        const interval = 1000 / this.perSecond;
        const elapsed = now - this.lastRefill;
        if (elapsed < interval) return;
        const gained = Math.floor(elapsed / interval);
        this.tokens = Math.min(this.capacity, this.tokens + gained);
        this.lastRefill += gained * interval;
    }

    /** Resolves when the caller may send one request. */
    async acquire(): Promise<void> {
        for (; ;) {
            this.refill();
            if (this.tokens >= 1) {
                this.tokens -= 1;
                return;
            }
            const interval = 1000 / this.perSecond;
            const wait = Math.ceil(interval - (Date.now() - this.lastRefill));
            await new Promise(resolve => setTimeout(resolve, Math.max(20, wait)));
        }
    }
}

const DEFAULT_PER_SECOND = 1;
/**
 * Ten, not two: a 1–10 page artwork is the common case and should not feel
 * throttled at all, and 30 consecutive fetches are known to be safe for this
 * session, so ten leaves a three-fold margin before the anti-bot cares.
 */
const DEFAULT_BURST = 10;

let bucket: TokenBucket | null = null;

/**
 * The process-wide limiter. Configuration is read once, on first use:
 * `PIXIV_REQUESTS_PER_SECOND` (default 1) and `PIXIV_REQUEST_BURST` (default 10).
 */
export function pixivLimiter(): TokenBucket {
    if (!bucket) {
        const perSecond = Number(process.env.PIXIV_REQUESTS_PER_SECOND ?? DEFAULT_PER_SECOND);
        const burst = Number(process.env.PIXIV_REQUEST_BURST ?? DEFAULT_BURST);
        bucket = new TokenBucket(
            Number.isFinite(burst) && burst >= 1 ? burst : DEFAULT_BURST,
            Number.isFinite(perSecond) && perSecond > 0 ? perSecond : DEFAULT_PER_SECOND,
        );
    }
    return bucket;
}
