import { PART_SIZE, beginImport, errorMessage, videoInfo } from './storage.js';
import { TransferSession } from './transfer.js';
import { Player } from './player.js';
import { ScreenAwake } from './wake-lock.js';
import { Library } from './library.js';
import { ask } from './dialog.js';
import { setupCutEditor } from './cut-editor.js';
import { setupStation } from './station-ui.js';

const byId = (id) => document.getElementById(id);
const path = new URL('.', import.meta.url).pathname;
const lines = [];

function sizeText(bytes) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let index = 0;
  while (bytes >= 1024 && index < units.length - 1) {
    bytes /= 1024;
    index += 1;
  }
  return `${bytes.toLocaleString('ja-JP', { maximumFractionDigits: index ? 1 : 0 })} ${units[index]}`;
}

function log(message) {
  const time = new Date().toLocaleTimeString('ja-JP', { hour12: false });
  lines.push(`${time} ${String(message).replace(/[\r\n]+/g, ' ')}`);
  if (lines.length > 20) lines.shift();
  const output = byId('debug-log');
  output.textContent = lines.join('\n');
  output.scrollTop = output.scrollHeight;
}

function status(id, message, error = false) {
  const element = byId(id);
  element.textContent = message;
  element.hidden = !message;
  element.dataset.error = String(error);
}

function progress(id, value) {
  const element = byId(id);
  element.hidden = !value;
  if (!value) return;
  const { name, index, total, speed, percent } = value;
  element.querySelector('progress').value = percent;
  const rate = speed === undefined ? '' : ` · ${sizeText(speed)}/秒`;
  element.querySelector('p').textContent = `${index}本目 / 全${total}本 · ${percent}%${rate} · ${name}`;
}

function readSetting(key) {
  try { return localStorage.getItem(`ivp:${key}:${path}`); }
  catch (error) { log(`設定の読み込み：${errorMessage(error)}`); }
}

function saveSetting(key, value) {
  try { localStorage.setItem(`ivp:${key}:${path}`, value); }
  catch (error) { log(`設定の保存：${errorMessage(error)}`); }
}

const playbackToggle = byId('playback-toggle');
const player = new Player({
  video: byId('video'), audio: byId('audio'), log,
  status: (message, error) => status('player-status', message, error),
  show: (name) => { byId('playback-title').textContent = name || '動画'; },
  speed: (rate) => {
    for (const button of byId('speeds').querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(Number(button.dataset.rate) === rate));
    }
  },
  showAudioMode: (available, audioOnly, playing) => {
    const toggle = byId('audio-only-toggle');
    toggle.hidden = !available;
    toggle.textContent = audioOnly ? '動画再生に戻る' : '音声だけで聴く';
    byId('video').hidden = audioOnly;
    byId('audio').hidden = !audioOnly;
    const state = byId('audio-only-status');
    state.hidden = !audioOnly;
    state.textContent = playing ? '音声のみ再生中' : '音声のみモード（一時停止中）';
  },
  showPlayback: (available, playing) => {
    playbackToggle.disabled = !available;
    playbackToggle.textContent = available && playing ? '一時停止' : '再生';
  },
  onTime: () => cutEditor.sync(),
});
const cutEditor = setupCutEditor(player, status);
const awake = new ScreenAwake(byId('wake-video'), log);
const awakeActivities = new Set();

function keepAwake(activity, active) {
  if (active) awakeActivities.add(activity);
  else awakeActivities.delete(activity);
  awake.setActive(awakeActivities.size > 0);
}

for (const eventName of ['pointerup', 'touchend', 'click']) {
  byId('play-view').addEventListener(eventName, (event) => {
    if (event.isTrusted) player.unlockAudio();
  }, { capture: true, passive: true });
}
playbackToggle.addEventListener('click', () => player.togglePlayback());
byId('audio-only-toggle').addEventListener('click', () => player.toggleAudioOnly());
byId('speeds').addEventListener('click', (event) => {
  if (event.target instanceof HTMLButtonElement) player.setRate(Number(event.target.dataset.rate));
});

