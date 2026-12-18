import { Axios, AxiosRequestConfig } from 'axios';
import { pixivLimiter } from './limiter.js';
import { PixivArtwork, PixivArtworkPage, PixivTag } from './types/pixiv.js';

const CacheTTL = 5 * 60 * 1000;

export class PixivAPI {
    uid: number;
    private axios: Axios;
    private static cache: { [key: string]: { time: number, body: any } } = {};

    constructor(axios: Axios, uid: number) {
        this.axios = axios;
        this.uid = uid;
    }

    /**
     * Every request to pixiv goes through here. The limiter is global, so a
     * burst of image fetches cannot starve the metadata calls that inline
     * queries depend on — and cannot trip pixiv's anti-bot either.
     */
    private async get(url: string, config?: AxiosRequestConfig) {
        await pixivLimiter().acquire();
        return this.axios.get(url, config);
    }

    async getImage(url: string): Promise<Response> {
        const response = await fetch(url, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/96.0.4664.110 Safari/537.36',
                'Referer': 'https://www.pixiv.net/',
            }
        });
        console.log(response);
        return response;
    }

    async getArtwork(pid: number): Promise<PixivArtwork> {
        return (await this.get(`/ajax/illust/${pid}`)).data.body;
    }

    async getArtworkPages(pid: number): Promise<PixivArtworkPage[]> {
        return (await this.get(`/ajax/illust/${pid}/pages`)).data.body;
    }

    /**
     * Fetches one page as bytes. The CDN rejects requests without the pixiv
     * Referer (and without a browser UA), both of which the axios instance
     * already carries, so no extra headers are needed here.
     */
    async getArtworkImage(url: string): Promise<Buffer> {
        const response = await this.get(url, {
            responseType: 'arraybuffer',
            timeout: 30_000,
        });
        return Buffer.from(response.data);
    }

    async getBookmarks({
        isPrivate = false,
        tag = '',
        index = 0,
        count = 20,
        uid = this.uid,
    } = {}): Promise<PixivArtwork[]> {
        return (await this.get(`/ajax/user/${uid}/illusts/bookmarks`, {
            params: {
                tag,
                offset: index,
                limit: count,
                rest: isPrivate ? 'hide' : 'show',
            },
        })).data.body.works;
    }

    async getBookmark({
        isPrivate = false,
        tag = '',
        index = 0,
        uid = this.uid,
    } = {}) {
        return (await this.getBookmarks({ tag, isPrivate, uid, index, count: 1 }))[0];
    }

    async getRandomBookmarks({
        isPrivate = false,
        tag = '',
        count = 4,
        uid = this.uid,
    } = {}) {
        const total = await this.getBookmarkCount({ tag, isPrivate, uid });
        const index = Math.floor(Math.random() * total);
        return await this.getBookmarks({ tag, isPrivate, uid, index, count });
    }

    async getRandomBookmark({
        isPrivate = false,
        tag = '',
        uid = this.uid,
    } = {}) {
        return (await this.getRandomBookmarks({ tag, isPrivate, uid, count: 1 }))[0];
    }

    async getBookmarkCount({
        isPrivate = false,
        tag = '',
        uid = this.uid,
    } = {}): Promise<number> {
        return (await this.cachedRequest(`/ajax/user/${uid}/illusts/bookmarks`, {
            tag,
            offset: 0,
            limit: 1,
            rest: isPrivate ? 'hide' : 'show',
        })).body.total;
    }

    async getTagList({ uid = this.uid, isPrivate = false } = {}): Promise<PixivTag[]> {
        return (await this.cachedRequest(`/ajax/user/${uid}/illusts/bookmark/tags`))
            .body[isPrivate ? 'private' : 'public']
            .sort((a: { cnt: number; }, b: { cnt: number; }) => b.cnt - a.cnt);
    }

    private async cachedRequest(url: string, params?: object) {
        const key = this.axios.getUri({ url, params });
        let body: any;
        if (PixivAPI.cache[key] && Date.now() - PixivAPI.cache[key].time < CacheTTL) {
            body = PixivAPI.cache[key].body;
        } else {
            PixivAPI.cache[key] = {
                time: Date.now(),
                body: body = (await this.get(url, { params })).data,
            }
        }
        return body;
    }

    static toLargeURL(url: string) {
        return url
            .replace(/(?<=pximg.net\/).+(?=\/img\/)/, 'img-master')
            .replace('custom', 'master')
            .replace('square', 'master');
    }

    static toThumbURL(url: string) {
        return url.replace(/(?<=\/c\/).+?(?=\/)/, '260x260_80');
    }

    static toPixivCatURL(url: string) {
        return url.replace('i.pximg.net', 'i.pixiv.cat');
    }
}
