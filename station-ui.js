import { StationClient } from './station-client.js';
import { ask } from './dialog.js';
import { setupFolderStation } from './folder-station.js';

const byId = (id) => document.getElementById(id);

function button(text, action) {
  const control = document.createElement('button');
  control.type = 'button';
  control.textContent = text;
  control.onclick = action;
  return control;
}

function row(title, detail) {
  const item = document.createElement('li');
  item.className = 'row station-row';
  const label = document.createElement('span');
  const description = document.createElement('small');
  description.textContent = detail;
  label.append(title, description);
  item.append(label);
  return item;
}

export function setupStation({ status, folders, folderOptions, ...callbacks }) {
  const query = byId('station-query');
  const folder = byId('station-folder');
  const resultList = byId('station-results');
  const addAll = byId('station-add-all');
  const jobList = byId('station-jobs');
  let jobs = [];
  let entries = [];
  let isPlaylist = false;
  let connected = false;
  let busy = false;
  let previousQueue;
  let previousFolders;
  const reception = new Map();
  const report = (message, error) => status('station-status', message, error);
  const reportError = (error) => report(error.message, true);
  const folderStation = setupFolderStation({
    ...folderOptions, status, request: (...args) => client.request(...args),
  });

  function renderJobs() {
    const queue = jobs.map((job) => {
      const percent = reception.get(job.id) ?? job.sending;
      const details = {
        waiting: '取得待ち',
        running: '取得・変換中 ' + job.percent + '%',
        ready: percent === undefined ? (job.transferFailures ? '再試行待ち（' + job.transferFailures + '/3回失敗）' : '送信待ち') :
          (percent === 100 ? '保存済み・確認中' : '受信中 ' + percent + '%'),
        sent: job.skipped ? 'スキップ（重複）' : '完了',
        error: '失敗',
      };
      return { ...job, detail: [details[job.status], job.error?.split('\n')[0]].filter(Boolean).join(' · ') };
    });
    const state = JSON.stringify([connected, queue]);
    if (state === previousQueue) return;
    previousQueue = state;
    const focused = jobList.contains(document.activeElement) ? document.activeElement.dataset.jobAction : '';
    const active = queue.filter((job) => job.status !== 'sent');
    const recent = queue.filter((job) => job.status === 'sent').slice(-10).reverse();
    jobList.replaceChildren(...[...active, ...recent].map((job) => {
      const item = row(job.title, job.detail);
      const actions = job.status === 'ready' || job.status === 'error' ? [['retry', '再試行'], ['remove', '削除']] :
        job.status === 'waiting' ? [['remove', '削除']] : [];
      for (const [action, label] of actions) {
        const control = button(label, () => {
          control.disabled = true;
          void client.request(action, { id: job.id }).catch(reportError).finally(() => { control.disabled = !connected; });
        });
        control.dataset.jobAction = job.id + '-' + action;
        control.disabled = !connected;
        item.append(control);
      }
      return item;
    }));
    if (focused) [...jobList.querySelectorAll('button')].find((control) => control.dataset.jobAction === focused)?.focus();
    byId('station-queue-section').hidden = !queue.length;
  }

  function renderResults() {
    const queued = new Set(jobs.filter((job) => job.status !== 'sent').map((job) => job.youtubeId));
    const available = entries.filter((entry) => !queued.has(entry.id));
    addAll.hidden = !isPlaylist || !available.length;
    addAll.disabled = busy || !connected;
    addAll.onclick = () => void enqueue(available);
    resultList.replaceChildren(...entries.map((entry) => {
      const duration = entry.duration >= 1 ? Math.floor(entry.duration / 60) + ':' + String(Math.floor(entry.duration % 60)).padStart(2, '0') : '';
      const item = row(entry.title, [entry.channel, duration].filter(Boolean).join(' · '));
      const waiting = queued.has(entry.id);
      const control = button(waiting ? '依頼済み' : '取得', () => void enqueue([entry]));
      control.setAttribute('aria-label', entry.title + 'を' + control.textContent);
      control.disabled = waiting || busy || !connected;
      item.append(control);
      return item;
    }));
    byId('station-results-section').hidden = !entries.length;
  }

  function setJobs(value) {
    const signature = (list) => JSON.stringify(list.filter((job) => job.youtubeId && job.status !== 'sent').map((job) => job.youtubeId));
    const updateResults = signature(jobs) !== signature(value);
    jobs = value;
    for (const id of reception.keys()) if (!jobs.some((job) => job.id === id && job.status === 'ready')) reception.delete(id);
    renderJobs();
    if (updateResults) renderResults();
  }

  function enableSearch() {
    byId('station-find').disabled = !connected || busy;
    renderResults();
  }

  const client = new StationClient({
    ...callbacks,
    state: ({ registered, connected: ready, pairing, needsRegistration, replaced, message }) => {
      connected = ready;
      const connection = byId('station-connection');
      connection.textContent = message || (registered ? 'パソコンに接続中…' : 'iPhoneステーションで「新しいiPhoneを登録」を押してください。');
      byId('station-reconnect').hidden = !replaced;
      byId('station-migration').hidden = !needsRegistration;
      byId('station-pair').hidden = registered;
      byId('station-code').disabled = pairing;
      byId('station-register').disabled = pairing;
      byId('station-search').hidden = !registered;
      byId('station-forget').hidden = !registered;
      byId('folder-station-section').hidden = !registered;
      folderStation.connectionChanged(registered, ready);
      renderJobs();
      enableSearch();
    },
    queue: setJobs,
    transfer: (id, percent) => {
      if (percent === null) reception.delete(id);
      else reception.set(id, percent);
      renderJobs();
    },
  }, folderStation.receiver);
  client.publish();
  byId('station-reconnect').onclick = () => client.reconnectHere();

  async function enqueue(selected) {
    if (busy || !connected) return;
    busy = true;
    enableSearch();
    try {
      const added = await client.request('enqueue', {
        entries: selected.map(({ id, title }) => ({ id, title })), folderId: folder.value,
      });
      const known = new Set(jobs.map((job) => job.id));
      setJobs([...jobs, ...added.filter((job) => !known.has(job.id))]);
      report(added.length ? added.length + '本の取得を依頼しました。切断中もパソコンでの取得は続きます。' : 'この動画はすでに依頼済みです。');
    } catch (error) { reportError(error); }
    finally { busy = false; enableSearch(); }
  }

  byId('station-pair').onsubmit = (event) => {
    event.preventDefault();
    const code = byId('station-code').value;
    report('');
    client.pair(code, /iPad/.test(navigator.userAgent) ? 'iPad' : 'iPhone');
  };
  byId('station-forget').onclick = async () => {
    const choice = await ask({ title: 'この端末の登録情報を消しますか？', text: 'パソコン側の登録と取得待ちは、iPhoneステーションの「登録済みの端末」から削除できます。',
      choices: [['forget', '登録を解除'], ['', 'キャンセル']] });
    if (!choice) return;
    entries = [];
    isPlaylist = false;
    report('');
    client.forget();
  };
  byId('station-paste').onclick = async () => {
    try {
      query.value = (await navigator.clipboard.readText()).trim();
      query.focus();
      report('');
    } catch { report('入力欄を長押しして貼り付けてください。', true); }
  };
  byId('station-search').onsubmit = async (event) => {
    event.preventDefault();
    if (busy || !connected || !query.value.trim()) return;
    const value = query.value.trim();
    busy = true;
    entries = [];
    enableSearch();
    report('検索中…');
    try {
      const isUrl = /^https?:\/\//i.test(value) || /^(?:(?:www|m|music)\.)?(?:youtube\.com|youtu\.be)\//i.test(value);
      const result = await client.request(isUrl ? 'resolve' : 'search', isUrl ?
        { url: /^https?:\/\//i.test(value) ? value : 'https://' + value } : { query: value });
      entries = result.entries;
      isPlaylist = result.playlist;
      byId('station-results-title').textContent = isPlaylist && result.title ? result.title : '検索結果';
      report(entries.length ? '' : '動画が見つかりませんでした。');
    } catch (error) { reportError(error); }
    finally { busy = false; enableSearch(); }
  };

  return {
    ensure: (refresh) => { client.ensure(true); if (refresh) folderStation.refresh(); },
    stop: () => client.stop(),
    get pairing() { return client.pairing; },
    libraryChanged: folderStation.libraryChanged,
    refreshFolders: () => {
      const selected = folder.value;
      const options = folders();
      const state = JSON.stringify(options);
      if (state === previousFolders) return;
      previousFolders = state;
      folder.replaceChildren(new Option('未分類', ''), ...options.map(({ id, name }) => new Option(name, id)));
      folder.value = options.some(({ id }) => id === selected) ? selected : '';
    },
  };
}
