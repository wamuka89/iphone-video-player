import { Wire, createPeer, connect, peerError, PART_SIZE, CHUNK_SIZE, CONNECTION_TIMEOUT } from './wire.js';
import { beginImport, errorMessage } from './storage.js';

const OFFLINE = 'パソコンが見つかりません（ステーションが起動しているか確認）';
const REPLACED = 'この端末は別の画面で接続中です';
const scope = new URL('.', import.meta.url).pathname;
const STATION_KEY = 'ivp:iphone-station:' + scope;
const MIGRATION_KEY = 'ivp:station-registration-required:' + scope;
const ID_PATTERN = /^ivm-station-[A-Za-z0-9]{22}$/;

function registration() {
  try {
    const value = JSON.parse(localStorage.getItem(STATION_KEY));
    return ID_PATTERN.test(value?.id) && /^[A-Za-z0-9_-]{43}$/.test(value?.token) ? value : null;
  } catch { return null; }
}

function migrateRegistration(registered) {
  const oldKey = 'ivp:video-station:' + scope;
  try {
    if (localStorage.getItem(oldKey) !== null) {
      if (!registered) localStorage.setItem(MIGRATION_KEY, '1');
      localStorage.removeItem(oldKey);
    }
    if (registered) localStorage.removeItem(MIGRATION_KEY);
    return !registered && localStorage.getItem(MIGRATION_KEY) === '1';
  } catch {
    return false;
  }
}

class Receiver {
  constructor(client) {
    this.client = client;
    this.task = Promise.resolve();
  }

  append(data, wire) {
    const file = this.file;
    if (!file || file.controller.signal.aborted) return;
    const limit = Math.min(PART_SIZE, file.size - file.savedBytes);
    if (!file.writer || !data.byteLength || data.byteLength > CHUNK_SIZE || file.bytes + data.byteLength > limit) {
      this.fail(file, wire, new Error('受信したデータのサイズが正しくありません。'));
      return;
    }
    file.chunks.push(data);
    file.bytes += data.byteLength;
  }

  handle(message, wire) {
    if (message.kind === 'transfer-reset') {
      if (this.file?.attempt === message.attempt) void this.close();
      return;
    }
    this.task = this.task.then(async () => {
      if (wire.signal.aborted) return;
      try { await this.store(message, wire); }
      catch (error) {
        const file = this.file;
        if (file?.attempt === message.attempt) this.fail(file, wire, error);
        else if (!wire.signal.aborted && message.kind === 'file') this.sendError(wire, message.attempt, error);
      }
    });
  }

  sendError(wire, attempt, error) {
    const text = errorMessage(error);
    this.client.log(text);
    void wire.send({ kind: 'transfer-error', attempt, error: text }).catch(() => {});
  }

  fail(file, wire, error) {
    void this.close();
    this.sendError(wire, file.attempt, error);
  }

  async store(message, wire) {
    const ack = (payload) => wire.send({ kind: 'ack', step: message.kind, attempt: message.attempt, ...payload });
    if (message.kind === 'file' && !this.file) {
      const { size, type, name, originalName } = message.metadata || {};
      if (!/^[0-9a-f]{24}$/.test(message.jobId) || !/^[\da-f-]{36}$/.test(message.attempt) ||
          type !== 'video/mp4' || !Number.isSafeInteger(size) || size <= 0 ||
          ![name, originalName].every((value) => typeof value === 'string' && value.length > 0 && value.length <= 1024)) {
        throw new Error('動画の受信情報が正しくありません。');
      }
      const file = this.file = { id: message.jobId, attempt: message.attempt, size,
        controller: new AbortController(), chunks: [], bytes: 0 };
      const signal = file.controller.signal;
      this.client.keepAwake(true);
      const pending = () => wire.send({ kind: 'pending', step: 'file', attempt: file.attempt }).catch(() => {});
      const timer = setInterval(pending, 8000);
      try {
        const result = await beginImport({ name, originalName, size, type }, {
          transferId: file.id, folderId: message.folderId, signal, allowDuplicate: this.client.allowDuplicate,
        });
        if (result?.complete || !result) {
          if (signal.aborted || wire.signal.aborted) return;
          this.done(file);
          if (!result) this.client.skipped(originalName);
          return ack({ bytes: size, complete: !!result, skipped: !result });
        }
        file.writer = result;
      } finally { clearInterval(timer); }
      if (signal.aborted || wire.signal.aborted) return;
      file.savedBytes = file.writer.offset;
      this.progress(file);
      return ack({ bytes: file.savedBytes });
    }
    const file = this.file;
    if (!file?.writer || file.attempt !== message.attempt || file.controller.signal.aborted) return;
    if (message.kind === 'part' && file.bytes > 0 && message.bytes === file.savedBytes + file.bytes) {
      const part = new Blob(file.chunks, { type: 'video/mp4' });
      await file.writer.addPart(part);
      if (file.controller.signal.aborted) return;
      file.savedBytes += file.bytes;
      file.bytes = 0;
      file.chunks = [];
      this.progress(file);
      return ack({ bytes: file.savedBytes });
    }
    if (message.kind === 'finish' && !file.bytes && message.bytes === file.size && file.savedBytes === file.size) {
      await file.writer.finish();
      this.client.libraryChanged();
      if (file.controller.signal.aborted) return;
      this.done(file);
      return ack({ bytes: file.savedBytes });
    }
    throw new Error('受信した動画データが正しくありません。');
  }

