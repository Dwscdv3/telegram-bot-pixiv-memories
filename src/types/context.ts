import { Context } from 'grammy';
import { Axios } from 'axios';
import { PixivAPI } from '../pixiv-api.js';
import { MySession } from './session.js';

export interface MyContext extends Context {
    session: MySession;
    axios: Axios;
    arguments: string[];
    assertArgumentsAtLeast: (count: number) => void;
    castArgument: <T>(index: number, fn: (arg: string) => T) => T;
    pixiv: PixivAPI;
}
