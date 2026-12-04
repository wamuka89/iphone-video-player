export const PART_SIZE = 4 * 1024 * 1024;
const databaseName = `ivp:${new URL('.', import.meta.url).pathname}`;
const activeImports = new Set();
let database;

function openDatabase() {
  if (database) return database;
  database = new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 2);
    let blocked = false;
    request.onupgradeneeded = (event) => {
      const db = request.result;
      if (blocked) {
        request.transaction.abort();
        return;
      }
      if (event.oldVersion === 0) {
        db.createObjectStore('videos', { keyPath: 'id' }).createIndex('state', 'state');
        db.createObjectStore('parts', { keyPath: ['id', 'index'] });
      }
      db.createObjectStore('folders', { keyPath: 'id' });
      const videos = request.transaction.objectStore('videos');
      videos.createIndex('originalName', 'originalName');
      if (event.oldVersion === 1) {
        const entries = videos.openCursor();
        entries.onsuccess = () => {
          const cursor = entries.result;
          if (!cursor) return;
          const video = cursor.value;
          cursor.update({ ...video, originalName: video.originalName ?? video.name, folderId: null });
          cursor.continue();
        };
      }
    };
    request.onblocked = () => {
      blocked = true;
      reject(new Error('旧版の動画プレイヤーを閉じてから、開き直してください。'));
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        database = null;
      };
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  }).catch((error) => {
    database = null;
    throw error;
  });
  return database;
}

function read(request, map = (value) => value) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => {
      try { resolve(map(request.result)); }
      catch (error) { reject(error); }
    };
    request.onerror = () => reject(request.error);
  });
}

async function write(stores, schedule) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(stores, 'readwrite');
    let failure;
    const abort = (error) => {
      failure = error;
      transaction.abort();
    };
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(failure ?? transaction.error ?? new Error('保存処理が中断されました。'));
    try { schedule(transaction, abort); }
    catch (error) { abort(error); }
  });
}

function partRange(id) {
  return IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
}

async function committedBytes(parts, video) {
  if (Number.isSafeInteger(video.savedBytes)) return video.savedBytes;
  // Version 1 saved consecutive parts but did not record a byte offset.
  const keys = await read(parts.getAllKeys(partRange(video.id)));
  return Math.min(keys.length * PART_SIZE, video.size);
}

export function hasActiveImports() { return activeImports.size > 0; }

export async function listLibrary() {
  const db = await openDatabase();
  const transaction = db.transaction(['videos', 'folders', 'parts']);
  const store = transaction.objectStore('videos');
  const [videos, folders, pending] = await Promise.all([
    read(store.index('state').getAll('ready')),
    read(transaction.objectStore('folders').getAll()),
    read(store.index('state').getAll('writing'), (entries) => Promise.all(
      entries.filter(({ id }) => !activeImports.has(id)).map(async (video) => ({
        ...video, savedBytes: await committedBytes(transaction.objectStore('parts'), video),
      })),
    )),
  ]);
  return { videos, folders, pending };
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

function updateVideos(ids, changes) {
  return write('videos', (transaction) => {
    const store = transaction.objectStore('videos');
    for (const id of ids) {
      const request = store.get(id);
      request.onsuccess = () => {
        if (request.result?.state === 'ready') store.put({ ...request.result, ...changes });
      };
    }
  });
}

export const savePosition = (id, position) => updateVideos([id], { position });
export const renameVideo = (id, name) => updateVideos([id], { name });
export const saveCut = (id, cut) => updateVideos([id], { cut });

export function moveVideos(ids, folderId) {
  return write(['videos', 'folders'], (transaction, abort) => {
    const store = transaction.objectStore('videos');
    const move = () => {
      for (const id of ids) {
        const request = store.get(id);
        request.onsuccess = () => {
          if (request.result?.state === 'ready') store.put({ ...request.result, folderId });
        };
      }
    };
    if (folderId === null) {
      move();
      return;
    }
    const request = transaction.objectStore('folders').getKey(folderId);
    request.onsuccess = () => {
      if (request.result) move();
      else abort(new Error('移動先のフォルダが見つかりません。'));
    };
  });
}

function removeVideo(transaction, id) {
  transaction.objectStore('videos').delete(id);
  transaction.objectStore('parts').delete(partRange(id));
}

export function deleteVideo(id) {
  return write(['videos', 'parts'], (transaction) => removeVideo(transaction, id));
}

export function saveFolder(name, id) {
  return write('folders', (transaction, abort) => {
    const store = transaction.objectStore('folders');
    if (!id) {
      store.add({ id: crypto.randomUUID(), name });
      return;
    }
    const request = store.getKey(id);
    request.onsuccess = () => {
      if (request.result) store.put({ id, name });
      else abort(new Error('フォルダが見つかりません。'));
    };
  });
}

export function deleteFolder(id, withVideos) {
  return write(['folders', 'videos', 'parts'], (transaction) => {
    transaction.objectStore('folders').delete(id);
    const request = transaction.objectStore('videos').index('state').openCursor('ready');
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (cursor.value.folderId === id) {
        if (withVideos) removeVideo(transaction, cursor.primaryKey);
        else cursor.update({ ...cursor.value, folderId: null });
      }
      cursor.continue();
    };
  });
}

