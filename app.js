import { PART_SIZE, beginImport, clearInterruptedImports, deleteVideo, errorMessage, listVideos, videoInfo } from './storage.js';
import { TransferSession } from './transfer.js';
import { Player } from './player.js';

const byId = (id) => document.getElementById(id);
const dateFormat = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium' });
const settingsKey = `ivp:background:${new URL('.', import.meta.url).pathname}`;

function sizeText(bytes) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let index = 0;
  while (bytes >= 1024 && index < units.length - 1) {
    bytes /= 1024;
    index += 1;
  }
  return `${bytes.toLocaleString('ja-JP', { maximumFractionDigits: index ? 1 : 0 })} ${units[index]}`;
}

const lines = [];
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
  element.querySelector('p').textContent = `${index}本目 / 全${total}本 · ${percent}% · ${sizeText(speed)}/秒 · ${name}`;
}

const player = new Player({
  video: byId('video'), audio: byId('audio'), log,
  status: (message, error) => status('player-status', message, error),
  show: (name) => {
    byId('playback-title').textContent = name;
    byId('playback').hidden = !name;
  },
  speed: (rate) => {
    for (const button of byId('speeds').querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(Number(button.dataset.rate) === rate));
    }
  },
  showAudioMode: (available, audioOnly, playing) => {
    const toggle = byId('audio-only-toggle');
    toggle.hidden = !available;
    toggle.textContent = audioOnly ? '動画再生に戻る' : '🎧 音声だけで聴く';
    byId('playback').dataset.audioOnly = String(audioOnly);
    byId('video').controls = !audioOnly;
    byId('video').inert = audioOnly;
    byId('audio').hidden = !audioOnly;
    const state = byId('audio-only-status');
    state.hidden = !audioOnly;
    state.textContent = playing ? '音声のみ再生中' : '音声のみモード（一時停止中）';
  },
});

function unlockFromGesture(event) {
  if (event.isTrusted) player.unlockAudio();
}

for (const eventName of ['pointerup', 'touchend', 'click']) {
  document.addEventListener(eventName, unlockFromGesture, { capture: true, passive: true });
}

function onButtonClick(button, action) {
  button.addEventListener('click', (event) => {
    unlockFromGesture(event);
    action(event);
  });
}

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

let refreshVersion = 0;
async function refreshLibrary() {
  const version = ++refreshVersion;
  void updateStorage();
  try {
    const videos = await listVideos();
    if (version !== refreshVersion) return;
    const rows = videos.map((video) => {
      const row = document.createElement('li');
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'video-open';
      const details = document.createElement('small');
      details.textContent = `${sizeText(video.size)} ・ 追加日 ${dateFormat.format(video.addedAt)}`;
      open.append(video.name, details);
      onButtonClick(open, () => {
        void player.open(video.id, video.name);
        byId('playback').scrollIntoView({ block: 'start' });
      });

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'delete';
      remove.textContent = '削除';
      remove.setAttribute('aria-label', `「${video.name}」を削除`);
      onButtonClick(remove, async () => {
        if (!confirm(`「${video.name}」をアプリ内から削除しますか？`)) return;
        remove.disabled = true;
        try {
          if (player.id === video.id) player.close();
          await deleteVideo(video.id);
          await refreshLibrary();
        } catch (error) {
          status('library-status', `削除エラー。${errorMessage(error)}`, true);
          log(`削除エラー：${errorMessage(error)}`);
          remove.disabled = false;
        }
      });
      row.append(open, remove);
      return row;
    });
    byId('videos').replaceChildren(...rows);
    status('library-status', rows.length ? '' : '保存済みの動画はありません。');
  } catch (error) {
    if (version !== refreshVersion) return;
    status('library-status', '保存済みの動画を読み込めませんでした。', true);
    log(`一覧エラー：${errorMessage(error)}`);
  }
}

async function importFiles(files) {
  if (!files.length) return;
  const button = byId('import-button');
  button.disabled = true;
  let count = 0;
  const failures = [];
  for (const [index, file] of files.entries()) {
    let writer;
    try {
      writer = await beginImport(videoInfo(file));
      for (let offset = 0; offset < file.size; offset += PART_SIZE) {
        const part = file.slice(offset, offset + PART_SIZE);
        await writer.addPart(part);
        const percent = Math.floor((offset + part.size) / file.size * 100);
        status('import-status', `${index + 1}本目 / 全${files.length}本 · ${percent}% · ${file.name}`);
      }
      await writer.finish();
      count += 1;
      void refreshLibrary();
    } catch (error) {
      failures.push(errorMessage(error));
      log(`ファイル取り込みエラー：${file.name} ${errorMessage(error)}`);
      try { await writer?.abort(); }
      catch (failure) { log(`書きかけデータの削除エラー：${errorMessage(failure)}`); }
    }
  }
  status('import-status', `${count}本を保存しました。${failures.length ? ` ${failures.length}本の取り込みに失敗しました。${failures[0]}` : ''}`, !!failures.length);
  button.disabled = false;
  void refreshLibrary();
}

