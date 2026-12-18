import { createHash } from 'crypto';
import { mkdir, readdir, readFile, rename, stat, unlink, utimes, writeFile } from 'fs/promises';
import { join } from 'path';

/**
 * A size-capped on-disk cache for page images.
 *
 * pixiv serves each page from an immutable URL, so bytes can be keyed by URL and
 * kept indefinitely; the only limit is disk space. Entries live in `cache/` as
 * `<sha1>.bin`, and the least recently used ones are dropped once the total
 * exceeds `CACHE_MAX_MB` (default 512 MB, `0` disables the cache entirely).
 *
 * The index is in memory and rebuilt from the directory on first use; mtime
 * doubles as the LRU timestamp, so a restart keeps the eviction order sensible.
 */

const CacheDir = './cache';
const DefaultMaxBytes = 512 * 1024 * 1024;

interface CacheEntry {
    size: number;
    lastUsed: number;
}

const index = new Map<string, CacheEntry>();
let totalBytes = 0;
let ready: Promise<void> | null = null;
/** Serialises writes and evictions so the byte counter never drifts. */
let writeQueue: Promise<void> = Promise.resolve();

function maxBytes(): number {
    const megabytes = Number(process.env.CACHE_MAX_MB ?? '');
    if (!Number.isFinite(megabytes) || megabytes < 0) return DefaultMaxBytes;
    return Math.floor(megabytes * 1024 * 1024);
}

function keyOf(url: string): string {
    return createHash('sha1').update(url).digest('hex');
}

function pathOf(key: string): string {
    return join(CacheDir, `${key}.bin`);
}

async function init(): Promise<void> {
    if (ready) return ready;
    ready = (async () => {
        await mkdir(CacheDir, { recursive: true });
        const names = await readdir(CacheDir);
        for (const name of names) {
            if (!name.endsWith('.bin')) continue;
            const file = join(CacheDir, name);
            try {
                const info = await stat(file);
                index.set(name.slice(0, -4), { size: info.size, lastUsed: info.mtimeMs });
                totalBytes += info.size;
            } catch (ex) {
                console.error(`Skipping unreadable cache file ${name}:`, ex);
            }
        }
        await enforceLimit();
    })();
    return ready;
}

async function enforceLimit(): Promise<void> {
    const limit = maxBytes();
    if (totalBytes <= limit) return;

    const oldestFirst = [...index.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    for (const [key, entry] of oldestFirst) {
        if (totalBytes <= limit) break;
        try {
            await unlink(pathOf(key));
        } catch {
            // Already gone; the byte count still has to be corrected.
        }
        index.delete(key);
        totalBytes -= entry.size;
    }
}

/** Returns the cached bytes for a page URL, or null when it is not cached. */
export async function getCachedImage(url: string): Promise<Buffer | null> {
    if (maxBytes() <= 0) return null;
    await init();

    const key = keyOf(url);
    const entry = index.get(key);
    if (!entry) return null;

    const file = pathOf(key);
    try {
        const buffer = await readFile(file);
        entry.lastUsed = Date.now();
        void utimes(file, new Date(), new Date()).catch(() => { });
        return buffer;
    } catch {
        index.delete(key);
        totalBytes -= entry.size;
        return null;
    }
}

/** Stores page bytes. Never throws: a broken cache must not break a send. */
export function putCachedImage(url: string, buffer: Buffer): Promise<void> {
    if (maxBytes() <= 0) return Promise.resolve();

    const run = async () => {
        await init();
        const key = keyOf(url);
        const file = pathOf(key);
        const temp = `${file}.tmp`;
        try {
            await writeFile(temp, buffer);
            await unlink(file).catch(() => { });
            await rename(temp, file);
        } catch (ex) {
            console.error('Could not write to the image cache:', ex);
            await unlink(temp).catch(() => { });
            return;
        }

        const previous = index.get(key);
        if (previous) totalBytes -= previous.size;
        index.set(key, { size: buffer.length, lastUsed: Date.now() });
        totalBytes += buffer.length;
        await enforceLimit();
    };

    writeQueue = writeQueue.then(run, run);
    return writeQueue;
}

export function cacheStats() {
    return { entries: index.size, bytes: totalBytes, maxBytes: maxBytes() };
}
