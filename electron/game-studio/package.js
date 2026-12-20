const AdmZip = require('adm-zip');
const { randomBytes } = require('node:crypto');
const { checkGame } = require('./game');

const GAME_ID = /^studio-[0-9a-f]{8}$/;
const LEGACY = '这版用的是旧接口，请让 AI 更新到新接口后再发布';
const MANIFEST_TAG = /<script\b[^>]*\bid\s*=\s*["']game-manifest["'][^>]*>([\s\S]*?)<\/script\s*>/i;
// game-platform archive.go: manifestPattern, gameIDPattern, semverPattern.
const PLATFORM_MANIFEST = /<script[^>]*\bid\s*=\s*["']game-manifest["'][^>]*>([\s\S]*?)<\/script>/i;
const PLATFORM_ID = /^[a-z0-9][a-z0-9-]{1,62}$/;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const PLATFORM_RESOURCE = /\b(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"'=]+))/gi;

const newGameId = () => `studio-${randomBytes(4).toString('hex')}`;
const gameVersion = version => `1.0.${version.version}`;

// Re-check what prepareGameArchive and validateHTMLResources would reject, before anything leaves the machine.
function platformCheck(html) {
  const match = PLATFORM_MANIFEST.exec(html);
  if (!match) throw new Error('index.html is missing game-manifest');
  const manifest = JSON.parse(match[1]);
  if (!PLATFORM_ID.test(manifest.id) || !SEMVER.test(manifest.version)) throw new Error('manifest id or version is invalid');
  for (const m of html.matchAll(PLATFORM_RESOURCE)) {
    const ref = (m[1] || m[2] || m[3] || '').trim();
    if (!ref || /^(?:#|data:|blob:|mailto:|\/bridge-api\/)/.test(ref)) continue;
    if (ref.startsWith('/') || /^https?:\/\//.test(ref)) throw new Error(`resource ${ref.slice(0, 80)} is not allowed`);
  }
  return manifest;
}

// The submitted manifest keeps only known fields, so nothing the model adds can widen permissions.
function buildPackage(version, gameId) {
  if (!GAME_ID.test(gameId)) throw new Error('游戏编号无效');
  const game = checkGame(version.html);
  if (game.api !== 2) throw new Error(LEGACY);
  const manifest = {
    id: gameId, version: gameVersion(version), title: game.title,
    description: game.description || game.title,
    ...(game.howTo && { howTo: game.howTo }),
    devices: game.devices.map(({ id, label, capability, required, model }) =>
      ({ id, ...(label && { label }), capabilities: [capability], required, ...(model && { model }) })),
    params: game.params || [],
  };
  // Escape "<" so no manifest string can close the script element.
  const json = JSON.stringify(manifest).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  const html = version.html.replace(MANIFEST_TAG, () => `<script id="game-manifest" type="application/json">${json}</script>`);
  platformCheck(html);
  const zip = new AdmZip();
  zip.addFile('index.html', Buffer.from(html, 'utf8'));
  return { html, manifest, zip: zip.toBuffer(), name: `${gameId}-${manifest.version}.zip` };
}

module.exports = { buildPackage, platformCheck, newGameId, gameVersion, GAME_ID, LEGACY };
