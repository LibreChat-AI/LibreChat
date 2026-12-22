import { items, places, shortcuts, mimeType, extension } from './files.ts';

/**
 * A stand-in for SharePoint's `/_layouts/15/FilePicker.aspx`: a plain file browser that speaks
 * the picker's side of the v8 messaging protocol (initialize, activate, authenticate, pick,
 * close) so the app's picker dialog runs end to end. It does not imitate Microsoft's look; the
 * header says it is a mock. It follows the `theme` option the way the real picker does.
 */
export function pickerPage({ delay, base }: { delay: number; base: string }): string {
  const data = JSON.stringify({
    delay,
    base,
    places,
    shortcuts,
    items: items.map((item) => ({
      ...item,
      type: item.folder ? 'folder' : extension(item.name),
      mime: item.folder ? undefined : mimeType(item.name),
    })),
  }).replace(/</g, '\\u003c');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>File picker (mock)</title>
<style>
  :root { --bg:#ffffff; --nav:#faf9f8; --text:#242424; --muted:#616161; --line:#e0e0e0; --hover:#f5f5f5; --on:#ebf3fc; --accent:#0f6cbd; --accent-text:#ffffff; }
  :root[data-theme=dark] { --bg:#1f1f1f; --nav:#292929; --text:#ffffff; --muted:#adadad; --line:#3d3d3d; --hover:#2e2e2e; --on:#0e2c4a; --accent:#479ef5; --accent-text:#0a0a0a; }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--text); font: 14px/20px "Segoe UI", system-ui, -apple-system, sans-serif; }
  body { display: grid; grid-template-rows: auto 1fr auto; }
  header { display: flex; align-items: center; gap: 8px; padding: 14px 20px 10px; }
  h1 { margin: 0; font-size: 18px; font-weight: 600; }
  .tag { font-size: 11px; line-height: 16px; padding: 0 6px; border-radius: 4px; border: 1px solid var(--line); color: var(--muted); }
  main { display: grid; grid-template-columns: 200px 1fr; min-height: 0; }
  nav { background: var(--nav); padding: 8px; overflow: auto; }
  nav p { margin: 12px 8px 4px; font-size: 12px; color: var(--muted); }
  nav button { display: block; width: 100%; text-align: left; border: 0; background: none; color: inherit; font: inherit; padding: 6px 8px; border-radius: 4px; cursor: pointer; }
  nav button:hover { background: var(--hover); }
  nav button[aria-current=true] { background: var(--on); font-weight: 600; }
  section { display: grid; grid-template-rows: auto 1fr; min-height: 0; }
  .bar { display: flex; align-items: center; gap: 12px; padding: 8px 16px; border-bottom: 1px solid var(--line); }
  .crumbs { flex: 1; min-width: 0; display: flex; gap: 6px; align-items: center; white-space: nowrap; overflow: hidden; }
  .crumbs button { border: 0; background: none; color: var(--accent); font: inherit; padding: 0; cursor: pointer; }
  input[type=search] { width: 180px; padding: 5px 8px; border: 1px solid var(--line); border-radius: 4px; background: var(--bg); color: inherit; font: inherit; }
  .list { overflow: auto; }
  .row { display: grid; grid-template-columns: 32px 28px minmax(0, 1fr) 90px 120px 70px; align-items: center; gap: 8px; padding: 6px 16px; border-bottom: 1px solid var(--line); cursor: default; }
  .row:hover { background: var(--hover); }
  .row.on { background: var(--on); }
  .row.head { font-size: 12px; color: var(--muted); position: sticky; top: 0; background: var(--bg); }
  .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .name button { border: 0; background: none; color: inherit; font: inherit; padding: 0; cursor: pointer; }
  .muted { color: var(--muted); font-size: 12px; }
  .icon { width: 24px; height: 24px; border-radius: 4px; display: grid; place-items: center; font-size: 9px; font-weight: 700; color: #fff; }
  .t-folder { background: #c19c00; } .t-docx { background: #185abd; } .t-xlsx { background: #107c41; } .t-pdf { background: #c4314b; }
  .t-png { background: #8764b8; } .t-md, .t-txt { background: #616161; } .t-csv { background: #0e7a0d; }
  .empty, .state { padding: 48px 16px; text-align: center; color: var(--muted); }
  footer { display: flex; align-items: center; justify-content: flex-end; gap: 8px; padding: 12px 20px; border-top: 1px solid var(--line); }
  footer span { flex: 1; color: var(--muted); }
  footer button { min-width: 80px; padding: 6px 14px; border-radius: 4px; border: 1px solid var(--line); background: var(--bg); color: inherit; font: inherit; font-weight: 600; cursor: pointer; }
  footer button.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-text); }
  footer button:disabled { opacity: .5; cursor: not-allowed; }
  @media (max-width: 640px) {
    main { grid-template-columns: 1fr; grid-template-rows: auto 1fr; }
    nav { display: flex; gap: 4px; overflow-x: auto; padding: 6px 8px; }
    nav p { display: none; }
    nav button { width: auto; white-space: nowrap; }
    .row { grid-template-columns: 28px 26px minmax(0, 1fr) 64px; }
    .row > :nth-child(5), .row > :nth-child(6) { display: none; }
    input[type=search] { width: 120px; }
  }
</style>
</head>
<body>
<header><h1 id="title">Pick files</h1><span class="tag">Mock</span></header>
<main>
  <nav id="nav" aria-label="Locations"></nav>
  <section>
    <div class="bar"><div class="crumbs" id="crumbs"></div><input id="search" type="search" placeholder="Search" aria-label="Search" /></div>
    <div class="list" id="list" role="grid"><div class="state">Loading...</div></div>
  </section>
</main>
<footer><span id="count"></span><button id="cancel" type="button">Cancel</button><button id="pick" type="button" class="primary" disabled>Select</button></footer>
<script>
(function () {
  var DATA = ${data};
  var options = {};
  try { options = JSON.parse(new URLSearchParams(location.search).get('filePicker') || '{}'); } catch (error) { options = {}; }
  var messaging = options.messaging || {};
  var selection = options.selection || {};
  var max = selection.maximumCount || 10;
  document.documentElement.setAttribute('data-theme', options.theme === 'dark' ? 'dark' : 'light');
  if (options.title) document.getElementById('title').textContent = options.title;

  var state = { place: 'me', folder: null, query: '', picked: new Map(), ready: false, busy: false };
  var port = null;
  var seq = 0;
  var waiting = new Map();

  function command(name, extra) {
    seq += 1;
    var id = 'mock-' + seq;
    return new Promise(function (resolve) {
      waiting.set(id, resolve);
      port.postMessage({ type: 'command', id: id, data: Object.assign({ command: name }, extra || {}) });
    });
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function size(bytes) {
    if (!bytes) return '';
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB';
    return (bytes / 1024 / 1024).toFixed(1) + ' MB';
  }

  function date(value) {
    return new Date(value).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  function place() {
    return DATA.places.find(function (entry) { return entry.id === state.place; });
  }

  function visible() {
    var current = place();
    var query = state.query.trim().toLowerCase();
    if (query) {
      return DATA.items.filter(function (item) { return item.type !== 'folder' && item.name.toLowerCase().indexOf(query) !== -1; });
    }
    if (current.kind === 'recent' || current.kind === 'shared') {
      return DATA.shortcuts[current.kind].map(function (id) { return DATA.items.find(function (item) { return item.id === id; }); });
    }
    return DATA.items.filter(function (item) {
      return item.drive === current.drive && (item.parent || null) === state.folder;
    });
  }

  function renderNav() {
    var nav = document.getElementById('nav');
    nav.textContent = '';
    DATA.places.forEach(function (entry, index) {
      if (index === 3) nav.appendChild(el('p', '', 'Sites'));
      var button = el('button', '', entry.name);
      button.type = 'button';
      button.setAttribute('aria-current', String(entry.id === state.place));
      button.onclick = function () { state.place = entry.id; state.folder = null; state.query = ''; document.getElementById('search').value = ''; render(); };
      nav.appendChild(button);
    });
  }

  function renderCrumbs() {
    var crumbs = document.getElementById('crumbs');
    crumbs.textContent = '';
    var root = el('button', '', place().name);
    root.type = 'button';
    root.onclick = function () { state.folder = null; render(); };
    crumbs.appendChild(root);
    if (state.folder) {
      var folder = DATA.items.find(function (item) { return item.id === state.folder; });
      crumbs.appendChild(el('span', 'muted', '/'));
      crumbs.appendChild(el('span', '', folder ? folder.name : ''));
    }
  }

  function renderList() {
    var list = document.getElementById('list');
    list.textContent = '';
    var head = el('div', 'row head');
    ['', '', 'Name', 'Modified', 'Modified by', 'Size'].forEach(function (label) { head.appendChild(el('span', '', label)); });
    list.appendChild(head);
    var rows = visible();
    if (rows.length === 0) {
      list.appendChild(el('div', 'empty', 'Nothing here yet'));
      return;
    }
    rows.forEach(function (item) {
      var on = state.picked.has(item.id);
      var row = el('div', 'row' + (on ? ' on' : ''));
      row.setAttribute('role', 'row');
      var cell = el('span');
      if (item.type !== 'folder') {
        var box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = on;
        box.disabled = !on && state.picked.size >= max;
        box.setAttribute('aria-label', item.name);
        box.onchange = function () { toggle(item); };
        cell.appendChild(box);
      }
      row.appendChild(cell);
      var icon = el('span', 'icon t-' + item.type, item.type === 'folder' ? '' : item.type.toUpperCase().slice(0, 4));
      row.appendChild(icon);
      var name = el('span', 'name');
      if (item.type === 'folder') {
        var open = el('button', '', item.name);
        open.type = 'button';
        open.onclick = function () { state.folder = item.id; render(); };
        name.appendChild(open);
      } else {
        name.textContent = item.name;
      }
      row.appendChild(name);
      row.appendChild(el('span', 'muted', date(item.modified)));
      row.appendChild(el('span', 'muted', item.author));
      row.appendChild(el('span', 'muted', size(item.size)));
      list.appendChild(row);
    });
  }

  function renderTray() {
    var count = state.picked.size;
    document.getElementById('count').textContent = count ? count + ' selected' : '';
    document.getElementById('pick').disabled = count === 0 || state.busy;
    document.getElementById('cancel').disabled = state.busy;
  }

  function render() {
    renderNav();
    renderCrumbs();
    renderList();
    renderTray();
  }

  function toggle(item) {
    if (state.picked.has(item.id)) state.picked.delete(item.id);
    else if (state.picked.size < max) state.picked.set(item.id, item);
    render();
  }

  function fail(message) {
    var list = document.getElementById('list');
    list.textContent = '';
    list.appendChild(el('div', 'state', message));
  }

  document.getElementById('search').oninput = function (event) { state.query = event.target.value; renderCrumbs(); renderList(); };
  document.getElementById('cancel').onclick = function () { command('close'); };
  document.getElementById('pick').onclick = function () {
    state.busy = true;
    renderTray();
    var picked = Array.from(state.picked.values()).map(function (item) {
      return {
        id: item.id,
        name: item.name,
        size: item.size,
        webUrl: DATA.base + '/' + encodeURIComponent(item.name),
        parentReference: { driveId: item.drive },
        file: { mimeType: item.mime },
        '@sharePoint.endpoint': DATA.base + '/_api/v2.0',
      };
    });
    command('pick', { items: picked }).then(function () { state.busy = false; renderTray(); });
  };

  var channel = new MessageChannel();
  port = channel.port1;
  port.onmessage = function (event) {
    var message = event.data || {};
    if (message.type === 'result') {
      var resolve = waiting.get(message.id);
      if (resolve) { waiting.delete(message.id); resolve(message.data || {}); }
      return;
    }
    if (message.type !== 'activate' || state.ready) return;
    state.ready = true;
    command('authenticate', { resource: DATA.base, type: 'SharePoint' }).then(function (answer) {
      if (!answer || answer.result !== 'token' || !answer.token) {
        fail('Could not sign in to SharePoint.');
        return;
      }
      setTimeout(function () {
        render();
        port.postMessage({ type: 'notification', data: { notification: 'page-loaded' } });
      }, DATA.delay);
    });
  };
  port.start();
  window.parent.postMessage({ type: 'initialize', channelId: messaging.channelId }, messaging.origin, [channel.port2]);
})();
</script>
</body>
</html>`;
}
