'use strict';
const { app, BrowserWindow, ipcMain, dialog, session, clipboard } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { Workspace } = require('./workspace');
const { documentFor } = require('./preview');

function register(getMain) {
  let lab;
  ipcMain.handle('game-lab:open', async event => {
    const main = getMain();
    const source = process.env.VITE_DEV_SERVER_URL || process.env.FRONTEND_URL;
    if (!main || event.sender !== main.webContents || !source ||
        event.senderFrame !== event.sender.mainFrame ||
        new URL(event.senderFrame.url).origin !== new URL(source).origin) return;
    if (lab && !lab.isDestroyed()) { lab.show(); lab.focus(); return; }
    lab = await launch();
  });
}

async function launch() {
  const storage = path.join(app.getPath('userData'), 'game-lab-root.json');
  const shell = pathToFileURL(path.join(__dirname, 'lab.html')).href;
  const allowed = new Set([shell, new URL('lab.js', shell).href, new URL('lab.css', shell).href]);
  const ses = session.fromPartition('local-game-lab');
  ses.setPermissionCheckHandler(() => false);
  ses.setPermissionRequestHandler((_contents, _permission, cb) => cb(false));
  ses.webRequest.onBeforeRequest(({url}, done) => done({cancel: !allowed.has(url) && !url.startsWith('data:') && !url.startsWith('about:')}));
  const win = new BrowserWindow({
    title: '本地开发 · UnderSilicon', width: 1280, height: 820, minWidth: 900, minHeight: 580,
    autoHideMenuBar: true, backgroundColor: '#111315',
    webPreferences: {
      session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false,
      webviewTag: false, preload: path.join(__dirname, 'preload.js'),
    },
  });
  const contents = win.webContents;
  contents.setWindowOpenHandler(() => ({action: 'deny'}));
  contents.on('will-navigate', e => e.preventDefault());
  const workspace = new Workspace(state => {
    if (!win.isDestroyed()) contents.send('lab:state', state);
  });
  win.on('closed', () => workspace.close());
  const loaded = fs.readFile(storage, 'utf8').then(async raw => {
    const root = JSON.parse(raw);
    if (!win.isDestroyed() && typeof root === 'string' && path.isAbsolute(root)) await workspace.open(root);
  }).catch(() => {});
  async function confirmFiles(id, hash, action) {
    const pkg = workspace.package(id, hash);
    const names = [...pkg.files.keys()];
    const result = await dialog.showMessageBox(win, {
      title: '确认游戏资源', type: 'question',
      message: `${action}「${id}」的 ${names.length} 个文件？`,
      detail: '请确认文件夹内没有私人文件。共享期间，同名文件的修改会自动同步，新增文件需要重新配对。\n\n' + names.join('\n'),
      buttons: ['取消', action], cancelId: 0, defaultId: 0,
    });
    return !win.isDestroyed() && result.response === 1;
  }
  contents.ipc.handle('lab:command', async (event, command, id, hash, address) => {
    if (event.senderFrame !== contents.mainFrame || event.senderFrame.url !== shell) throw Error('无权访问工作区');
    await loaded;
    switch (command) {
      case 'list': return workspace.view();
      case 'refresh': return workspace.refresh();
      case 'choose': {
        const { filePaths } = await dialog.showOpenDialog(win, { title: '选择单款游戏或游戏总目录', properties: ['openDirectory'] });
        if (filePaths[0] && !win.isDestroyed()) {
          const result = await workspace.open(filePaths[0]);
          if (!result.error && result.rows.length) await fs.writeFile(storage, JSON.stringify(result.root));
        }
        return workspace.view();
      }
      case 'forget':
        workspace.close();
        await fs.rm(storage, { force: true });
        return workspace.view();
      case 'preview': return documentFor(workspace.package(id, hash));
      case 'pair':
        if (!await confirmFiles(id, hash, '共享')) return null;
        return workspace.pair(id, hash, address);
      case 'copy':
        if (workspace.sharedId) clipboard.writeText(workspace.session.code);
        return;
      case 'unpair': workspace.unpair(); return workspace.view();
      case 'export': {
        const { meta } = workspace.package(id, hash);
        if (!await confirmFiles(id, hash, '导出')) return false;
        const selected = await dialog.showSaveDialog(win, {
          defaultPath: path.join(app.getPath('downloads'), `${meta.id}-${meta.version}.zip`),
          filters: [{ name: '游戏包', extensions: ['zip'] }],
        });
        if (selected.filePath) await workspace.export(id, hash, selected.filePath);
        return !!selected.filePath;
      }
      default: throw Error('未知操作');
    }
  });
  await win.loadURL(shell);
  return win;
}

module.exports = { register, launch };
