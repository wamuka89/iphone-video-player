import { PART_SIZE, beginImport, errorMessage, videoInfo } from './storage.js';

const CHUNK_SIZE = 64 * 1024;
const BUFFER_LIMIT = 1024 * 1024;
const CONNECTION_TIMEOUT = 20_000;
const TRANSFER_TIMEOUT = 45_000;
const LABEL = 'ivp-video-v1';

function pairingCode() {
  return String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, '0');
}

function peerError(error) {
  switch (error.type) {
    case 'peer-unavailable': return 'その番号の送信画面が見つかりません。パソコンの番号を確認してください。';
    case 'network':
    case 'socket-error':
    case 'socket-closed':
    case 'server-error': return '接続サービスにつながりません。インターネット接続を確認してください。';
    case 'browser-incompatible': return 'このブラウザでは端末間転送を利用できません。';
    default: return `接続に失敗しました（${error.type ?? error.message}）。`;
  }
}

function chunkProgress(file, bytes, final = false) {
  const seconds = Math.max((performance.now() - file.started) / 1000, 0.001);
  return { name: file.name, index: file.index, total: file.total, speed: bytes / seconds,
    percent: final ? 100 : Math.min(99, Math.floor(bytes / file.size * 100)) };
}

function sendControl(link, data) {
  link.connection.dataChannel.send(JSON.stringify(data));
}

function fileHeader(value) {
  return typeof value.name === 'string' && value.name.length > 0 && value.name.length <= 1024 &&
    Number.isSafeInteger(value.size) && value.size > 0 && typeof value.type === 'string' &&
    /^video\/[\w.+-]+$/i.test(value.type) && Number.isSafeInteger(value.index) &&
    Number.isSafeInteger(value.total) && value.index >= 1 && value.index <= value.total;
}

export class TransferSession {
  constructor({ code = '', state, progress, storageChanged, log }) {
    this.isSender = !code;
    this.code = code;
    this.state = state;
    this.progress = progress;
    this.storageChanged = storageChanged;
    this.log = log;
  }

  status(message, { error = false, retry = false } = {}) {
    this.state({ message, error, retry, code: this.peer?.open ? this.code : '', active: !!this.connecting,
      ready: this.isSender && !!this.link?.connection.open && !this.link.sending });
  }

  start(attempt = 0) {
    if (!window.Peer) {
      this.failPeer('転送に必要なPeerJSが読み込めませんでした。');
      return;
    }
    this.connecting = true;
    if (this.isSender) this.code = pairingCode();
    this.status(this.isSender ? '接続番号を取得中…' : 'パソコンに接続中…');

    // Keep PeerJS Cloud signaling, with no TURN relay for the video transfer.
    let peer;
    try {
      peer = new window.Peer(this.isSender ? `ivp-${this.code}` : undefined, { config: { iceServers: [] } });
    } catch (error) {
      this.failPeer(peerError(error));
      return;
    }
    this.peer = peer;
    this.peerTimer = setTimeout(() => this.failPeer('接続サービスから応答がありません。'), CONNECTION_TIMEOUT);
    peer.on('open', () => {
      if (this.peer !== peer) return;
      clearTimeout(this.peerTimer);
      if (this.isSender) {
        this.status('iPhoneからの接続を待っています。');
      } else {
        try {
          this.attach(peer.connect(`ivp-${this.code}`, { label: LABEL, serialization: 'raw', reliable: true }));
        } catch (error) {
          this.failPeer(peerError(error));
        }
      }
    });
    peer.on('connection', (connection) => {
      if (this.peer !== peer || !this.isSender || this.link || connection.label !== LABEL || connection.serialization !== 'raw') {
        connection.close();
        return;
      }
      this.attach(connection);
    });
    peer.on('error', (error) => {
      if (this.peer !== peer) return;
      if (this.isSender && error.type === 'unavailable-id' && attempt < 4) {
        this.close();
        this.start(attempt + 1);
      } else if (!this.link?.connection.open || peer.destroyed) {
        this.failPeer(peerError(error));
      } else {
        this.log(peerError(error));
      }
    });
    peer.on('disconnected', () => {
      if (this.peer === peer && !this.link?.connection.open) {
        this.failPeer('接続サービスから切断されました。');
      }
    });
  }

  failPeer(message) {
    if (this.link) this.endLink(this.link, message, true);
    this.close();
    this.status(message, { error: true, retry: this.isSender });
    this.log(message);
  }

  close() {
    clearTimeout(this.peerTimer);
    this.connecting = false;
    const peer = this.peer;
    this.peer = null;
    const outcome = this.link ? this.endLink(this.link) : this.cleanup;
    peer?.destroy();
    return outcome;
  }