const background = byId('background-mode');
const savedBackground = readSetting('background');
background.querySelectorAll('input').forEach((input) => {
  if (input.value === savedBackground) input.checked = true;
});
player.setMethod(background.querySelector(':checked').value);
background.addEventListener('change', (event) => {
  player.setMethod(event.target.value);
  saveSetting('background', event.target.value);
});
const sort = byId('sort-videos');
if (readSetting('sort') === 'name') sort.value = 'name';
const skipDuplicates = byId('skip-duplicates');
skipDuplicates.checked = readSetting('skip-duplicates') === 'true';
skipDuplicates.addEventListener('change', () => saveSetting('skip-duplicates', skipDuplicates.checked));

const sendUrl = new URL('./index.html#send', import.meta.url);
const sendLink = byId('send-url');
sendLink.href = sendUrl;
sendLink.textContent = sendUrl.href;

async function updateStorage() {
  const element = byId('storage-info');
  try {
    const { usage, quota } = (await navigator.storage?.estimate?.()) ?? {};
    if (!Number.isFinite(usage) || !Number.isFinite(quota)) throw new Error('容量情報を取得できません。');
    element.textContent = `使用 ${sizeText(usage)} / 空き ${sizeText(Math.max(0, quota - usage))}`;
  } catch (error) {
    element.textContent = '容量情報を取得できません';
    log(errorMessage(error));
  }
}

function navigate(hash, { replace = false, state = null } = {}) {
  history[replace ? 'replaceState' : 'pushState'](state, '', hash);
  syncRoute();
}

const library = new Library({
  open: (id, folder) => {
    player.unlockAudio();
    navigate(`#play/${id}`, { state: { folder } });
  },
  navigate, status, log, sizeText,
  refreshed: () => {
    updatePlaybackNavigation();
    station.refreshFolders();
    station.libraryChanged();
  },
  saveSort: (value) => saveSetting('sort', value),
});

function updatePlaybackNavigation() {
  if (byId('play-view').hidden) return;
  const video = library.videos.find(({ id }) => id === player.id);
  const folder = video?.folderId ?? 'uncategorized';
  const siblings = library.videosIn(folder);
  const index = siblings.findIndex(({ id }) => id === player.id);
  for (const [button, sibling] of [
    [byId('previous-video'), index >= 1 ? siblings[index - 1] : undefined],
    [byId('next-video'), index >= 0 ? siblings[index + 1] : undefined],
  ]) {
    button.disabled = !sibling;
    button.onclick = sibling ? () => navigate(`#play/${sibling.id}`, { replace: true, state: history.state }) : null;
  }
  byId('back-from-play').href = video || history.state?.folder
    ? `#folder/${history.state?.folder ?? folder}` : '#library';
}

byId('back-from-play').addEventListener('click', (event) => {
  event.preventDefault();
  if (history.state?.folder) history.back();
  else navigate(event.currentTarget.hash, { replace: true });
});

let sender;
let receiver;
let receiverActive = false;
let importing = false;
let skippedCount = 0;

function storageChanged() {
  void library.refresh();
  if (!byId('settings-view').hidden) void updateStorage();
}

function recordSkipped(name) {
  skippedCount = name ? skippedCount + 1 : 0;
  status('skipped-count', skippedCount ? `${skippedCount}本の重複をスキップしました。` : '');
}

async function allowDuplicate(name, signal) {
  if (skipDuplicates.checked) return false;
  return (await ask({
    title: '同じ名前の動画がすでにあります。重複しているかもしれませんが、取り込みますか？',
    text: name, choices: [['import', '取り込む'], ['', 'スキップ']], signal,
  })) === 'import';
}

const station = setupStation({
  enabled: () => location.hash !== '#send', status, folders: () => library.folders,
  allowDuplicate, libraryChanged: storageChanged, skipped: recordSkipped, log,
  keepAwake: (active) => keepAwake('station', active),
  folderOptions: {
    sizeText, videos: () => library.videos, allowDuplicate, storageChanged, skipped: recordSkipped, log,
    progress: (value) => progress('folder-station-progress', value),
    keepAwake: (active) => keepAwake('folder-station', active),
  },
});