  progress(file) {
    this.client.transfer(file.id, Math.min(99, Math.floor(file.savedBytes / file.size * 100)));
  }

  done(file, percent = 100) {
    this.file = null;
    this.client.keepAwake(false);
    this.client.transfer(file.id, percent);
  }

  close() {
    const file = this.file;
    if (file) {
      file.controller.abort();
      this.done(file, null);
      this.task = this.task.then(() => {
        file.writer?.close();
        this.client.libraryChanged();
      });
    }
    return this.task;
  }
}

export class StationClient {
  constructor(callbacks, folderReceiver) {
    Object.assign(this, callbacks);
    this.registration = registration();
    this.needsRegistration = migrateRegistration(this.registration);
    this.pending = new Map();
    this.receiver = new Receiver(this);
    this.folderReceiver = folderReceiver;
    this.retryDelay = 2000;
    this.replaced = false;
    document.addEventListener('visibilitychange', () => { if (!document.hidden) this.ensure(true); });
    window.addEventListener('online', () => this.ensure(true));
    window.addEventListener('offline', () => this.stop(OFFLINE));
  }

  publish(message = this.message) {
    this.message = this.replaced ? REPLACED : message;
    this.state({ registered: !!this.registration, connected: this.ready, pairing: this.pairing, needsRegistration: this.needsRegistration,
      replaced: this.replaced, message: this.message || '' });
  }

  ensure(force = false) {
    if (!this.registration || this.pairing || this.rejected || this.replaced || document.hidden || !navigator.onLine) return;
    if (force && this.ready && Date.now() - this.lastPacket > 16_000) {
      this.stop(OFFLINE);
      this.open(this.registration.id, false);
    } else if (!this.peer && (!this.retryTimer || force)) {
      this.open(this.registration.id, false);
    }
  }

  reconnectHere() {
    if (!this.replaced) return;
    this.replaced = false;
    this.retryDelay = 2000;
    if (navigator.onLine) this.ensure(true);
    else this.publish(OFFLINE);
  }

  pair(code, name) {
    if (!/^\d{6}$/.test(code)) return;
    this.stop();
    this.deviceName = name || 'iPhone';
    this.open('ivp-folder-pair-' + code, true);
  }

  forget() {
    this.registration = null;
    this.rejected = false;
    this.replaced = false;
    localStorage.removeItem(STATION_KEY);
    this.stop();
    this.queue([]);
  }

  open(id, pairing) {
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.pairing = pairing;
    this.publish(pairing ? '番号でパソコンを探しています…' : 'パソコンに接続中…');
    let peer;
    try { peer = createPeer(); } catch (error) { this.stop(peerError(error), !pairing); return; }
    this.peer = peer;
    this.timer = setTimeout(() => this.stop(OFFLINE, !pairing), CONNECTION_TIMEOUT);
    peer.on('open', () => {
      if (this.peer !== peer) return;
      try {
        const connection = connect(peer, id);
        this.wire = new Wire(connection, {
          onOpen: (wire) => wire.send(pairing ? { kind: 'pair', name: this.deviceName } :
            { kind: 'auth', token: this.registration.token }),
          onMessage: (message, wire) => this.receive(message, wire),
          onBinary: (data) => {
            if (!this.ready) throw new Error('認証が完了していません。');
            this.lastPacket = Date.now();
            if (this.folderTransfer) this.folderReceiver.append(data);
            else this.receiver.append(data, this.wire);
          },
          onRaw: (data) => {
            if (!this.ready) throw new Error('認証が完了していません。');
            this.lastPacket = Date.now();
            this.folderTransfer = true;
            this.folderReceiver.append(data);
          },
          onClose: (error) => { if (this.peer === peer) this.stop(pairing ? '番号の有効期限を確認して入力し直してください。' : OFFLINE, !pairing, error); },
        });
      } catch (error) { this.stop(peerError(error), !pairing); }
    });
    peer.on('error', (error) => {
      if (this.peer !== peer) return;
      if (this.ready && !peer.destroyed) { this.log(peerError(error)); return; }
      const message = pairing && error.type === 'peer-unavailable' ? 'その番号が見つかりません。ステーションの番号を確認してください。' : peerError(error);
      this.stop(message, !pairing);
    });
    peer.on('disconnected', () => {
      if (this.peer === peer && !this.ready) this.stop(OFFLINE, !pairing);
    });
  }