  attach(connection) {
    if (!connection) {
      this.failPeer('パソコンとの接続を開始できませんでした。');
      return;
    }
    const link = { connection, lastPacket: performance.now() };
    this.link = link;
    this.progress(null);
    link.timer = setTimeout(() => this.endLink(link, '端末間で接続できません。同じWi-Fiに接続しているか確認してください。', true), CONNECTION_TIMEOUT);
    connection.on('open', () => {
      if (this.link !== link) return;
      link.wasOpen = true;
      clearTimeout(link.timer);
      if (!this.isSender) {
        link.watchdog = setInterval(() => {
          if ((link.file || link.moreExpected) && performance.now() - link.lastPacket > TRANSFER_TIMEOUT) {
            this.endLink(link, '受信が途中で止まりました。', true);
          }
        }, 4000);
      }
      this.log('WebRTC接続を確立しました。');
      this.status(this.isSender ? '接続しました。送る動画を選んでください。' : '接続しました。パソコンで動画を選んでください。');
    });
    connection.on('data', (value) => this.handleData(link, value));
    connection.on('close', () => {
      const interrupted = !!(link.file || link.moreExpected || link.sending || !link.wasOpen);
      this.endLink(link, '端末との接続が切れました。', interrupted);
    });
    connection.on('error', (error) => this.endLink(link, `転送接続エラー（${error.message}）。`, true));
  }

  endLink(link, message = '', error = false) {
    if (this.link !== link) return;
    this.link = null;
    if (!this.isSender) this.connecting = false;
    clearTimeout(link.timer);
    clearInterval(link.watchdog);
    link.ack?.reject(new Error(message || '転送が中断されました。'));
    link.connection.close();

    const hadFile = !!link.file;
    const cleanup = async () => {
      await link.task;
      if (!link.file?.writer) return false;
      await link.file.writer.abort();
      link.file = null;
      this.storageChanged();
      return true;
    };
    const outcome = cleanup().catch((failure) => {
      this.log(`書きかけデータの削除エラー：${errorMessage(failure)}`);
      return null;
    });
    this.cleanup = outcome;

    if (message) {
      this.log(message);
      const retry = this.isSender && !this.peer?.open;
      this.status(message, { error, retry });
      if (hadFile) {
        void outcome.then((success) => {
          if (this.link || !this.peer) return;
          if (success === null) this.status(`${message} 書きかけデータの削除に失敗しました。`, { error: true, retry });
          if (success === true) this.status(`${message} 未完了のデータを削除しました。`, { error: true, retry });
        });
      }
    }
    if (!this.isSender && this.peer) {
      const peer = this.peer;
      void outcome.then(() => { if (this.peer === peer) this.close(); });
    }
    return outcome;
  }

  handleData(link, value) {
    if (this.link !== link) return;
    link.lastPacket = performance.now();
    try {
      if (!this.isSender && value instanceof ArrayBuffer) {
        const file = link.file;
        if (link.task || !file?.writer || !value.byteLength || value.byteLength > CHUNK_SIZE ||
            file.buffered + value.byteLength > Math.min(PART_SIZE, file.size - file.savedBytes)) {
          throw new Error('受信したデータのサイズが正しくありません。');
        }
        file.parts.push(value);
        file.buffered += value.byteLength;
        return;
      }
      if (typeof value !== 'string' || value.length > 4096) throw new Error('転送メッセージが正しくありません。');
      const message = JSON.parse(value);
      if (typeof message?.kind !== 'string') throw new Error('転送メッセージが正しくありません。');
      if (message.kind === 'error') {
        this.endLink(link, `相手側で転送に失敗しました。 ${String(message.message).slice(0, 180)}`, true);
      } else if (this.isSender) {
        if (message.kind !== 'ack' || !link.ack) throw new Error('受信側から予期しない応答がありました。');
        link.ack.resolve(message);
      } else {
        if (link.task) throw new Error('保存中に追加のデータを受信しました。');
        link.task = this.storeReceived(link, message)
          .catch((error) => this.reportTransferError(link, error))
          .finally(() => { link.task = null; });
      }
    } catch (error) {
      this.reportTransferError(link, error);
    }
  }

  reportTransferError(link, error) {
    if (this.link !== link) return;
    const message = errorMessage(error);
    try { sendControl(link, { kind: 'error', message: message.slice(0, 180) }); } catch { /* connection already lost */ }
    this.endLink(link, `転送エラー。${message}`, true);
  }