let sender;
let receiver;
function startSender() {
  sender?.close();
  progress('send-progress', null);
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
    log,
  });
  sender = session;
  session.start();
}

function receiveControls(active) {
  byId('connect-button').disabled = active;
  byId('receive-code').disabled = active;
  byId('disconnect-button').hidden = !active;
}

function startReceiver(code) {
  receiver?.close();
  progress('receive-progress', null);
  const session = new TransferSession({
    code,
    state: ({ message, error, active }) => {
      if (receiver !== session) return;
      receiveControls(active);
      status('receive-status', message, error);
    },
    progress: (value) => { if (receiver === session) progress('receive-progress', value); },
    storageChanged: refreshLibrary,
    log,
  });
  receiver = session;
  session.start();
}

function setReceivePanel(open) {
  byId('receive-panel').hidden = !open;
  byId('receive-button').setAttribute('aria-expanded', String(open));
  if (!open && !byId('disconnect-button').hidden) void disconnectReceiver();
}

async function disconnectReceiver() {
  const session = receiver;
  receiver = null;
  receiveControls(false);
  const cleanup = await session?.close();
  if (receiver) return;
  const detail = cleanup === true ? ' 未完了のデータを削除しました。' : cleanup === null ? ' 書きかけデータの削除に失敗しました。' : '';
  status('receive-status', `接続を終了しました。${detail}`, cleanup === null);
  void updateStorage();
}

function syncMode() {
  const sending = location.hash === '#send';
  byId('send-view').hidden = !sending;
  byId('library-view').hidden = sending;
  byId('mode-link').href = sending ? '#home' : '#send';
  byId('mode-link').textContent = sending ? '動画プレイヤー' : '送信モード';
  if (sending) {
    setReceivePanel(false);
    player.close();
    if (!sender) startSender();
  } else if (sender) {
    sender.close();
    sender = null;
  }
}

onButtonClick(byId('close-player'), () => player.close());
onButtonClick(byId('audio-only-toggle'), () => player.toggleAudioOnly());
onButtonClick(byId('speeds'), (event) => {
  if (event.target instanceof HTMLButtonElement) player.setRate(Number(event.target.dataset.rate));
});
const setting = byId('background-mode');
try {
  const saved = localStorage.getItem(settingsKey);
  if (Array.from(setting.options).some((option) => option.value === saved)) setting.value = saved;
}
catch (error) { log(`設定の読み込みエラー：${errorMessage(error)}`); }
log(`visibility: ${document.visibilityState}`);
player.setMethod(setting.value);
setting.addEventListener('change', (event) => {
  player.setMethod(setting.value);
  unlockFromGesture(event);
  try { localStorage.setItem(settingsKey, setting.value); }
  catch (error) { log(`設定の保存エラー：${errorMessage(error)}`); }
});

onButtonClick(byId('import-button'), () => byId('import-files').click());
byId('import-files').addEventListener('change', (event) => {
  const files = [...event.target.files];
  event.target.value = '';
  void importFiles(files);
});
onButtonClick(byId('receive-button'), () => {
  const open = byId('receive-panel').hidden;
  setReceivePanel(open);
  if (open) byId('receive-code').focus();
});
byId('receive-form').addEventListener('submit', (event) => {
  unlockFromGesture(event);
  event.preventDefault();
  const code = byId('receive-code').value;
  if (/^[0-9]{6}$/.test(code) && !byId('connect-button').disabled) startReceiver(code);
});
onButtonClick(byId('disconnect-button'), () => void disconnectReceiver());

onButtonClick(byId('new-code'), startSender);
onButtonClick(byId('send-button'), () => byId('send-files').click());
byId('send-files').addEventListener('change', (event) => {
  const files = [...event.target.files];
  event.target.value = '';
  void sender?.send(files);
});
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

window.addEventListener('hashchange', syncMode);
window.addEventListener('pagehide', (event) => {
  if (event.persisted) return;
  sender?.close();
  receiver?.close();
});
syncMode();
void refreshLibrary();
clearInterruptedImports().then(updateStorage).catch((error) => log(`未完了データの確認エラー：${errorMessage(error)}`));

if (navigator.storage?.persist) {
  navigator.storage.persist().then((persisted) => log(`永続ストレージ：${persisted ? '有効' : '未許可'}`))
    .catch((error) => log(`永続ストレージの確認エラー：${errorMessage(error)}`));
}
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').then(() => navigator.serviceWorker.ready)
    .then(() => log('オフライン起動の準備ができました。'))
    .catch((error) => log(`Service Worker エラー：${errorMessage(error)}`));
} else {
  log('オフライン起動にはHTTPSまたはlocalhostが必要です。');
}
