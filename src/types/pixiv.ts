export interface PixivTag {
    tag: string;
    cnt: number;
}

export interface PixivArtwork {
    id: string;
    pageCount: number;
    illustType?: number;
    xRestrict?: number;
    title: string;
    description?: string;
    url?: string;
    urls?: {
        original: string;
        regular: string;
        small: string;
        thumb: string;
        mini: string;
    };
    userId: string;
    userName: string;
}

export interface PixivArtworkPage {
    width: number;
    height: number;
    urls: {
        original: string;
        regular: string;
        small: string;
        thumb_mini: string;
    };
}
