import { errorMessage, loadVideo, savePosition } from './storage.js';
import { playableTime, timeline } from './cuts.js';

const SPEEDS = [1, 1.25, 1.5, 1.75, 2];
const METHODS = ['video', 'audio', 'audio-only'];
const SILENT_AUDIO_URL = new URL('./silent.mp3', import.meta.url).href;
const AUDIO_SYNC_INTERVAL_MS = 3000;
const AUDIO_SWITCH_TOLERANCE_SECONDS = 0.5;

export class Player {
  constructor({ video, audio, log, status, show, speed, showAudioMode, showPlayback, onTime }) {
    Object.assign(this, { video, audio, log, status, show, speed, showAudioMode, showPlayback, onTime });
    this.active = video;
    this.rate = 1;
    this.method = 'video';
    this.audioUnlock = null;
    this.lastAudioSync = -Infinity;
    this.visibilityPlayback = null;
    this.pendingSeek = new Map();
    this.session = navigator.mediaSession;

    for (const media of [video, audio]) {
      const label = media.tagName.toLowerCase();
      media.preservesPitch = true;
      if ('webkitPreservesPitch' in media) media.webkitPreservesPitch = true;
      media.addEventListener('loadedmetadata', () => {
        if (this.pendingSeek.has(media)) this.seek(media, this.pendingSeek.get(media));
        if (media === audio) this.syncAudio();
        if (media === this.active) {
          this.updateCutTimeline();
          this.onTime();
          this.updatePosition();
        }
      });
      media.addEventListener('play', (event) => {
        if (!this.url) return;
        this.log(`${label} play`);
        if (this.active !== media || media.paused) return;
        if (media === video && event.isTrusted && navigator.userActivation?.isActive !== false) this.unlockAudio();
        this.applyCut(true);
        this.runCutFrame();
        if (media === video) this.syncAudio();
        this.wantsPlayback = true;
        this.status('');
        if (this.session) this.session.playbackState = 'playing';
        this.updatePlaybackControls();
        this.updatePosition();
      });
      media.addEventListener('playing', () => {
        const transition = this.visibilityPlayback;
        if (transition?.target !== media || this.active !== media || media.paused) return;
        this.visibilityPlayback = null;
        const visibility = media === audio ? 'hidden' : 'visible';
        this.log(`${visibility} → ${label} playing: ${Math.round(performance.now() - transition.startedAt)} ms`);
      });
      media.addEventListener('pause', () => {
        if (!this.url) return;
        this.log(`${label} pause`);
        if (this.active !== media || !media.paused) return;
        this.visibilityPlayback = null;
        if (!document.hidden) this.wantsPlayback = false;
        if (this.session) this.session.playbackState = 'paused';
        this.updatePlaybackControls();
        this.persist();
        this.updatePosition();
      });
      media.addEventListener('ended', () => {
        if (this.active !== media || !this.url) return;
        this.visibilityPlayback = null;
        this.wantsPlayback = false;
        this.log(`${label} ended`);
        if (this.session) this.session.playbackState = 'paused';
        this.updatePlaybackControls();
        this.persist();
        this.updatePosition();
      });
      media.addEventListener('timeupdate', () => {
        if (this.active !== media || !this.url) return;
        this.applyCut();
        if (this.editing) this.onTime();
        const now = performance.now();
        if (media === video && !audio.seeking && now - this.lastAudioSync >= AUDIO_SYNC_INTERVAL_MS) this.syncAudio();
        if (now - this.lastSaved >= 5000) this.persist();
        if (now - this.lastPositionUpdate >= 1000) this.updatePosition();
      });
      media.addEventListener('seeked', () => {
        if (this.active !== media || !this.url) return;
        if (this.cutEnded && media.currentTime < this.cutTimeline?.segments.at(-1)[1]) this.cutEnded = false;
        if (!media.paused) this.applyCut();
        if (this.editing) this.onTime();
        if (media === video) this.syncAudio();
        this.persist();
        this.updatePosition();
      });
      media.addEventListener('ratechange', () => {
        if (media === video) this.syncAudio();
        if (this.active === media) this.updatePosition();
      });
      media.addEventListener('error', () => {
        if (!media.error || !this.url) return;
        const detail = `${label} エラー（${media.error.code}）${media.error.message ? ` ${media.error.message}` : ''}`;
        this.log(detail);
        if (this.active === media) {
          this.visibilityPlayback = null;
          this.status(`${label === 'video' ? '動画' : '音声'}を再生できませんでした。`, true);
        }
      });
    }

    document.addEventListener('visibilitychange', () => {
      const startedAt = performance.now();
      this.log(`visibility: ${document.visibilityState}`);
      this.persist();
      this.syncVisibility(startedAt);
      this.runCutFrame();
    });
    window.addEventListener('pagehide', () => this.persist());
  }

