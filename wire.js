import './vendor/peerjs.min.js';

export const PART_SIZE = 4 * 1024 * 1024;
export const CHUNK_SIZE = 64 * 1024;
export const CONNECTION_TIMEOUT = 20_000;
const TRANSFER_TIMEOUT = 45_000;
const BUFFER_LIMIT = 1024 * 1024;
const LABEL = 'ivp-video-v2';
const FRAGMENT = 12000;
const MESSAGE_LIMIT = 32 * 1024 * 1024;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createPeer(id) {
  // PeerJS Cloud performs signaling. No ICE relay is configured.
  return new window.Peer(id, { config: { iceServers: [] } });
}

export function connect(peer, id) {
  return peer.connect(id, { label: LABEL, serialization: 'raw', reliable: true });
}

export function peerError(error) {
  if (error.type === 'peer-unavailable') return 'パソコンが見つかりません（ステーションが起動しているか確認）。';
  if (['network', 'socket-error', 'socket-closed', 'server-error'].includes(error.type)) {
    return '接続サービスにつながりません。インターネット接続を確認してください。';
  }
  if (error.type === 'unavailable-id') return '別のステーション画面で待ち受け中です。';
  return error.message || '端末間で接続できません。同じ Wi-Fi に接続しているか確認してください。';
}

export class Wire {
  constructor(connection, { onOpen, onMessage, onBinary, onRaw, onClose }) {
    this.connection = connection;
    this.controller = new AbortController();
    this.signal = this.controller.signal;
    this.controls = Promise.resolve();
    this.fragments = [];
    this.fragmentLength = 0;
    this.onClose = onClose;
    if (!connection) throw new Error('端末間の接続を開始できませんでした。');
    this.timer = setTimeout(() => this.close(new Error('端末間で接続できません。同じ Wi-Fi に接続しているか確認してください。')), CONNECTION_TIMEOUT);
    connection.on('open', () => {
      if (this.signal.aborted) return;
      clearTimeout(this.timer);
      Promise.resolve().then(() => onOpen?.(this)).catch((error) => this.close(error));
    });
    connection.on('data', (value) => {
      if (this.signal.aborted) return;
      try {
        if (value instanceof ArrayBuffer) {
          if (!onBinary) throw new Error('予期しないファイルデータを受信しました。');
          onBinary(value);
          return;
        }
        if (onRaw && typeof value === 'string' && value.startsWith('{')) { onRaw(value); return; }
        if (typeof value !== 'string' || !['+', '='].includes(value[0])) throw new Error('受信したメッセージが正しくありません。');
        this.fragmentLength += value.length - 1;
        if (this.fragmentLength > MESSAGE_LIMIT) throw new Error('受信したメッセージが大きすぎます。');
        this.fragments.push(value.slice(1));
        if (value[0] === '+') return;
        const message = JSON.parse(this.fragments.join(''));
        this.fragments = [];
        this.fragmentLength = 0;
        if (typeof message?.kind !== 'string') throw new Error('受信したメッセージが正しくありません。');
        Promise.resolve(onMessage(message, this)).catch((error) => this.close(error));
      } catch (error) { this.close(error); }
    });
    connection.on('close', () => this.close(new Error('端末との接続が切れました。')));
    connection.on('error', (error) => this.close(error));
  }

  close(error = new Error('端末との接続を閉じました。')) {
    if (this.signal.aborted) return;
    clearTimeout(this.timer);
    this.controller.abort(error);
    this.connection.close();
    this.onClose?.(error, this);
  }

  async write(data) {
    const bytes = typeof data === 'string' ? data.length * 4 : data.byteLength;
    const channel = this.connection.dataChannel;
    const start = performance.now();
    for (;;) {
      this.signal.throwIfAborted();
      if (channel?.readyState !== 'open') throw new Error('端末との接続が切れました。');
      if (channel.bufferedAmount + bytes <= BUFFER_LIMIT) break;
      if (performance.now() - start > TRANSFER_TIMEOUT) throw new Error('データを送信できませんでした。');
      await sleep(15);
    }
    channel.send(data);
  }

  send(message) {
    const json = JSON.stringify(message);
    const max = this.connection.peerConnection?.sctp?.maxMessageSize;
    const size = max > 0 ? Math.min(FRAGMENT, Math.floor((max - 8) / 4)) : FRAGMENT;
    const task = this.controls.then(async () => {
      if (size < 2 || json.length > MESSAGE_LIMIT) throw new Error('メッセージを送信できません。');
      for (let start = 0; start < json.length;) {
        let end = Math.min(start + size, json.length);
        const last = json.charCodeAt(end - 1);
        if (end < json.length && last >= 0xd800 && last <= 0xdbff) end--;
        await this.write((end < json.length ? '+' : '=') + json.slice(start, end));
        start = end;
      }
    });
    this.controls = task.catch(() => {});
    return task;
  }
}
