import { ask, askName } from './dialog.js';
import { listLibrary, saveFolder, deleteFolder, renameVideo, moveVideos,
  deleteVideo, deleteInterrupted, errorMessage } from './storage.js';

const byId = (id) => document.getElementById(id);
const dates = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium' });
const names = new Intl.Collator('ja', { numeric: true });
const specialFolders = new Map([['all', 'すべての動画'], ['uncategorized', '未分類']]);
const cancel = ['', 'キャンセル'];

function button(label, onClick) {
  const control = document.createElement('button');
  control.type = 'button';
  control.textContent = label;
  control.addEventListener('click', onClick);
  return control;
}

function titleAndDetail(title, detail) {
  const content = document.createElement('span');
  const small = document.createElement('small');
  small.textContent = detail;
  content.append(title, small);
  return content;
}

function folderIcon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', '#icon-folder');
  svg.append(use);
  return svg;
}

export class Library {
  videos = [];
  folders = [];
  folderId = '';
  selected = new Set();
  refreshVersion = 0;
  routeChange = new AbortController();

  constructor({ open, navigate, status, log, sizeText, refreshed, saveSort }) {
    Object.assign(this, { open, navigate, status, log, sizeText, refreshed });

    byId('new-folder').addEventListener('click', () => this.mutate('library-status', async () => {
      const name = await askName('新規フォルダ', '', this.routeChange.signal);
      if (name) await saveFolder(name);
    }));
    byId('folder-menu').addEventListener('click', () => this.folderMenu());
    byId('select-videos').addEventListener('click', () => {
      this.selecting = !this.selecting;
      this.selected.clear();
      this.renderVideos();
    });
    byId('move-selected').addEventListener('click', () => this.move([...this.selected]));
    byId('sort-videos').addEventListener('change', (event) => {
      saveSort(event.target.value);
      this.renderVideos();
    });
  }

  async refresh() {
    const version = ++this.refreshVersion;
    try {
      const { videos, folders, pending } = await listLibrary();
      if (version !== this.refreshVersion) return;
      this.loaded = true;
      this.videos = videos;
      this.folders = folders.sort((a, b) => names.compare(a.name, b.name));
      this.renderFolders();
      this.renderVideos();
      this.renderInterrupted(pending);
      this.refreshed();
    } catch (error) {
      if (version !== this.refreshVersion) return;
      const message = errorMessage(error);
      this.status('library-status', message, true);
      this.status('folder-status', message, true);
      this.log(`ライブラリの読み込み：${message}`);
    }
  }

  setRoute(folderId) {
    this.routeChange.abort();
    this.routeChange = new AbortController();
    this.folderId = folderId;
    this.selecting = false;
    this.selected.clear();
    this.renderVideos();
  }

  get folderNames() {
    return new Map([...specialFolders, ...this.folders.map(({ id, name }) => [id, name])]);
  }

  videosIn(folderId) {
    const result = this.videos.filter((video) => folderId === 'all' || (video.folderId ?? 'uncategorized') === folderId);
    const byDate = (a, b) => b.addedAt - a.addedAt || names.compare(a.name, b.name) || a.id.localeCompare(b.id);
    return result.sort(byId('sort-videos').value === 'name'
      ? (a, b) => names.compare(a.name, b.name) || byDate(a, b) : byDate);
  }