  stop(message = '', retry = false, error) {
    clearTimeout(this.timer);
    clearTimeout(this.retryTimer);
    clearInterval(this.heartbeat);
    this.retryTimer = null;
    const peer = this.peer;
    const wire = this.wire;
    this.peer = this.wire = null;
    this.ready = false;
    this.folderTransfer = false;
    this.pairing = false;
    this.provisional = null;
    wire?.close();
    peer?.destroy();
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error || new Error(message || 'パソコンとの接続を閉じました。'));
    }
    this.pending.clear();
    this.cleanup = Promise.all([this.receiver.close(), this.folderReceiver.close()]);
    this.publish(message);
    if (error) this.log(error.message);
    if (retry && this.registration && !this.replaced && !document.hidden && navigator.onLine) {
      this.retryTimer = setTimeout(() => { this.retryTimer = null; this.ensure(); }, this.retryDelay);
      this.retryDelay = Math.min(this.retryDelay * 2, 16_000);
    }
  }

  async receive(message, wire) {
    this.lastPacket = Date.now();
    if (this.pairing && message.kind === 'pair-waiting') {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.stop('登録番号の有効期限が切れました。'), Math.min(300_000, Math.max(1000, Number(message.remaining) || 0)));
      this.publish('ステーションでこの端末の登録を許可してください。');
      return;
    }
    if (this.pairing && message.kind === 'pair-denied') {
      this.stop('ステーションで登録が拒否されました。');
      return;
    }
    if (this.pairing && message.kind === 'paired') {
      if (!ID_PATTERN.test(message.id) || !/^[A-Za-z0-9_-]{43}$/.test(message.token)) {
        throw new Error('登録情報を確認できませんでした。');
      }
      this.provisional = { id: message.id, token: message.token, name: String(message.name || 'iPhoneステーション').slice(0, 80) };
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.stop('パソコンの登録確認を受け取れませんでした。'), CONNECTION_TIMEOUT);
      await wire.send({ kind: 'pair-saved' });
      return;
    }
    if (this.pairing && message.kind === 'pair-committed' && this.provisional) {
      localStorage.setItem(STATION_KEY, JSON.stringify(this.provisional));
      this.registration = this.provisional;
      this.needsRegistration = false;
      localStorage.removeItem(MIGRATION_KEY);
      this.rejected = false;
      this.stop('ペアリングが完了しました。');
      this.log('パソコンを登録しました。');
      this.ensure(true);
      return;
    }
    if (!this.pairing && !this.ready && message.kind === 'unauthorized') {
      this.rejected = true;
      this.stop('パソコンの登録が解除されました。登録を解除し、番号を使って登録し直してください。');
      return;
    }
    if (!this.pairing && !this.ready && message.kind === 'authorized') {
      await this.cleanup;
      if (this.wire !== wire) return;
      if (document.hidden) { this.stop(OFFLINE); return; }
      clearTimeout(this.timer);
      this.retryDelay = 2000;
      this.folderReceiver.attach(wire.connection);
      this.ready = true;
      await wire.send({ kind: 'ready' });
      if (this.wire !== wire) return;
      this.publish('パソコンに接続中');
      this.log('iPhoneステーションに接続しました。');
      this.heartbeat = setInterval(() => {
        if (Date.now() - this.lastPacket > 16_000) { this.stop(OFFLINE, true); return; }
        wire.send({ kind: 'ping' }).catch((error) => wire.close(error));
      }, 5000);
      return;
    }
    if (!this.ready) throw new Error('認証が完了していません。');
    if (message.kind === 'replaced') {
      this.replaced = true;
      this.stop(REPLACED);
      return;
    }
    if (message.kind === 'status') { this.queue(Array.isArray(message.jobs) ? message.jobs : []); return; }
    if (message.kind === 'pong') return;
    if (message.kind === 'revoked') {
      this.rejected = true;
      this.stop('パソコンの登録が解除されました。設定から解除し、番号で登録し直してください。');
      return;
    }
    if (message.kind === 'response') {
      const request = this.pending.get(message.id);
      if (!request) return;
      clearTimeout(request.timer);
      this.pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error));
      else request.resolve(message.result);
      return;
    }
    if (message.kind === 'file') this.folderTransfer = false;
    if (['file', 'part', 'finish', 'transfer-reset'].includes(message.kind)) this.receiver.handle(message, wire);
  }

  request(action, args = {}, { timeout = 200_000 } = {}) {
    if (!this.ready) return Promise.reject(new Error(OFFLINE));
    const id = crypto.randomUUID();
    const wire = this.wire;
    return new Promise((resolve, reject) => {
      const timer = timeout && setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('パソコンから応答がありません。'));
      }, timeout);
      this.pending.set(id, { timer, resolve, reject });
      wire.send({ kind: 'request', id, action, args }).catch((error) => wire.close(error));
    });
  }
}