  async open(id, name) {
    this.close();
    this.id = id;
    const request = {};
    this.request = request;
    this.show(name);
    this.status('動画を読み込み中…');
    try {
      const { video, blob } = await loadVideo(id);
      if (this.request !== request) return;
      this.show(video.name);
      this.cut = video.cut;
      this.url = URL.createObjectURL(blob);
      this.video.src = this.url;
      this.lastSaved = performance.now();
      this.lastPositionUpdate = 0;
      this.lastPosition = video.position;
      this.setRate(1);
      this.seek(this.video, video.position);
      this.prepareAudio();
      this.setMediaSession(video.name);
      this.status('');
      this.updatePlaybackControls();
      this.syncVisibility();
    } catch (error) {
      if (this.request !== request) return;
      const detail = errorMessage(error);
      this.status(`読み込みエラー。${detail}`, true);
      this.log(`動画の読み込みエラー：${detail}`);
    }
  }

  close() {
    this.persist();
    this.request = null;
    this.id = null;
    this.wantsPlayback = false;
    this.visibilityPlayback = null;
    this.editing = false;
    this.cutEnded = false;
    this.cut = this.cutTimeline = this.cutJump = null;
    cancelAnimationFrame(this.cutFrame);
    this.cutFrame = null;
    if (this.url) {
      const url = this.url;
      this.url = null;
      for (const media of [this.video, this.audio]) {
        if (media.hasAttribute('src')) this.unload(media);
      }
      URL.revokeObjectURL(url);
      this.setMediaSession('');
    }
    this.active = this.video;
    this.updatePlaybackControls();
    this.show('');
  }

  unload(media) {
    this.pendingSeek.delete(media);
    media.pause();
    media.removeAttribute('src');
    media.load();
  }

  setRate(rate) {
    if (!SPEEDS.includes(rate)) return;
    this.rate = rate;
    for (const media of [this.video, this.audio]) {
      media.defaultPlaybackRate = rate;
      media.playbackRate = rate;
    }
    this.speed(rate);
    this.updatePosition();
  }

  setMethod(method) {
    if (!METHODS.includes(method)) return;
    const changed = method !== this.method;
    this.method = method;
    this.log(`バックグラウンド方式：方式${METHODS.indexOf(method) + 1}`);
    this.prepareAudio();
    if (method === 'audio') this.syncVisibility();
    else if (changed) this.switchMedia(this.video);
    if (method === 'video' && this.audio.hasAttribute('src')) this.unload(this.audio);
    this.updatePlaybackControls();
  }

  prepareAudio() {
    const { audio } = this;
    if (!this.url || this.method === 'video' || audio.src === this.url) return;
    this.pendingSeek.delete(audio);
    audio.preload = 'auto';
    audio.src = this.url;
    audio.load();
    audio.playbackRate = this.rate;
    this.lastAudioSync = -Infinity;
  }

  syncAudio() {
    const { audio, video } = this;
    if (this.method !== 'audio' || document.hidden || this.active !== video || !this.url ||
        video.paused || video.ended || video.seeking || !audio.paused || audio.src !== this.url ||
        audio.readyState === 0) return;
    this.lastAudioSync = performance.now();
    if (audio.currentTime !== video.currentTime) this.seek(audio, video.currentTime);
  }

