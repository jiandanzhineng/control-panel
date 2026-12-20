'use strict';

const fs = require('node:fs');
const path = require('node:path');
const read = name => fs.readFileSync(path.join(__dirname, name), 'utf8');
const bridge = read('bridge.js');
const i18n = read('../../backend/public/game-i18n.js');
const shell = read('preview.html');
const types = {
  js: 'text/javascript', css: 'text/css', json: 'application/json', txt: 'text/plain',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4',
  svg: 'image/svg+xml', jpg: 'image/jpeg', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf',
};
const json = value => JSON.stringify(value).replace(/</g, '\\u003c');

// A single immutable document works both in Electron and a bridge-free mobile WebView.
// No HTML from the project is interpolated into the trusted inspector markup.
function documentFor(pkg) {
  const { files, meta, hash } = pkg;
  const resources = Object.create(null);
  for (const [key, bytes] of files) {
    if (key === 'index.html' || key === 'game-core.js') continue;
    const ext = path.extname(key).slice(1).toLowerCase();
    resources[key] = `data:${types[ext] || `image/${ext}`};base64,${bytes.toString('base64')}`;
  }
  const data = {
    meta, hash, resources, bridge, i18n,
    html: files.get('index.html').toString(),
    core: files.get('game-core.js')?.toString(),
  };
  return shell.replace('/*LAB_DATA*/', () => json(data));
}
module.exports = { documentFor };
