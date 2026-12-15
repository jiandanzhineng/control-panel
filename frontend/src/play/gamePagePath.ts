import { assertLocalRelease, pinnedGameUrl, type CatalogGame, type ReleaseIdentity } from './gameCatalog.ts';
import { needsGamePreparation } from './gameRelease.ts';
import { matchesRemoteRelease, type RemoteRelease } from '../remote/remoteHostLaunch.ts';

export async function readInstalledGame(id: string, release: ReleaseIdentity): Promise<(CatalogGame & { gamePath: string; params?: any[] }) | null> {
  if (release.kind === 'registry') return null;
  const response = await fetch(pinnedGameUrl(id, release));
  if (!response.ok) return null;
  const game = await response.json();
  if (!game) return null;
  assertLocalRelease(id, release, game);
  return game;
}

// 远程清单不是本机路径的依据。手机没有 release 时先找本机实际身份，再按身份验证包。
export async function readRemoteGame(id: string, remote: RemoteRelease, pinned?: ReleaseIdentity) {
  let release = pinned || remote.release;
  if (!release) {
    const response = await fetch(`/api/games/${encodeURIComponent(id)}`);
    if (!response.ok) return null;
    const local = await response.json();
    if (local?.id !== id) return null;
    release = local.release;
  }
  if (!release || !matchesRemoteRelease(release, remote)) return null;
  return readInstalledGame(id, release);
}

// 运行页/远程画面只读本机包，不负责下载或修复。
export async function resolveGamePagePath(gameId: string, release?: ReleaseIdentity, version?: string): Promise<string> {
  const id = String(gameId || '').trim();
  if (!id) return '';
  try {
    if (release) {
      const game = await readInstalledGame(id, release);
      return game && (!version || release.version === version) ? game.gamePath : '';
    }
    const plainUrl = `/api/games/${encodeURIComponent(id)}`;
    const res = await fetch(plainUrl);
    if (!res.ok) return '';
    const meta = await res.json();
    if (!meta || (meta.id && meta.id !== id) || (version && (meta.release?.version || meta.version) !== version)) return '';
    if (meta.release) return resolveGamePagePath(id, meta.release, version);
    if (needsGamePreparation(meta)) return '';
    const path = meta.gamePath;
    return typeof path === 'string' && path.startsWith('/games/') && !path.startsWith('/games/proxy/') ? path : '';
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
