'use strict';
const $ = id => document.getElementById(id);
const command = window.lab.command;
let state = { rows: [], addresses: [] };
let selected;
let running;
let pairing;
let request = 0;
function notice(text) {
  $('notice').textContent = text || '';
  $('notice').hidden = !text;
}
function report(error) {
  const message = error.message.replace(/^Error invoking remote method .*?: Error: /, '');
  if ($('pair').open) $('pairError').textContent = message;
  else notice(message);
}
function action(id, fn) {
  $(id).onclick = async () => {
    try { await fn(); } catch (error) { report(error); }
  };
}
function closeGame() {
  request++;
  $('stage').querySelector('iframe')?.remove();
  $('blank').hidden = false;
  running = null;
}
function render(next = state) {
  if (next.root !== state.root) { closeGame(); selected = null; }
  state = next;
  if (!state.sharing) pairing = null;
  $('qrArea').hidden = !pairing;
  const rows = state.rows;
  const row = rows.find(r => r.folder === selected) || rows.find(r => !r.error) || rows[0];
  selected = row?.folder;
  $('root').textContent = $('root').title = state.root || '';
  $('watch').textContent = state.root ? (state.watching ? '监听中' : '手动刷新') : '';
  $('forget').disabled = $('refresh').disabled = !state.root;
  $('count').textContent = `游戏目录  /  ${rows.length}`;
  const query = $('search').value.trim().toLowerCase();
  const list = rows.filter(r => `${r.title} ${r.id} ${r.folder}`.toLowerCase().includes(query));
  $('rows').replaceChildren(...list.map(r => {
    const item = document.createElement('button');
    item.textContent = r.title || r.folder;
    item.setAttribute('aria-current', r === row);
    const info = document.createElement('small');
    info.textContent = r.error ? '检查失败' : `${r.mode === 'host' ? '托管' : '页面'} · ${r.version} ${state.sharing === r.id ? '· 共享中' : ''}`;
    if (r.error) info.className = 'invalid';
    item.append(info);
    item.onclick = () => { if (r.folder !== selected) closeGame(); selected = r.folder; render(); };
    return item;
  }));
  if (query && !list.length) $('rows').textContent = '没有匹配的游戏';
  const changed = running && running.hash !== row?.hash;
  const valid = row && !row.error;
  $('run').disabled = $('export').disabled = !valid;
  $('share').disabled = !valid && !pairing;
  $('share').textContent = pairing ? '管理共享' : '手机试玩';
  $('name').textContent = row?.title || row?.folder || '游戏预览';
  $('version').textContent = valid ? `${row.id} · ${row.hash.slice(0,8)}` : '';
  $('end').disabled = !running;
  $('run').textContent = changed ? '重载新版' : running ? '重新运行' : '运行';
  $('first').textContent = valid ? '启动虚拟预览' : '选择文件夹';
  $('blank').querySelector('h2').textContent = valid ? row.title : state.root ? '未找到可用游戏' : '尚未打开游戏';
  $('blank').querySelector('p').textContent = valid ? `${row.id}  /  v${row.version}` : '单款游戏 · 游戏总目录 · 游戏仓库';
  notice(state.error || row?.error || (changed ? '文件已变化，当前运行仍使用旧快照。' : ''));
  $('run').onclick = async () => {
    const ticket = ++request;
    try {
      const html = await command('preview', row.id, row.hash);
      if (ticket !== request) return;
      const frame = document.createElement('iframe');
      frame.sandbox = 'allow-scripts';
      frame.title = '游戏调试';
      frame.srcdoc = html;
      closeGame();
      $('blank').hidden = true;
      $('stage').append(frame);
      running = row;
      render();
    } catch (error) { report(error); }
  };
  action('export', async () => {
    if (await command('export', row.id, row.hash)) notice('已导出 ZIP');
  });
  action('share', () => {
    $('paired').textContent = `共享游戏：${state.sharing || row.id}`;
    $('generate').hidden = $('address').hidden = !!state.sharing;
    $('address').replaceChildren(...state.addresses.map(ip => new Option(ip === '127.0.0.1' ? 'USB · ADB' : ip, ip)));
    $('pairError').textContent = '';
    $('pair').showModal();
  });
  action('generate', async () => {
    $('generate').disabled = true;
    $('pairError').textContent = '';
    try {
      const result = await command('pair', row.id, row.hash, $('address').value);
      if (!result) return;
      pairing = result;
      $('generate').hidden = $('address').hidden = true;
      $('qr').src = result.qr;
      $('expiry').textContent = `有效至 ${new Date(result.expires).toLocaleTimeString()}`;
      $('paired').textContent = `共享游戏：${row.id}`;
      $('copy').textContent = '复制配对码';
      render(await command('list'));
    } finally { $('generate').disabled = false; }
  });
}
action('close', () => $('pair').close());
action('copy', async () => { await command('copy'); $('copy').textContent = '已复制'; });
action('disconnect', async () => { render(await command('unpair')); $('pair').close(); });
action('choose', async () => render(await command('choose')));
action('first', () => ($('run').disabled ? $('choose') : $('run')).click());
action('end', () => { closeGame(); render(); });
for (const name of ['forget', 'refresh']) action(name, async () => render(await command(name)));
$('search').oninput = () => render();
window.lab.listen(render);
command('list').then(render).catch(report);
