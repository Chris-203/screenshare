// Stream Sync — runs in Netflix's own page context.
// Netflix crashes (error M7375) if a video's currentTime is set directly,
// so seeks and play/pause go through Netflix's internal player API instead.
(() => {
  // For "Report an ad" (report.js): the player's clock, the names of its functions, and anything in its
  // state whose name mentions ads. Only names, numbers and yes/no leave here, never text, and long numbers
  // (they could be ids) are dropped. Nothing is called except the clock and the state.
  const AD_KEY = /(^|[^A-Za-z])([Aa]ds?(?![a-z])|ADS?(?![A-Za-z]))|[a-z]Ads?(?![a-z])|[Aa]dvert/;
  const PRIVATE = /profile|account|user|e?mail|member/i;
  const plain = k => /^[A-Za-z_$][\w$]{0,40}$/.test(k) && !/\d{4}/.test(k) ? k : "#";
  const show = v => typeof v === "number" ? (Math.abs(v) < 2e7 ? String(v) : "(long number)") : typeof v === "boolean" || v == null ? String(v) : `(${Array.isArray(v) ? "list of " + v.length : typeof v})`;
  function functionsOf(o) {
    const out = new Set();
    for (let p = o; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
      for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(p))) if (typeof d.value === "function") out.add(plain(k));
    }
    return [...out].slice(0, 200).join(" ");
  }
  function adState(start) {
    const out = [], seen = new Set();
    let budget = 20000;
    const walk = (o, path, depth, inAd) => {
      if (!o || typeof o !== "object" || seen.has(o) || depth > 8 || o instanceof Node || o === window) return;
      seen.add(o);
      for (const k of Object.keys(o)) {
        if (--budget <= 0 || out.length >= 400) return;
        if (PRIVATE.test(k)) continue;
        const d = Object.getOwnPropertyDescriptor(o, k);
        if (!d || !("value" in d)) continue;   // a getter could do something, so it isn't touched
        const ad = inAd || AD_KEY.test(k), at = path ? `${path}.${plain(k)}` : plain(k);
        if (ad) out.push(`${at} = ${show(d.value)}`);
        walk(d.value, at, depth + 1, ad);
      }
    };
    walk(start, "", 0, false);
    return out;
  }
  function report(app, api, p) {
    const lines = [], add = (what, f) => { try { lines.push(`${what}: ${f()}`); } catch { lines.push(`${what}: (failed)`); } };
    add("clock", () => show(p.getCurrentTime()));
    add("length", () => show(p.getDuration()));
    add("player functions", () => functionsOf(p));
    add("api functions", () => functionsOf(api) + " | " + functionsOf(api.videoPlayer));
    try { const s = adState(app.getState ? app.getState() : app.state); lines.push(`state about ads: ${s.length ? "" : "none"}`, ...s); } catch { lines.push("state about ads: (failed)"); }
    return lines;
  }

  window.addEventListener("message", e => {
    if (e.source !== window || !e.data || e.data.__ws !== "nf") return;
    const { op, t } = e.data;
    try {
      const app = window.netflix.appContext.state.playerApp, api = app.getAPI(), vp = api.videoPlayer;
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
      else if (op === "report") window.postMessage({ __ws: "nf-report", lines: report(app, api, p) }, "*");
    } catch (err) {
      if (op === "report") return window.postMessage({ __ws: "nf-report", lines: ["(no player found)"] }, "*");
      window.postMessage({ __ws: "nf-fail", op, t }, "*");
    }
  });
})();
