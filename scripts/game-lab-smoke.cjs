// Electron-only automation driver. No CDP listener, privileged JS in the game or public test HTTP API.
const { app, dialog } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { setTimeout: sleep } = require('node:timers/promises');
const { launch } = require('../electron/game-lab');
const { within } = require('../electron/game-lab/catalog');

async function until(read, label) {
  const end = Date.now() + 12000;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await sleep(100);
  }
  throw Error(`Timeout: ${label}`);
}

async function run() {
  const [source, id, scenario] = process.argv.slice(2);
  if (!source || !id) throw Error('usage: electron scripts/game-lab-smoke.cjs <folder> <game-id> [scenario.json]');
  const root = await fs.realpath(source);
  const output = await fs.mkdtemp(path.join(os.tmpdir(), 'lab-run-'));
  if (within(root, output)) throw Error('Choose a game folder outside the temporary profile');
  console.log('Report directory:', output);
  const steps = scenario ? JSON.parse(await fs.readFile(scenario, 'utf8')) : [];
  app.setPath('userData', output);
  dialog.showOpenDialog = async () => ({ filePaths: [root] });
  await app.whenReady();
  const win = await launch();
  const wc = win.webContents;
  wc.setBackgroundThrottling(false);
  const top = code => wc.executeJavaScript(code);
  const inspect = code => wc.mainFrame.frames[0].executeJavaScript(code);
  const report = [`# ${id} · 虚拟设备预览\n`];
  let index = 0;
  async function capture(label) {
    const file = `${++index}.png`;
    await sleep(240);
    await fs.writeFile(path.join(output, file), (await wc.capturePage()).resize({width:1100}).toPNG());
    report.push(`![${label}](${file})\n`);
    await fs.writeFile(path.join(output, 'report.md'), report.join('\n'));
  }
  wc.on('console-message', (_event, ...args) => {
    if (args[0] >= 2) console.warn(String(args[1]).slice(0, 200));
  });
  await until(() => top('!!window.lab && !!document.querySelector("#choose").onclick'), 'shell');
  await top('document.getElementById("choose").click()');
  const n = await until(() => top(`state.rows.findIndex(r => r.id === ${JSON.stringify(id)} && !r.error) + 1`), 'catalog');
  await top(`document.querySelectorAll("#rows button")[${n - 1}].click()`);
  await capture('打开目录并选择游戏');
  await top('document.getElementById("run").click()');
  await until(() => wc.mainFrame.frames[0]?.frames.length, 'inspector');
  await until(() => inspect('document.getElementById("logs")?.textContent.includes("READY")'), 'game bridge');
  const game = wc.mainFrame.frames[0].frames[0];
  await until(() => game.executeJavaScript('document.body?.innerText.trim() || document.querySelector("canvas")?.width'), 'game content');
  await sleep(450);
  await capture('启动本地快照');
  for (const step of steps) {
    if (step.waitMs) await sleep(step.waitMs);
    if (step.event) await inspect(`send(${JSON.stringify(step.event)})`);
    if (step.expect) await until(() => inspect(`lines.join("\\n").includes(${JSON.stringify(step.expect)})`), step.expect);
    await capture(step.label || `步骤 ${index}`);
  }
  const logs = await inspect('lines');
  console.log(logs.slice(-12));
  await fs.writeFile(path.join(output, 'logs.json'), JSON.stringify(logs, null, 2));
  await inspect('stop()');
  await capture('停止并复位模拟器');
  if (logs.some(line => line.includes('ERROR'))) throw Error('Game reported errors');
}
setTimeout(() => { console.error('Lab run exceeded 120 seconds'); app.exit(1); }, 120000).unref();
run().then(() => app.exit(0), error => { console.error(error); app.exit(1); });