async function lockImport(name) {
  if (!navigator.locks) return () => {};
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await new Promise((resolve, reject) => {
    const lockName = `${databaseName}:import:${name}`;
    navigator.locks.request(lockName, { ifAvailable: true }, (lock) => {
      if (!lock) throw new Error('同じ名前の動画を別の画面で取り込み中です。');
      resolve();
      return held;
    }).catch(reject);
  });
  return release;
}

export async function deleteInterrupted(id) {
  const db = await openDatabase();
  const video = await read(db.transaction('videos').objectStore('videos').get(id));
  if (video?.state !== 'writing') return;
  const release = await lockImport(video.originalName);
  try {
    await write(['videos', 'parts'], (transaction) => {
      const request = transaction.objectStore('videos').get(id);
      request.onsuccess = () => {
        if (request.result?.state === 'writing') removeVideo(transaction, id);
      };
    });
  } finally {
    release();
  }
}

export async function beginImport({ name, originalName = name, size, type }, { allowDuplicate, signal, transferId, folderId, folderName } = {}) {
  const release = await lockImport(originalName);
  try {
    const db = await openDatabase();
    const transaction = db.transaction(['videos', 'parts']);
    const { duplicate, complete, candidates } = await read(transaction.objectStore('videos').index('originalName').getAll(originalName), async (matches) => {
      const sameTransfer = (video) => video.transferId === transferId && video.size === size;
      const pending = matches.filter((video) => video.state === 'writing' && sameTransfer(video));
      const candidates = await Promise.all(pending.map(async (video) => ({
        ...video, savedBytes: await committedBytes(transaction.objectStore('parts'), video),
      })));
      const saved = matches.filter((entry) => entry.state === 'ready');
      return { duplicate: !!saved.length, complete: !!transferId && saved.some(sameTransfer), candidates };
    });
    let video = candidates.sort((a, b) => b.savedBytes - a.savedBytes)[0];
    signal?.throwIfAborted();
    if (complete) {
      release();
      return { complete: true };
    }
    if (!video && duplicate && !await allowDuplicate?.(originalName)) {
      release();
      return null;
    }
    signal?.throwIfAborted();
    if (!video) {
      video = { id: crypto.randomUUID(), name, originalName, folderId: folderId || null,
        size, type, position: 0, state: 'writing', savedBytes: 0 };
      if (transferId) video.transferId = transferId;
      await write('videos', (tx) => tx.objectStore('videos').add(video));
    }
    return importWriter(video, release, folderName);
  } catch (error) {
    release();
    throw error;
  }
}

function importWriter(video, release, folderName) {
  const { id, size, savedBytes } = video;
  activeImports.add(id);
  let loaded = savedBytes;
  const close = () => {
    activeImports.delete(id);
    release();
  };
  // Commit the offset and Blob together. Check the stored state inside the write
  // transaction so a stale writer cannot recreate a deleted or completed import.
  const commit = (apply, stores = ['videos', 'parts']) => write(stores, (transaction, abort) => {
    const videos = transaction.objectStore('videos');
    const request = videos.get(id);
    request.onsuccess = () => {
      const entry = request.result;
      if (entry?.state !== 'writing' || (entry.savedBytes ?? savedBytes) !== loaded) {
        abort(new Error('途中の動画が別の画面で変更されました。'));
        return;
      }
      apply(transaction, videos, entry);
    };
  });
  return {
    offset: savedBytes,
    async addPart(blob) {
      if (blob.size !== Math.min(PART_SIZE, size - loaded) || !blob.size) {
        throw new Error('動画データの分割サイズが正しくありません。');
      }
      const next = loaded + blob.size;
      await commit((transaction, videos, entry) => {
        transaction.objectStore('parts').add({ id, index: loaded / PART_SIZE, blob });
        videos.put({ ...entry, savedBytes: next });
      });
      loaded = next;
    },
    async finish() {
      if (loaded !== size) throw new Error('動画データが途中で途切れました。');
      await commit((transaction, videos, entry) => {
        const save = (folderId) => videos.put({ ...entry, folderId, savedBytes: loaded, state: 'ready', addedAt: Date.now() });
        if (folderName) {
          const folders = transaction.objectStore('folders');
          const request = folders.getAll();
          request.onsuccess = () => {
            const existing = request.result.find((folder) => folder.name === folderName);
            const id = existing?.id ?? crypto.randomUUID();
            if (!existing) folders.add({ id, name: folderName });
            save(id);
          };
          return;
        }
        if (!entry.folderId) {
          save(null);
          return;
        }
        const folder = transaction.objectStore('folders').getKey(entry.folderId);
        folder.onsuccess = () => save(folder.result ?? null);
      }, ['videos', 'folders']);
      close();
    },
    close,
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