function receiveControls() {
  byId('connect-button').disabled = receiverActive || importing;
  byId('receive-code').disabled = receiverActive || importing;
  byId('disconnect-button').hidden = !receiverActive;
  byId('import-button').disabled = receiverActive || importing;
}

async function importFiles(files) {
  if (importing || receiverActive) return;
  if (!files.length) {
    keepAwake('local', false);
    return;
  }
  importing = true;
  keepAwake('local', true);
  receiveControls();
  recordSkipped(null);
  status('import-status', '');
  let count = 0;
  const failures = [];
  try {
    for (const [index, file] of files.entries()) {
      let writer;
      try {
        writer = await beginImport(videoInfo(file), { allowDuplicate });
        if (!writer) {
          recordSkipped(file.name);
          continue;
        }
        const update = (bytes) => progress('import-progress', {
          name: file.name, index: index + 1, total: files.length, percent: Math.floor(bytes / file.size * 100),
        });
        update(writer.offset);
        for (let offset = writer.offset; offset < file.size; offset += PART_SIZE) {
          const part = file.slice(offset, offset + PART_SIZE);
          await writer.addPart(part);
          update(offset + part.size);
        }
        await writer.finish();
        count += 1;
      } catch (error) {
        failures.push(errorMessage(error));
        log(`ファイル取り込み：${file.name} ${errorMessage(error)}`);
        writer?.close();
      }
    }
  } finally {
    keepAwake('local', false);
    importing = false;
    receiveControls();
    progress('import-progress', null);
    status('import-status', `${count}本を保存しました。${failures.length ? ` ${failures.length}本の取り込みに失敗しました。${failures[0]}` : ''}`, !!failures.length);
    storageChanged();
  }
}

function startSender() {
  sender?.close();
  progress('send-progress', null);
  byId('send-skipped').replaceChildren();
  byId('send-skipped').hidden = true;
  const session = new TransferSession({
    state: ({ code, message, error, ready, retry }) => {
      if (sender !== session) return;
      byId('send-code').textContent = code || '------';
      byId('send-button').disabled = !ready;
      byId('drop-zone').setAttribute('aria-disabled', String(!ready));
      byId('new-code').hidden = !retry;
      status('send-status', message, error);
    },
    progress: (value) => { if (sender === session) progress('send-progress', value); },
    skipped: (name) => {
      const items = byId('send-skipped');
      if (!name) {
        items.replaceChildren();
        items.hidden = true;
        return;
      }
      const item = document.createElement('li');
      item.className = 'row';
      item.textContent = `${name} — スキップ（重複）`;
      items.append(item);
      items.hidden = false;
    },
    log,
  });
  sender = session;
  session.start();
}

async function startReceiver(code) {
  const previous = receiver;
  progress('receive-progress', null);
  recordSkipped(null);
  const session = new TransferSession({
    code, allowDuplicate, storageChanged, skipped: recordSkipped, log,
    keepAwake: (active) => { if (receiver === session) keepAwake('temporary', active); },
    state: ({ message, error, active }) => {
      if (receiver !== session) return;
      receiverActive = active;
      if (!active) keepAwake('temporary', false);
      receiveControls();
      status('receive-status', message, error);
    },
    progress: (value) => { if (receiver === session) progress('receive-progress', value); },
  });
  receiver = session;
  receiverActive = true;
  receiveControls();
  keepAwake('temporary', true);
  await previous?.close();
  if (receiver === session) session.start();
}

async function disconnectReceiver() {
  const session = receiver;
  receiver = null;
  byId('disconnect-button').disabled = true;
  keepAwake('temporary', false);
  const saved = await session?.close();
  receiverActive = false;
  receiveControls();
  byId('disconnect-button').disabled = false;
  const detail = saved === true ? ' 同じファイルを送ると続きから再開できます。' : '';
  status('receive-status', `接続を終了しました。${detail}`);
  storageChanged();
}