  renderFolders() {
    const counts = new Map();
    for (const video of this.videos) {
      const id = video.folderId ?? 'uncategorized';
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    counts.set('all', this.videos.length);
    const rows = Array.from(this.folderNames, ([id, name]) => {
      const row = document.createElement('li');
      const link = document.createElement('a');
      link.className = 'row';
      link.href = `#folder/${id}`;
      const count = document.createElement('span');
      count.className = 'trailing chevron';
      count.textContent = `${counts.get(id) ?? 0}件`;
      const title = document.createElement('span');
      title.textContent = name;
      link.append(folderIcon(), title, count);
      row.append(link);
      return row;
    });
    byId('folders').replaceChildren(...rows);
    this.status('library-status', '');
  }

  renderVideos() {
    if (!this.folderId) return;
    const name = this.folderNames.get(this.folderId);
    const videos = this.videosIn(this.folderId);
    byId('folder-title').textContent = name ?? 'フォルダ';
    byId('folder-menu').hidden = !name || specialFolders.has(this.folderId);
    byId('folder-tools').hidden = !videos.length;
    byId('select-videos').textContent = this.selecting ? '完了' : '選択';
    byId('select-videos').setAttribute('aria-pressed', String(this.selecting));
    const ids = new Set(videos.map((video) => video.id));
    for (const id of this.selected) if (!ids.has(id)) this.selected.delete(id);
    this.updateSelection();
    this.status('folder-status', !this.loaded || videos.length ? '' : name ? 'このフォルダには動画がありません。' : 'フォルダが見つかりません。');

    const rows = videos.map((video) => {
      const row = document.createElement('li');
      row.className = 'split-row';
      const detail = `${this.sizeText(video.size)} ・ ${dates.format(video.addedAt)}`;
      if (this.selecting) {
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = this.selected.has(video.id);
        input.addEventListener('change', () => {
          if (input.checked) this.selected.add(video.id);
          else this.selected.delete(video.id);
          this.updateSelection();
        });
        const label = document.createElement('label');
        label.className = 'row';
        label.append(input, titleAndDetail(video.name, detail));
        row.append(label);
      } else {
        const link = document.createElement('a');
        link.className = 'row';
        link.href = `#play/${video.id}`;
        link.append(titleAndDetail(video.name, detail));
        link.addEventListener('click', (event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          this.open(video.id, this.folderId);
        });
        const menu = button('…', () => this.videoMenu(video));
        menu.className = 'more';
        menu.setAttribute('aria-label', `「${video.name}」の操作`);
        row.append(link, menu);
      }
      return row;
    });
    byId('videos').replaceChildren(...rows);
  }

  updateSelection() {
    byId('selection-tools').hidden = !this.selecting;
    byId('selection-count').textContent = `${this.selected.size}件を選択中`;
    byId('move-selected').disabled = !this.selected.size;
  }

  renderInterrupted(pending) {
    const rows = pending.map((video) => {
      const row = document.createElement('li');
      row.className = 'split-row';
      const body = document.createElement('div');
      body.className = 'row';
      const percent = Math.floor(video.savedBytes / video.size * 100);
      const resume = video.transferId?.length === 64
        ? 'パソコンのフォルダ一覧で同じ動画を選ぶと続きから再開'
        : video.transferId
        ? 'iPhoneステーションで同じ取得項目を再送すると続きから再開'
        : '同じファイルを送るか追加すると続きから再開';
      body.append(titleAndDetail(`${video.name}（${percent}%）`, resume));
      const remove = button('削除', () => this.mutate('interrupted-status', async () => {
        const choice = await ask({ title: `「${video.name}」の途中データを削除しますか？`,
          choices: [['delete', '削除'], cancel], signal: this.routeChange.signal });
        if (choice) await deleteInterrupted(video.id);
      }));
      remove.setAttribute('aria-label', `「${video.name}」の途中データを削除`);
      row.append(body, remove);
      return row;
    });
    byId('interrupted-videos').replaceChildren(...rows);
    byId('interrupted-section').hidden = !rows.length;
  }

  folderMenu() {
    const id = this.folderId;
    const name = this.folderNames.get(id);
    const { signal } = this.routeChange;
    void this.mutate('folder-status', async () => {
      const choice = await ask({ title: name, choices: [['rename', '名前を変更'], ['delete', 'フォルダを削除'], cancel], signal });
      if (choice === 'rename') {
        const next = await askName('フォルダ名を変更', name, signal);
        if (next) await saveFolder(next, id);
      } else if (choice === 'delete') {
        const action = await ask({ title: `「${name}」を削除`, text: '中の動画をどうしますか？',
          choices: [['keep', '未分類に戻す'], ['delete', '動画も削除'], cancel], signal });
        if (action) {
          await deleteFolder(id, action === 'delete');
          if (this.folderId === id) this.navigate('#library', { replace: true });
        }
      }
    });
  }

  videoMenu(video) {
    const { signal } = this.routeChange;
    void this.mutate('folder-status', async () => {
      const choice = await ask({ title: video.name, choices: [
        ['move', 'フォルダに移動'], ['rename', '名前を変更'], ['delete', '削除'], cancel,
      ], signal });
      if (choice === 'move') {
        await this.chooseDestination([video.id], signal);
      } else if (choice === 'rename') {
        const name = await askName('動画名を変更', video.name, signal);
        if (name) await renameVideo(video.id, name);
      } else if (choice === 'delete') {
        const confirm = await ask({ title: `「${video.name}」を削除しますか？`,
          text: 'アプリに保存した動画を削除します。', choices: [['delete', '削除'], cancel], signal });
        if (confirm) await deleteVideo(video.id);
      }
    });
  }

  move(ids) {
    const { signal } = this.routeChange;
    void this.mutate('folder-status', async () => {
      if (await this.chooseDestination(ids, signal)) {
        this.selecting = false;
        this.selected.clear();
      }
    });
  }

  async chooseDestination(ids, signal) {
    const select = document.createElement('select');
    select.className = 'text-input';
    select.setAttribute('aria-label', '移動先のフォルダ');
    for (const [id, name] of this.folderNames) {
      if (id !== 'all') select.add(new Option(name, id));
    }
    if (!this.selecting) select.value = this.videos.find(({ id }) => id === ids[0])?.folderId ?? 'uncategorized';
    const destination = await ask({ title: 'フォルダに移動', input: select, choices: [['move', '移動'], cancel], signal });
    if (!destination) return false;
    await moveVideos(ids, destination === 'uncategorized' ? null : destination);
    return true;
  }

  async mutate(statusId, action) {
    this.status(statusId, '');
    try {
      await action();
      await this.refresh();
    } catch (error) {
      this.status(statusId, errorMessage(error), true);
      this.log(errorMessage(error));
    }
  }
}
