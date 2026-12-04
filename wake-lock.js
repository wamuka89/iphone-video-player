export class ScreenAwake {
  constructor(video, log) {
    Object.assign(this, { video, log });
    this.isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.releaseLock();
      else this.refresh();
    });
    document.addEventListener('click', (event) => {
      if (event.isTrusted) this.refresh();
    });
    video.addEventListener('pause', () => {
      if (this.shouldPlayFallback && video.paused) this.log('消灯防止用の予備動画が一時停止しました。');
    });
    video.addEventListener('error', () => {
      if (this.active && video.error) this.log(`消灯防止用の予備動画の読み込み失敗（${video.error.code}）：${video.error.message}`);
    });
  }

  setActive(active) {
    if (active) {
      this.active = true;
      this.refresh();
    } else if (this.active) {
      this.active = false;
      this.needsFallback = false;
      this.stopVideo();
      this.releaseLock();
    }
  }

  get visibleAndActive() {
    return this.active && !document.hidden;
  }

  get shouldPlayFallback() {
    return this.visibleAndActive && (this.isIOS || this.needsFallback);
  }

  refresh() {
    if (!this.visibleAndActive) return;
    // 操作ハンドラから呼ばれた場合は、その場で request() と play() を呼ぶ。
    void this.playFallback();
    void this.acquire();
  }

  async acquire() {
    if ((this.lock && !this.lock.released) || this.request) return;
    const request = {};
    this.request = request;
    try {
      if (!navigator.wakeLock) throw new Error('Screen Wake Lock を利用できません。');
      const lock = await navigator.wakeLock.request('screen');
      if (lock.released) throw new Error('取得直後に解除されました。');
      this.log('Screen Wake Lock を取得しました。');
      lock.addEventListener('release', () => {
        this.log('Screen Wake Lock が解除されました。');
        if (this.lock !== lock) return;
        this.lock = null;
        this.needsFallback = true;
        void this.playFallback();
      }, { once: true });
      if (this.request !== request || !this.visibleAndActive) {
        await this.unlock(lock);
        return;
      }
      this.lock = lock;
      this.needsFallback = false;
      if (!this.isIOS) this.stopVideo();
    } catch (error) {
      this.log(`Screen Wake Lock の取得失敗：${error.name} ${error.message}`);
      if (this.request === request && this.visibleAndActive && !this.isIOS && !this.needsFallback) {
        this.needsFallback = true;
        void this.playFallback();
      }
    } finally {
      if (this.request === request) this.request = null;
    }
  }

  async playFallback() {
    if (!this.shouldPlayFallback || !this.video.paused) return;
    try {
      await this.video.play();
      this.log('消灯防止用の予備動画を再生しました。');
    } catch (error) {
      if (error.name !== 'AbortError' || this.shouldPlayFallback) {
        this.log(`消灯防止用の予備動画の再生失敗：${error.name} ${error.message}`);
      }
    }
  }

  stopVideo() {
    if (this.video.paused) return;
    this.video.pause();
    this.log('消灯防止用の予備動画を停止しました。');
  }

  releaseLock() {
    this.request = null;
    const lock = this.lock;
    this.lock = null;
    if (lock) void this.unlock(lock);
  }

  async unlock(lock) {
    try {
      await lock.release();
    } catch (error) {
      this.log(`Screen Wake Lock の解除失敗：${error.name} ${error.message}`);
    }
  }
}
