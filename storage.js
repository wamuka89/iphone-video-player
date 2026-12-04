export const PART_SIZE = 4 * 1024 * 1024;
const databaseName = `ivp:${new URL('.', import.meta.url).pathname}`;
let database;

function openDatabase() {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('videos', { keyPath: 'id' }).createIndex('state', 'state');
      db.createObjectStore('parts', { keyPath: ['id', 'index'] });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return database;
}

function read(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function write(stores, schedule) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(stores, 'readwrite');
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error('保存処理が中断されました。'));
    try {
      schedule(transaction);
    } catch (error) {
      transaction.abort();
      reject(error);
    }
  });
}

function partRange(id) {
  return IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
}

export async function listVideos() {
  const db = await openDatabase();
  const videos = await read(db.transaction('videos').objectStore('videos').index('state').getAll('ready'));
  return videos.sort((a, b) => b.addedAt - a.addedAt);
}

export async function loadVideo(id) {
  const db = await openDatabase();
  const transaction = db.transaction(['videos', 'parts']);
  const [video, parts] = await Promise.all([
    read(transaction.objectStore('videos').get(id)),
    read(transaction.objectStore('parts').getAll(partRange(id))),
  ]);
  if (video?.state !== 'ready') throw new Error('動画が見つかりません。');
  const blob = new Blob(parts.map((part) => part.blob), { type: video.type });
  if (blob.size !== video.size || parts.length !== Math.ceil(video.size / PART_SIZE)) {
    throw new Error('保存した動画のデータが不足しています。');
  }
  return { video, blob };
}

export function savePosition(id, position) {
  return write('videos', (transaction) => {
    const store = transaction.objectStore('videos');
    const request = store.get(id);
    request.onsuccess = () => {
      const video = request.result;
      if (video?.state === 'ready') store.put({ ...video, position });
    };
  });
}

export function deleteVideo(id) {
  return write(['videos', 'parts'], (transaction) => {
    transaction.objectStore('videos').delete(id);
    transaction.objectStore('parts').delete(partRange(id));
  });
}

function lockName(id) {
  return `${databaseName}:${id}`;
}

// The import holds this lock until it commits or removes its staged data.
async function lockImport(id) {
  if (!navigator.locks) return () => {};
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await new Promise((resolve, reject) => {
    navigator.locks.request(lockName(id), () => {
      resolve();
      return held;
    }).catch(reject);
  });
  return release;
}

export async function clearInterruptedImports() {
  if (!navigator.locks) return;
  const db = await openDatabase();
  const store = db.transaction('videos').objectStore('videos');
  const ids = await read(store.index('state').getAllKeys('writing'));
  for (const id of ids) {
    await navigator.locks.request(lockName(id), { ifAvailable: true }, async (lock) => {
      if (!lock) return;
      const video = await read(db.transaction('videos').objectStore('videos').get(id));
      if (video?.state === 'writing') await deleteVideo(id);
    });
  }
}

export async function beginImport({ name, size, type }) {
  const id = crypto.randomUUID();
  const release = await lockImport(id);
  const video = { id, name, size, type, position: 0, state: 'writing' };
  try {
    await write('videos', (transaction) => transaction.objectStore('videos').add(video));
  } catch (error) {
    release();
    throw error;
  }

  let loaded = 0;
  let index = 0;
  return {
    async addPart(blob) {
      if (blob.size !== Math.min(PART_SIZE, size - loaded) || !blob.size) {
        throw new Error('動画データの分割サイズが正しくありません。');
      }
      await write('parts', (transaction) => transaction.objectStore('parts').add({ id, index, blob }));
      loaded += blob.size;
      index += 1;
    },
    async finish() {
      if (loaded !== size) throw new Error('動画データが途中で途切れました。');
      await write('videos', (transaction) => {
        transaction.objectStore('videos').put({ ...video, state: 'ready', addedAt: Date.now() });
      });
      release();
    },
    async abort() {
      try {
        await deleteVideo(id);
      } finally {
        release();
      }
    },
  };
}

const videoTypes = {
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
  ogv: 'video/ogg', ogg: 'video/ogg', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  mpeg: 'video/mpeg', mpg: 'video/mpeg', ts: 'video/mp2t', '3gp': 'video/3gpp',
};

export function videoInfo(file) {
  const extension = file.name.split('.').pop().toLowerCase();
  const type = file.type.startsWith('video/') ? file.type : Object.hasOwn(videoTypes, extension) && videoTypes[extension];
  if (!type || file.size < 1) throw new Error(`「${file.name}」は取り込める動画ファイルではありません。`);
  return { name: file.name, size: file.size, type };
}

export function errorMessage(error) {
  return error.name === 'QuotaExceededError' ? '保存領域の空き容量が不足しています。' : error.message;
}