  async storeReceived(link, message) {
    if (message.kind === 'file' && !link.file && fileHeader(message)) {
      const file = { ...message, parts: [], buffered: 0, savedBytes: 0, started: performance.now() };
      link.file = file;
      file.writer = await beginImport(file);
      if (this.link !== link) return;
      this.status('動画を受信中…');
      this.progress(chunkProgress(file, 0));
      sendControl(link, { kind: 'ack', step: 'file', bytes: 0 });
      return;
    }

    const file = link.file;
    if (!file?.writer) throw new Error('動画の情報を受信できませんでした。');
    if (message.kind === 'part' && file.buffered > 0 && message.bytes === file.savedBytes + file.buffered) {
      const part = new Blob(file.parts, { type: file.type });
      file.parts = [];
      await file.writer.addPart(part);
      if (this.link !== link) return;
      file.savedBytes += file.buffered;
      file.buffered = 0;
      this.progress(chunkProgress(file, file.savedBytes));
      sendControl(link, { kind: 'ack', step: 'part', bytes: file.savedBytes });
      return;
    }
    if (message.kind === 'finish' && message.bytes === file.savedBytes && file.savedBytes === file.size && !file.buffered) {
      await file.writer.finish();
      link.file = null;
      link.moreExpected = file.index < file.total;
      this.storageChanged();
      if (this.link !== link) return;
      this.progress(chunkProgress(file, file.size, true));
      this.status(file.index === file.total ? '受信と保存が完了しました。' : '動画を保存しました。次の動画を待っています。');
      sendControl(link, { kind: 'ack', step: 'finish', bytes: file.size });
      return;
    }
    throw new Error('受信した動画データが正しくありません。');
  }

  expectAck(link, control, bytes) {
    return new Promise((resolve, reject) => {
      const settle = (callback, value) => {
        clearTimeout(timer);
        link.ack = null;
        callback(value);
      };
      const fail = (error) => settle(reject, error);
      const timer = setTimeout(() => fail(new Error('受信側から応答がありません。')), TRANSFER_TIMEOUT);
      link.ack = {
        reject: fail,
        resolve: (message) => {
          if (message.step !== control.kind || message.bytes !== bytes) {
            fail(new Error('受信側の保存結果が一致しません。'));
          } else {
            settle(resolve);
          }
        },
      };
      try { sendControl(link, control); } catch (error) { fail(error); }
    });
  }

  async waitWritable(link, bytes) {
    const channel = link.connection.dataChannel;
    const start = performance.now();
    while (channel.bufferedAmount + bytes > BUFFER_LIMIT) {
      if (this.link !== link || channel.readyState !== 'open') throw new Error('接続が切れました。');
      if (performance.now() - start > TRANSFER_TIMEOUT) throw new Error('送信が途中で止まりました。');
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    if (this.link !== link || channel.readyState !== 'open') throw new Error('接続が切れました。');
    return channel;
  }

  async send(files) {
    const link = this.link;
    if (!this.isSender || !link?.connection.open || link.sending || !files.length) return;
    let entries;
    try {
      entries = files.map((file) => ({ file, info: videoInfo(file) }));
    } catch (error) {
      this.status(errorMessage(error), { error: true });
      return;
    }
    link.sending = true;
    this.status('動画を送信中…');
    try {
      const max = link.connection.peerConnection?.sctp?.maxMessageSize;
      const chunkSize = max > 0 ? Math.min(CHUNK_SIZE, max) : CHUNK_SIZE;
      for (const [index, { file, info }] of entries.entries()) {
        const header = { ...info, kind: 'file', index: index + 1, total: entries.length };
        const progress = { ...header, started: performance.now() };
        this.progress(chunkProgress(progress, 0));
        await this.expectAck(link, header, 0);

        for (let start = 0; start < file.size; start += PART_SIZE) {
          const end = Math.min(start + PART_SIZE, file.size);
          let offset = start;
          while (offset < end) {
            const next = Math.min(offset + chunkSize, end);
            const channel = await this.waitWritable(link, next - offset);
            const chunk = await file.slice(offset, next).arrayBuffer();
            if (this.link !== link) throw new Error('接続が切れました。');
            channel.send(chunk);
            offset = next;
          }
          await this.expectAck(link, { kind: 'part', bytes: end }, end);
          this.progress(chunkProgress(progress, end));
        }

        await this.expectAck(link, { kind: 'finish', bytes: file.size }, file.size);
        this.progress(chunkProgress(progress, file.size, true));
      }
      link.sending = false;
      if (this.link === link) this.status('送信と相手側での保存が完了しました。');
    } catch (error) {
      this.reportTransferError(link, error);
    }
  }
}
