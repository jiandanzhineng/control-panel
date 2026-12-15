import { prepareGameRelease, selectGameRelease } from './gameRelease.ts';

// 托管页只接受本机页面。已知版本校验失败就交给调用方重试，不得换成其他版本。
export async function resolveGamePagePath(gameId: string): Promise<string> {
  const id = String(gameId || '').trim();
  if (!id) return '';
  try {
    const res = await fetch(`/api/games/${encodeURIComponent(id)}`);
    if (res.status === 404) return (await prepareGameRelease(id)).gamePath;
    if (!res.ok) return '';
    const meta = await res.json();
    if (!meta || (meta.id && meta.id !== id)) return '';
    const { gamePath } = await selectGameRelease(id, meta);
    return gamePath.startsWith('/games/') && !gamePath.startsWith('/games/proxy/') ? gamePath : '';
  } catch {
    return '';
  }
}

// 为游戏页面拼接托管渲染模式参数：runtime=host(本机执行) | remote(远程主控)
export function buildGameRuntimePageSrc(pagePath: string, runtime: 'host' | 'remote', locale?: string, localeTag?: string): string {
  const base = String(pagePath || '').trim();
  if (!base) return '';
  const q = new URLSearchParams();
  q.set('runtime', runtime);
  if (locale) q.set('locale', locale);
  if (localeTag) q.set('localeTag', localeTag);
  return `${base}${base.includes('?') ? '&' : '?'}${q.toString()}`;
}
