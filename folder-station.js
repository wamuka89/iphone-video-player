import { TransferSession } from './transfer.js';

export function setupFolderStation({ request, status, sizeText, videos, progress, storageChanged, ...callbacks }) {
  const byId = (suffix) => document.getElementById('folder-station-' + suffix);
  const report = (message, error) => status('folder-station-status', message, error);
  const selected = new Set();
  const recent = new Map();
  let entries = [];
  let connected = false;
  let selecting = false;
  let busy = false;
  let listing;
  let batch;
  let previousFiles;
  let transferError;

  const receiver = new TransferSession({
    ...callbacks, code: 'station', storageChanged,
    keepAwake: (active) => { if (active || !busy) callbacks.keepAwake(active); },
    state: ({ message, error }) => {
      if (error) transferError = message;
      report(message, error);
    },
    progress: (value) => progress(value && batch ? { ...value, ...batch } : value),
  });

  function render() {
    const saved = new Set(videos().map(({ originalName, size }) => JSON.stringify([originalName, size])));
    const received = ({ name, size }) => saved.has(JSON.stringify([name, size]));
    const visible = connected ? entries.filter(({ id }) => recent.get(id) !== 'moved') : [];
    const available = visible.filter((entry) => !received(entry));
    byId('tools').hidden = !connected;
    byId('refresh').disabled = busy;
    byId('select').disabled = busy || visible.length === 0;
    byId('select').setAttribute('aria-pressed', String(selecting));
    byId('select').textContent = selecting ? '選択を終了' : '選択';
    byId('selected').hidden = !selecting;
    byId('selected').disabled = busy || !selected.size;
    byId('all').disabled = busy || !available.length;
    byId('all').onclick = () => void receive(available);

    const list = byId('files');
    const state = JSON.stringify([busy, selecting, [...selected], visible.map((entry) => [entry, received(entry)])]);
    if (state === previousFiles) return;
    previousFiles = state;
    const groups = new Map();
    for (const entry of visible) {
      if (!groups.has(entry.folder)) groups.set(entry.folder, []);
      groups.get(entry.folder).push(entry);
    }
    list.replaceChildren(...Array.from(groups, ([folder, files]) => {
      const group = document.createElement('div');
      group.className = 'station-list';
      const title = document.createElement('h3');
      title.textContent = folder || '未分類';
      const rows = document.createElement('ul');
      rows.className = 'group';
      for (const entry of files) {
        const item = document.createElement('li');
        const control = document.createElement('button');
        control.type = 'button';
        control.className = 'row station-row';
        control.disabled = busy;
        if (selecting) control.setAttribute('aria-pressed', String(selected.has(entry.id)));
        const label = document.createElement('span');
        const detail = document.createElement('small');
        detail.textContent = [sizeText(entry.size), new Date(entry.modified).toLocaleString('ja-JP'),
          received(entry) ? '受け取り済み' : '', entry.sent || recent.has(entry.id) ? '送信済み' : '']
          .filter(Boolean).join(' · ');
        label.append(entry.name, detail);
        control.append(label);
        if (selecting) {
          const marker = document.createElement('span');
          marker.textContent = selected.has(entry.id) ? '✓' : '○';
          marker.setAttribute('aria-hidden', 'true');
          control.append(marker);
        }
        control.onclick = () => {
          if (selecting) {
            if (selected.has(entry.id)) selected.delete(entry.id);
            else selected.add(entry.id);
            render();
            list.querySelector('[data-video="' + entry.id + '"]')?.focus();
          } else void receive([entry]);
        };
        control.dataset.video = entry.id;
        item.append(control);
        rows.append(item);
      }
      group.append(title, rows);
      return group;
    }));
  }

  async function load({ announce = false } = {}) {
    if (listing || !connected) return listing;
    listing = (async () => {
      try {
        const result = await request('list');
        if (!connected) return;
        entries = result;
        const current = new Set(entries.map(({ id }) => id));
        for (const id of selected) if (!current.has(id)) selected.delete(id);
        for (const id of recent.keys()) if (!current.has(id)) recent.delete(id);
        if (announce) report(entries.length ? '' : '動画フォルダに受け取れる動画はありません。');
        render();
      } catch (error) {
        if (connected) report(error.message, true);
      }
    })();
    try { await listing; } finally { listing = null; }
  }

  async function receive(files) {
    if (busy || !connected || !files.length) return;
    busy = true;
    transferError = '';
    callbacks.keepAwake(true);
    report('動画の受信を待っています…');
    let received = 0, skipped = 0;
    render();
    try {
      for (const [index, entry] of files.entries()) {
        batch = { index: index + 1, total: files.length };
        const result = await request('receive', { id: entry.id }, { timeout: 0 });
        if (result.skipped) skipped++;
        else {
          received++;
          recent.set(entry.id, result.moved ? 'moved' : 'sent');
        }
        selected.delete(entry.id);
      }
      report([received && received + '本を保存しました。', skipped && skipped + '本の重複をスキップしました。']
        .filter(Boolean).join(' '));
    } catch (error) {
      report(transferError || (connected ? error.message : '接続が切れました。同じ動画を選ぶと保存済みの位置から再開できます。'), true);
    } finally {
      busy = false;
      callbacks.keepAwake(false);
      batch = undefined;
      render();
      await load();
    }
  }

  byId('refresh').onclick = () => void load({ announce: true });
  byId('select').onclick = () => {
    selecting = !selecting;
    selected.clear();
    render();
  };
  byId('selected').onclick = () => void receive(entries.filter(({ id }) => selected.has(id)));

  return {
    receiver,
    libraryChanged: render,
    refresh: () => { if (!busy) void load(); },
    connectionChanged: (registered, ready) => {
      const resumed = ready && !connected;
      connected = !!ready;
      if (!connected) {
        entries = [];
        selecting = false;
        selected.clear();
        recent.clear();
      }
      if (!registered) report('');
      render();
      if (resumed) void load({ announce: !busy });
    },
  };
}
