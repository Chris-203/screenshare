// Test stand-in for YouTube's iframe player API. Same surface party.html uses, with a clock instead of a picture.
// Like the real player, play and skip go through "buffering" (3) for a while before "playing" (1) or "paused" (2),
// and there is no event for a skip. self.__yt.user* are what the person does with the player's own controls.
(() => {
  // ms of buffering after a skip or the first play. Playing on from a spot that has loaded takes 100 ms.
  const LOAD = self.__ytLoad || 600;
  class Player {
    constructor(el, opts) {
      const box = document.createElement("div"); box.id = el.id; el.replaceWith(box);
      Object.assign(this, { box, opts, state: -1, t: (opts.playerVars || {}).start || 0, at: performance.now(), wanted: false, timer: 0 });
      self.__yt = this;
      setTimeout(() => { this._set(5); opts.events.onReady({ target: this }); }, 200);
    }
    _set(s) { this.t = this.getCurrentTime(); this.at = performance.now(); if (s === this.state) return; this.state = s; this.opts.events.onStateChange({ data: s, target: this }); }
    _load() { clearTimeout(this.timer); this._set(3); this.timer = setTimeout(() => { this.loaded = true; this._set(this.wanted ? 1 : 2); }, this.loaded ? 100 : LOAD); }
    getCurrentTime() { return this.state === 1 ? this.t + (performance.now() - this.at) / 1000 : this.t; }
    getDuration() { return 600; }
    getVideoData() { return { title: "Test video" }; }
    playVideo() { if (this.state === 1 || (this.state === 3 && this.wanted)) return; this.wanted = true; this._load(); }
    pauseVideo() { this.wanted = false; clearTimeout(this.timer); if (this.state !== 5 && this.state !== -1) this._set(2); }
    seekTo(t) { this.loaded = false; this.seeks = (this.seeks || 0) + 1; this.t = t; this.at = performance.now(); if (this.state === 5 || this.state === -1) this.wanted = true; this._load(); }
    destroy() { clearTimeout(this.timer); this.box.remove(); }
    userPlay() { this.playVideo(); }
    userPause() { this.pauseVideo(); }
    userSeek(t) { this.seekTo(t); }
    userDrag(t) { const on = this.wanted; if (on) this.pauseVideo(); this.wanted = on; this.seekTo(t); }
  }
  self.YT = { Player };
  setTimeout(() => self.onYouTubeIframeAPIReady(), 0);
})();
