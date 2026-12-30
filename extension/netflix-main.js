// Stream Sync — runs in Netflix's own page context.
// Netflix crashes (error M7375) if a video's currentTime is set directly,
// so seeks and play/pause go through Netflix's internal player API instead.
(() => {
  window.addEventListener("message", e => {
    if (e.source !== window || !e.data || e.data.__ws !== "nf") return;
    const { op, t } = e.data;
    try {
      const vp = window.netflix.appContext.state.playerApp.getAPI().videoPlayer;
      // Netflix can hold more than one player (a preloaded next episode, a trailer). Use the one for the
      // title in the address bar, then any "watch" session, then the newest.
      const ids = vp.getAllPlayerSessionIds(), want = (location.pathname.match(/\/watch\/(\d+)/) || [])[1];
      const players = ids.map(id => ({ id, p: vp.getVideoPlayerBySessionId(id) })).filter(x => x.p);
      const pick = players.find(x => want && String(x.p.getMovieId && x.p.getMovieId()) === want)
        || players.filter(x => String(x.id).startsWith("watch")).pop() || players[players.length - 1];
      const p = pick.p;
      if (op === "seek") p.seek(Math.round(t * 1000));
      else if (op === "play") p.play();
      else if (op === "pause") p.pause();
    } catch (err) {
      window.postMessage({ __ws: "nf-fail", op, t }, "*");
    }
  });
})();