  unlockAudio() {
    const { audio } = this;
    if (this.method !== 'audio' || this.audioUnlock || document.hidden || this.active === audio) return;

    const attempt = {};
    this.audioUnlock = attempt;
    const finish = (error) => {
      if (this.audioUnlock !== attempt) return;
      if (error) {
        this.audioUnlock = null;
        this.log(`方式2 audio 解錠失敗：${error.name} ${error.message}`);
      } else {
        this.log('方式2 audio 解錠成功');
      }
    };

    const wasMuted = audio.muted;
    try {
      if (audio.src !== SILENT_AUDIO_URL) audio.src = SILENT_AUDIO_URL;
      audio.muted = true;
      const playback = audio.play();
      const accepted = !audio.paused;
      audio.pause();
      // 受理済みの play() でも、直後の pause() で Promise は AbortError になり得る。
      playback.then(() => finish(), (error) => finish(accepted && error.name === 'AbortError' ? null : error));
    } catch (error) {
      finish(error);
    } finally {
      audio.muted = wasMuted;
      this.prepareAudio();
    }
  }

  togglePlayback() {
    if (!this.url) return;
    const media = this.active;
    if (media.paused || media.ended) this.play(media);
    else {
      this.wantsPlayback = false;
      media.pause();
    }
  }

  toggleAudioOnly() {
    if (this.method !== 'audio-only') return;
    this.switchMedia(this.active === this.audio ? this.video : this.audio, true);
  }

  updatePlaybackControls() {
    const available = !!this.url && this.method === 'audio-only';
    const audioOnly = available && this.active === this.audio;
    const playing = !this.active.paused && !this.active.ended;
    this.showAudioMode(available, audioOnly, audioOnly && playing);
    this.showPlayback(!!this.url, playing);
  }

  seek(media, position) {
    if (!Number.isFinite(position)) return;
    const target = Math.max(0, Number.isFinite(media.duration) ? Math.min(position, media.duration) : position);
    if (media.readyState === 0) this.pendingSeek.set(media, target);
    else this.pendingSeek.delete(media);
    try { media.currentTime = target; } catch (error) { this.log(`シークエラー：${error.message}`); }
  }

  get duration() {
    return Number.isFinite(this.video.duration) ? this.video.duration : this.active.duration;
  }

  get position() {
    return this.pendingSeek.get(this.active) ?? this.active.currentTime;
  }

  setCutEditing(editing) {
    this.editing = editing;
    this.cutEnded = false;
    this.cutJump = null;
    if (editing) {
      this.wantsPlayback = false;
      this.active.pause();
    } else {
      this.applyCut();
      this.runCutFrame();
    }
  }

  updateCutTimeline(cut = this.cut) {
    this.cut = cut;
    this.cutTimeline = cut && Number.isFinite(this.duration) && this.duration > 0 ? timeline(cut, this.duration) : null;
    if (!this.cutTimeline?.segments.length) this.cutTimeline = null;
  }

  applyCut(starting = false) {
    const { active: media, cutTimeline: cut } = this;
    if (!cut || this.editing || media.readyState === 0 || (media.seeking && !starting)) return;
    const at = this.position;
    const target = playableTime(cut, at);
    if (target !== null) {
      if (target === at) {
        this.cutJump = null;
        return;
      }
      const same = this.cutJump?.media === media && this.cutJump.target === target;
      const now = performance.now();
      if (same && now - this.cutJump.at < 300 && target - at < 0.35) return;
      this.cutJump = { media, target, at: now };
      this.seek(media, target);
      return;
    }
    if (starting) {
      this.cutEnded = false;
      this.seek(media, cut.segments[0][0]);
    } else if (!media.paused) {
      this.cutEnded = true;
      this.wantsPlayback = false;
      media.pause();
      this.seek(media, cut.segments.at(-1)[1]);
    }
  }

  runCutFrame() {
    if (this.cutFrame || document.hidden || this.active.paused || !this.cutTimeline || this.editing) return;
    this.cutFrame = requestAnimationFrame(() => {
      this.cutFrame = null;
      if (this.active.paused) return;
      this.applyCut();
      this.runCutFrame();
    });
  }

  syncVisibility(startedAt) {
    if (this.method === 'audio') this.switchMedia(document.hidden ? this.audio : this.video, false, startedAt);
  }

