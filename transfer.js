import { PART_SIZE, beginImport, errorMessage } from './storage.js';
import { CHUNK_SIZE } from './wire.js';

const TRANSFER_TIMEOUT = 45_000;

function chunkProgress(file, bytes, final = false) {
  const seconds = Math.max((performance.now() - file.started) / 1000, 0.001);
  return { name: file.name, index: file.index, total: file.total, speed: (bytes - file.offset) / seconds,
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

export class FolderReceiver {
  constructor(callbacks) { Object.assign(this, callbacks); }

  attach(connection) {
    const link = { connection, lastPacket: performance.now(), cancellation: new AbortController() };
    this.link = link;
    this.progress(null);
    link.watchdog = setInterval(() => {
      if (!link.waitingDecision && (link.file || link.moreExpected) && performance.now() - link.lastPacket > TRANSFER_TIMEOUT) {
        this.endLink(link, '受信が途中で止まりました。');
      }
    }, 4000);
  }

  append(data) { if (this.link) this.handleData(this.link, data); }

  close() { return this.link ? this.endLink(this.link) : this.cleanup; }

  endLink(link, message = '') {
    if (this.link !== link) return;
    this.link = null;
    clearInterval(link.watchdog);
    const cleanup = async () => {
      await link.task;
      if (!link.file?.writer) return;
      link.file.writer.close();
      this.storageChanged();
    };
    const outcome = cleanup().catch((failure) => {
      this.log(`中断処理エラー：${errorMessage(failure)}`);
    });
    this.cleanup = outcome;
    link.cancellation.abort();
    link.connection.close();
    this.keepAwake(false);
    if (message) {
      this.log(message);
      this.state(message, true);
    }
    return outcome;
  }

  handleData(link, value) {
    if (this.link !== link) return;
    link.lastPacket = performance.now();
    try {
      if (value instanceof ArrayBuffer) {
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
        this.endLink(link, `相手側で転送に失敗しました。 ${String(message.message).slice(0, 180)}`);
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
    this.endLink(link, `転送エラー。${message}`);
  }

  async storeReceived(link, message) {
    if (message.kind === 'file' && !link.file && fileHeader(message)) {
      if (!/^[0-9a-f]{64}$/.test(message.transferId) ||
          typeof message.folder !== 'string' || message.folder.length > 255) {
        throw new Error('動画フォルダの受信情報が正しくありません。');
      }
      if (message.index === 1) {
        this.skipped(null);
        this.keepAwake(true);
      }
      const file = { ...message, parts: [], buffered: 0 };
      link.file = file;
      file.writer = await beginImport(file, {
        signal: link.cancellation.signal,
        transferId: file.transferId,
        folderName: file.folder,
        allowDuplicate: async (name) => {
          link.waitingDecision = true;
          const pending = () => sendControl(link, { kind: 'pending', step: 'file' });
          pending();
          const timer = setInterval(() => {
            try { pending(); } catch (error) { this.reportTransferError(link, error); }
          }, 10_000);
          try { return await this.allowDuplicate(name, link.cancellation.signal); }
          finally {
            clearInterval(timer);
            link.waitingDecision = false;
            link.lastPacket = performance.now();
          }
        },
      });
      if (this.link !== link) return;
      link.moreExpected = file.index < file.total;
      if (file.writer?.complete) {
        link.file = null;
        if (!link.moreExpected) this.keepAwake(false);
        this.progress(null);
        sendControl(link, { kind: 'ack', step: 'file', complete: true, bytes: file.size });
        return;
      }
      if (!file.writer) {
        link.file = null;
        if (!link.moreExpected) this.keepAwake(false);
        this.skipped(file.name);
        this.progress(null);
        this.state(link.moreExpected ? '重複をスキップしました。次の動画を待っています。' : '受け取りが完了しました。');
        sendControl(link, { kind: 'ack', step: 'file', skipped: true });
        return;
      }
      file.savedBytes = file.offset = file.writer.offset;
      file.started = performance.now();
      this.storageChanged();
      this.state('動画を受信中…');
      this.progress(chunkProgress(file, file.offset));
      sendControl(link, { kind: 'ack', step: 'file', bytes: file.offset });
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
      if (!link.moreExpected) this.keepAwake(false);
      this.progress(chunkProgress(file, file.size, true));
      this.state(file.index === file.total ? '受信と保存が完了しました。' : '動画を保存しました。次の動画を待っています。');
      sendControl(link, { kind: 'ack', step: 'finish', bytes: file.size });
      return;
    }
    throw new Error('受信した動画データが正しくありません。');
  }
}