function connectReceiver(event) {
  const code = byId('receive-code').value;
  if (!/^[0-9]{6}$/.test(code)) return;
  event.preventDefault();
  if (!receiverActive && !importing) void startReceiver(code);
}
byId('connect-button').addEventListener('click', connectReceiver);
byId('receive-form').addEventListener('submit', connectReceiver);
byId('disconnect-button').addEventListener('click', () => void disconnectReceiver());

const importInput = byId('import-files');
byId('import-button').addEventListener('click', () => {
  keepAwake('local', true);
  importInput.click();
});
importInput.addEventListener('change', () => {
  const files = [...importInput.files];
  importInput.value = '';
  void importFiles(files);
});
importInput.addEventListener('cancel', () => {
  if (!importing) keepAwake('local', false);
});

const sendInput = byId('send-files');
byId('send-button').addEventListener('click', () => sendInput.click());
sendInput.addEventListener('change', () => {
  const files = [...sendInput.files];
  sendInput.value = '';
  void sender?.send(files);
});

byId('new-code').addEventListener('click', startSender);
const dropZone = byId('drop-zone');
for (const eventName of ['dragenter', 'dragover']) {
  dropZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    const ready = dropZone.getAttribute('aria-disabled') === 'false';
    event.dataTransfer.dropEffect = ready ? 'copy' : 'none';
    dropZone.dataset.dragging = String(ready);
  });
}
dropZone.addEventListener('dragleave', (event) => {
  if (!dropZone.contains(event.relatedTarget)) delete dropZone.dataset.dragging;
});
dropZone.addEventListener('drop', (event) => {
  event.preventDefault();
  delete dropZone.dataset.dragging;
  void sender?.send([...event.dataTransfer.files]);
});

const routes = ['library', 'folder', 'play', 'receive', 'settings', 'send'];
let currentHash;
function syncRoute() {
  if (currentHash === location.hash) return;
  currentHash = location.hash;
  let [view, id] = currentHash.slice(1).split('/');
  if (!routes.includes(view) || (['folder', 'play'].includes(view) && !id)) {
    view = 'library';
    currentHash = '#library';
    history.replaceState(null, '', currentHash);
  }

  for (const route of routes) byId(`${route}-view`).hidden = route !== view;
  const tabs = byId('tabs');
  tabs.hidden = view === 'play' || view === 'send';
  document.body.classList.toggle('with-tabs', !tabs.hidden);
  const tab = view === 'folder' ? 'library' : view;
  tabs.querySelectorAll('a').forEach((link) => {
    if (link.hash === `#${tab}`) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  window.scrollTo(0, 0);
  library.setRoute(view === 'folder' ? id : '');
  cutEditor.close();

  if (view === 'play') {
    void player.open(id, library.videos.find((video) => video.id === id)?.name ?? '動画');
    updatePlaybackNavigation();
  } else {
    player.close();
  }
  cutEditor.sync();

  if (view === 'send') {
    station.stop();
    if (receiverActive) void disconnectReceiver();
    if (!sender) startSender();
    return;
  }
  if (sender) {
    sender.close();
    sender = null;
  }
  if (view === 'settings') void updateStorage();
  station.ensure(view === 'receive');
  void library.refresh();
}

window.addEventListener('hashchange', syncRoute);
window.addEventListener('popstate', syncRoute);
window.addEventListener('pagehide', (event) => {
  if (event.persisted) return;
  sender?.close();
  receiver?.close();
  station.stop();
  awake.setActive(false);
});
window.addEventListener('pageshow', (event) => {
  if (event.persisted && location.hash !== '#send') {
    station.ensure(location.hash === '#receive');
    storageChanged();
  }
});
log(`visibility: ${document.visibilityState}`);
syncRoute();

if (location.hash !== '#send' && navigator.storage?.persist) {
  navigator.storage.persist().then((persisted) => log(`永続ストレージ：${persisted ? '有効' : '未許可'}`))
    .catch((error) => log(`永続ストレージの確認：${errorMessage(error)}`));
}
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').then(() => navigator.serviceWorker.ready)
    .then(() => log('オフライン起動の準備ができました。'))
    .catch((error) => log(`Service Worker：${errorMessage(error)}`));
}