  switchMedia(target, startPlayback = false, visibilityStartedAt) {
    if (!this.url || target === this.active) return;
    this.persist();
    const from = this.active;
    const at = this.pendingSeek.get(from) ?? from.currentTime;
    const targetAt = this.pendingSeek.get(target) ?? target.currentTime;
    const playing = startPlayback || !from.paused || this.wantsPlayback;
    const useAudioPosition = this.method === 'audio' && target === this.audio && document.hidden &&
      playing && !target.ended && Math.abs(targetAt - at) < AUDIO_SWITCH_TOLERANCE_SECONDS;
    this.active = target;
    this.wantsPlayback = playing;
    this.visibilityPlayback = playing && visibilityStartedAt !== undefined
      ? { target, startedAt: visibilityStartedAt }
      : null;
    from.pause();
    target.playbackRate = this.rate;
    this.status('');
    this.updatePlaybackControls();
    if (!useAudioPosition && targetAt !== at) this.seek(target, at);
    if (playing) this.play(target);
    else if (this.session) this.session.playbackState = 'paused';
    const position = useAudioPosition ? targetAt : at;
    this.log(`${from.tagName.toLowerCase()} → ${target.tagName.toLowerCase()} ${position.toFixed(1)}秒 / ${this.rate}倍`);
    this.updatePosition();
  }

  play(media) {
    this.applyCut(true);
    const url = this.url;
    const background = this.method === 'audio' && media === this.audio && document.hidden;
    const unlock = this.audioUnlock;
    const transition = this.visibilityPlayback;
    media.play().catch((error) => {
      if (background) {
        if (error.name === 'NotAllowedError' && this.audioUnlock === unlock) this.audioUnlock = null;
        this.log(`方式2 バックグラウンド audio play エラー：${error.name} ${error.message}`);
      }
      if (transition?.target === media && this.visibilityPlayback === transition) this.visibilityPlayback = null;
      if (this.url !== url || this.active !== media || error.name === 'AbortError') return;
      if (!background) this.log(`${media.tagName.toLowerCase()} play エラー：${error.name} ${error.message}`);
      this.status(document.hidden ? 'バックグラウンドでの再生を開始できませんでした。' : '再生ボタンを押して再開してください。', true);
      if (this.session) this.session.playbackState = 'paused';
      this.updatePlaybackControls();
    });
  }

  persist() {
    if (!this.url || this.active.readyState === 0 || this.pendingSeek.has(this.active)) return;
    const position = this.active.ended || this.cutEnded ? 0 : this.active.currentTime;
    if (!Number.isFinite(position) || position === this.lastPosition) return;
    this.lastSaved = performance.now();
    this.lastPosition = position;
    savePosition(this.id, position).catch((error) => this.log(`再生位置の保存エラー：${errorMessage(error)}`));
  }

  setMediaSession(title) {
    if (!this.session) return;
    if ('MediaMetadata' in window) this.session.metadata = title ? new MediaMetadata({ title }) : null;
    this.session.playbackState = title ? 'paused' : 'none';
    const jump = (seconds) => this.seek(this.active, (this.pendingSeek.get(this.active) ?? this.active.currentTime) + seconds);
    const actions = {
      play: () => {
        this.wantsPlayback = true;
        this.log('Media Session play');
        this.play(this.active);
      },
      pause: () => {
        this.wantsPlayback = false;
        this.log('Media Session pause');
        this.active.pause();
        this.persist();
      },
      seekbackward: () => { this.log('Media Session 10秒戻る'); jump(-10); },
      seekforward: () => { this.log('Media Session 30秒送る'); jump(30); },
    };
    for (const [key, handler] of Object.entries(actions)) {
      try { this.session.setActionHandler(key, title ? handler : null); }
      catch (error) { if (title) this.log(`Media Session ${key}：${error.name}`); }
    }
    if (!title) this.session.setPositionState?.();
  }

  updatePosition() {
    if (!this.url || !this.session?.setPositionState) return;
    const { duration, currentTime, playbackRate } = this.active;
    if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(currentTime)) return;
    this.lastPositionUpdate = performance.now();
    this.session.setPositionState({ duration, position: Math.min(duration, Math.max(currentTime, 0)), playbackRate });
  }
}
