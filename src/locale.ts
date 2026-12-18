import * as en from './locale/en.js';

export const Templates = en.Templates;

export function format(template: string, ...args: any[]): string {
    for (let i = 0; i < args.length; i++) {
        template = template.replace(new RegExp(`\\$${i}`, 'g'),
                                    escapeHtml(args[i].toString()));
    }
    return template;
}

export function escapeHtml(str: string) {
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}
