// Launch only the same isolated lab window used by the game library.
const { app } = require('electron');
const path = require('node:path');
const { launch } = require('../electron/game-lab');
app.setPath('userData', path.join(app.getPath('appData'), 'UnderSilicon-LocalLab'));
app.whenReady().then(() => launch()).catch(error => {
  console.error(error);
  app.exit(1);
});
app.on('window-all-closed', () => app.quit());
