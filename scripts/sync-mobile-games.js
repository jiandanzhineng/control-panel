#!/usr/bin/env node
'use strict';

// PC game sources are canonical. Mobile receives the same UI/assets and the same
// hosted cores byte for byte: its native host loads game-core.js as CommonJS, like PC.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ROOT = path.resolve(__dirname, '..');
const GAME_SOURCES = {
  'pressure-edging-v2': 'backend/games/pressure-edging-v2',
  'pushup-detection': 'backend/games/pushup-detection',
  'drink-pee-unlock': 'backend/games/drink-pee-unlock',
  'pelvic-training': 'backend/games/pelvic-training',
  'pressure-edging': 'backend/games/pressure-edging',
  'maid-punishment': 'backend/games/maid-punishment',
  'rc-car': 'backend/games/rc-car',
  'heart-rate-trainer': 'backend/games/heart-rate-trainer',
  'surge-edging': 'play-registry/games/surge-edging',
};
const GAME_IDS = Object.keys(GAME_SOURCES);
// Host games. Packaged cores travel with the package folder; the two legacy pages
// without game-core.js use the PC built-in fallback core, copied to mobile assets/games/cores/.
const HOST_CORES = {
  'pressure-edging-v2': ['backend/game-runtime/cores/pressure-edging-v2-core.js', './pressure-edging-v2-manifest'],
  'surge-edging': ['backend/game-runtime/cores/surge-edging-core.js', './surge-edging-manifest'],
  'maid-punishment': ['backend/games/maid-punishment/game-core.js'],
  'rc-car': ['backend/games/rc-car/game-core.js'],
  'heart-rate-trainer': ['backend/games/heart-rate-trainer/game-core.js'],
};

// Both repositories store text with LF. Keep checksums stable after a Git
// checkout even when a Windows editor writes CRLF in the canonical tree.
function readSource(file) {
  const data = fs.readFileSync(file);
  return /\.(js|json|html|css|md|txt|svg)$/i.test(file)
    ? Buffer.from(data.toString('utf8').replace(/\r\n/g, '\n')) : data;
}

// Built-in fallback core files for one host game, as [mobile path under assets/games, PC source path].
// Empty for packaged cores, which travel inside the game folder.
function fallbackCoreFiles(id) {
  const [corePath, dependency] = HOST_CORES[id] || [];
  if (!dependency) return [];
  return [
    [`cores/${path.basename(corePath)}`, path.join(ROOT, corePath)],
    [`cores/${path.basename(dependency)}.js`, path.resolve(ROOT, path.dirname(corePath), `${dependency}.js`)],
  ];
}

function sourceFiles(excluded = new Set()) {
  const activeGameIds = GAME_IDS.filter(id => !excluded.has(id));
  const files = new Map();
  function collect(dir, prefix) {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      if (item.isDirectory()) collect(path.join(dir, item.name), `${prefix}/${item.name}`);
      else files.set(`${prefix}/${item.name}`, readSource(path.join(dir, item.name)));
    }
  }
  for (const id of activeGameIds) collect(path.join(ROOT, GAME_SOURCES[id]), id);
  files.set('_shared/game-i18n.js', readSource(path.join(ROOT, 'backend/public/game-i18n.js')));
  const pressureHtml = files.get('pressure-edging-v2/index.html').toString();
  const manifest = JSON.parse(pressureHtml.match(/<script[^>]*id="game-manifest"[^>]*>([\s\S]*?)<\/script>/)[1]);
  files.set('_shared/pressure-edging-v2-manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n'));
  const hostManifests = [], renderers = {};
  for (const id of Object.keys(HOST_CORES).filter(k => !excluded.has(k))) {
    const html = files.get(`${id}/index.html`).toString();
    hostManifests.push(JSON.parse(html.match(/<script[^>]*id="game-manifest"[^>]*>([\s\S]*?)<\/script>/)[1]));
    for (const [relative, source] of fallbackCoreFiles(id)) files.set(relative, readSource(source));
    renderers[id] = {
      scripts: ['_shared/game-runtime-mobile-bridge.js', '_shared/game-i18n.js', ...(files.has(`${id}/i18n.js`) ? [`${id}/i18n.js`] : []), `${id}/game.js`],
      voices: [...files.keys()].filter(name => name.startsWith(`${id}/voices/`) && name.endsWith('.mp3')).map(name => name.slice(id.length + 1)),
    };
  }
  files.set('_shared/game-host-manifests.json', Buffer.from(JSON.stringify(hostManifests, null, 2) + '\n'));
  files.set('_shared/game-host-renderers.json', Buffer.from(JSON.stringify(renderers, null, 2) + '\n'));
  const checksums = Object.fromEntries([...files].map(([name, data]) => [name, crypto.createHash('sha256').update(data).digest('hex')]));
  files.set('_shared/shared-game-sources.json', Buffer.from(JSON.stringify({ source: 'control-panel', games: activeGameIds, files: checksums }, null, 2) + '\n'));
  return files;
}

// Older syncs wrote a generated game-core.js into the fallback-core page folders.
// Those pages have no package core on PC, so the mobile copy must not have one either.
function removeStaleCores(gamesRoot, ids, check, differences) {
  for (const id of ids) {
    if (!HOST_CORES[id] || !HOST_CORES[id][1]) continue;
    const relative = `${id}/game-core.js`;
    const target = path.join(gamesRoot, relative);
    if (!fs.existsSync(target)) continue;
    differences.push(relative);
    if (!check) fs.unlinkSync(target);
  }
}

