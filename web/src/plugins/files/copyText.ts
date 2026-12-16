import { basename } from '@nota-bene/shared/paths';
import { t, toast, projectFileUrl } from '@/sdk';
import { loadText, type Loaded } from './view/useFileLoad.ts';

/**
 * Puts a file's text on the clipboard and says so in a toast (issue 777). `text` may still be loading: Safari lets a
 * click write the clipboard later only through a ClipboardItem made during it.
 */
export async function copyText(name: string, text: string | Promise<string>): Promise<void> {
  try {
    if (typeof text !== 'string' && typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text.then((s) => new Blob([s], { type: 'text/plain' })) })]);
    } else await navigator.clipboard.writeText(await text);
    toast(t('codeCopied'), name);
  } catch (e) {
    toast(t('codeCopyFail'), e instanceof Error ? e.message : '');
  }
}

const why = (l: Exclude<Loaded, { s: 'text' }>): string =>
  l.s === 'error' ? l.message : t(l.s === 'binary' ? 'binary' : l.s === 'tooLarge' ? 'tooLarge' : l.s === 'sourceGone' ? 'sourceGone' : 'fileGone');

/** A tree row's file, fetched as its tab would and copied. */
export const copyFile = (path: string, src: string): Promise<void> =>
  copyText(basename(path), loadText(projectFileUrl(path, src), new AbortController().signal, src !== 'here')
    .then((l) => (l.s === 'text' ? l.text : Promise.reject(new Error(why(l))))));