function sync(mobileRoot, check = false, excluded = new Set()) {
  const differences = [];
  for (const [relative, data] of sourceFiles(excluded)) {
    const target = path.join(mobileRoot, 'assets/games', relative);
    if (fs.existsSync(target) && fs.readFileSync(target).equals(data)) continue;
    differences.push(relative);
    if (!check) { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, data); }
  }
  removeStaleCores(path.join(mobileRoot, 'assets/games'), GAME_IDS.filter(id => !excluded.has(id)), check, differences);
  if (check && differences.length) throw new Error(`Shared game assets differ:\n${differences.join('\n')}`);
  return differences;
}

function syncSelected(mobileRoot, selectedIds, check = false) {
  const only = new Set(selectedIds);
  const generated = sourceFiles();
  const gamesRoot = path.join(mobileRoot, 'assets/games');
  const existingSourcesPath = path.join(gamesRoot, '_shared/shared-game-sources.json');
  const existingManifestsPath = path.join(gamesRoot, '_shared/game-host-manifests.json');
  const existingRenderersPath = path.join(gamesRoot, '_shared/game-host-renderers.json');

  const existingSources = JSON.parse(fs.readFileSync(existingSourcesPath, 'utf8'));
  const existingManifests = JSON.parse(fs.readFileSync(existingManifestsPath, 'utf8'));
  const existingRenderers = JSON.parse(fs.readFileSync(existingRenderersPath, 'utf8'));

  // A selected fallback-core game also owns its assets/games/cores/* files: sync them and let --check see their drift.
  const selectedCores = new Set([...only].flatMap(id => fallbackCoreFiles(id).map(([relative]) => relative)));
  const updates = new Map();
  for (const [rel, data] of generated) {
    const top = rel.split('/')[0];
    if (only.has(top) || selectedCores.has(rel)) updates.set(rel, data);
  }

  for (const id of only) {
    if (!HOST_CORES[id]) continue;
    const html = generated.get(`${id}/index.html`).toString();
    const manifest = JSON.parse(html.match(/<script[^>]*id="game-manifest"[^>]*>([\s\S]*?)<\/script>/)[1]);
    const idx = existingManifests.findIndex(m => m.id === id);
    if (idx >= 0) existingManifests[idx] = manifest;
    else existingManifests.push(manifest);
    existingRenderers[id] = JSON.parse(generated.get('_shared/game-host-renderers.json').toString())[id];
  }

  updates.set('_shared/game-host-manifests.json', Buffer.from(JSON.stringify(existingManifests, null, 2) + '\n'));
  updates.set('_shared/game-host-renderers.json', Buffer.from(JSON.stringify(existingRenderers, null, 2) + '\n'));

  const nextGames = [...existingSources.games];
  for (const id of GAME_IDS) {
    if (only.has(id) && !nextGames.includes(id)) nextGames.push(id);
  }
  // Keep the existing key order so an unchanged --only run leaves shared-game-sources.json byte-identical.
  const digest = data => crypto.createHash('sha256').update(data).digest('hex');
  const nextFiles = {};
  for (const [key, value] of Object.entries(existingSources.files)) {
    if (updates.has(key)) nextFiles[key] = digest(updates.get(key));
    else if (!only.has(key.split('/')[0]) && !selectedCores.has(key)) nextFiles[key] = value;
  }
  for (const [rel, data] of updates) {
    if (!(rel in nextFiles)) nextFiles[rel] = digest(data);
  }
  updates.set('_shared/shared-game-sources.json', Buffer.from(JSON.stringify({
    source: 'control-panel',
    games: nextGames,
    files: nextFiles,
  }, null, 2) + '\n'));

  const differences = [];
  for (const [relative, data] of updates) {
    const target = path.join(gamesRoot, relative);
    if (fs.existsSync(target) && fs.readFileSync(target).equals(data)) continue;
    differences.push(relative);
    if (!check) { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, data); }
  }
  removeStaleCores(gamesRoot, [...only], check, differences);
  if (check && differences.length) throw new Error(`Shared game assets differ:\n${differences.join('\n')}`);
  return differences;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const mobileRoot = args.find(arg => !arg.startsWith('--'));
  if (!mobileRoot) throw new Error('Usage: node scripts/sync-mobile-games.js <mobile-repo> [--check] [--exclude=id1,id2] [--only=id1,id2]');
  const onlyArg = args.find(arg => arg.startsWith('--only='));
  const excludeArg = args.find(arg => arg.startsWith('--exclude='));
  const check = args.includes('--check');
  const changed = onlyArg
    ? syncSelected(path.resolve(mobileRoot), onlyArg.slice('--only='.length).split(',').map(s => s.trim()).filter(Boolean), check)
    : sync(path.resolve(mobileRoot), check, new Set(excludeArg ? excludeArg.slice('--exclude='.length).split(',').map(s => s.trim()).filter(Boolean) : []));
  console.log(`Shared games ${check ? 'verified' : 'synchronized'} (${changed.length} changed files).`);
}
module.exports = { HOST_CORES, sourceFiles, sync, syncSelected };
