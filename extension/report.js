// Stream Sync — "Report an ad" in the popup. Loaded before content.js, which calls adReport().
// Writes down how the player is built at this moment, as plain text, so that a site's ads can be
// recognized later. The file gets sent around, so it's made to be safe to share: element names and
// marks are kept, but any words on screen that aren't in WORDS below come out as "xxx", and links,
// picture addresses, page titles and anything marked as a profile or account are left out.

const adReport = (() => {
  const WORDS = new Set(("ad ads advert adverts advertisement advertisements commercial commercials sponsored break breaks of your the this " +
    "show video program movie episode series will resume resumes continue continues start starts begin begins in after next skip learn more " +
    "second seconds sec minute minutes min left remaining until now playing").split(" "));
  const PRIVATE = /profile|account|avatar|e-?mail|log-?in|sign-?in|user[-_]?(name|menu|info|id)|@/i;
  const AD_MARK = /(^|[^a-z])ads?([^a-z]|$)|advert|commercial|[a-z]Ads?([^a-z]|$)/;
  const ATTRS = /^(role|data-(uia|qa|testid|test-id|test|automation-id|t|state|type))$/;
  const MAX_LINES = 4000, MAX_VISITS = 40000;

  // Digits stay only in short texts like "Ad 1 of 2" or "0:30"; a longer run could be a phone number.
  function mask(s) {
    const digits = (s.match(/\p{N}/gu) || []).length <= 6;
    return s.replace(/[\p{L}\p{M}\p{N}_]+/gu, w =>
      WORDS.has(w.toLowerCase()) || (digits && /^\d{1,2}s?$/.test(w)) ? w : /^\p{N}+$/u.test(w) ? "#" : "xxx");
  }
  const mark = t => PRIVATE.test(t) ? "(private)" : t.replace(/[0-9a-f-]{16,}|\d{4,}/gi, x => /\d/.test(x) ? "#" : x).slice(0, 60);
  const marks = s => /\s/.test(s) ? mask(s.slice(0, 80)) : mark(s);
  const box = r => `${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)}`;
  const shown = el => el.checkVisibility ? el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) : el.getClientRects().length > 0;

  // chrome.dom also opens the closed shadow roots that a page can't look into.
  function shadowOf(el) {
    try { return chrome.dom.openOrClosedShadowRoot(el); } catch { return el.shadowRoot; }
  }
  function videos() {
    const out = [], roots = [document];
    let budget = MAX_VISITS;
    while (roots.length && budget > 0) {
      for (const el of roots.pop().querySelectorAll("*")) {
        if (--budget <= 0) break;
        if (el.tagName === "VIDEO") out.push(el);
        const s = shadowOf(el); if (s) roots.push(s);
      }
    }
    return out;
  }
  const area = v => { const r = v.getBoundingClientRect(); return r.width * r.height; };
  const clock = v => `at ${v.currentTime.toFixed(2)} of ${Number.isFinite(v.duration) ? v.duration.toFixed(2) : v.duration}, ${v.paused ? "paused" : "playing"}`;
  const videoLine = v => `${box(v.getBoundingClientRect())}, ${clock(v)}, speed ${v.playbackRate}, ready ${v.readyState}, ` +
    `picture ${v.videoWidth}x${v.videoHeight}${v.muted ? ", muted" : ""}${shown(v) ? "" : ", hidden"}`;

  // The elements over the video, whatever they're nested in, plus hidden ones whose own marks mention ads.
  function tree(skip, main) {
    const m = main.getBoundingClientRect();
    let lines = 0, visits = 0, cut = false;
    const own = el => [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.data).join(" ").replace(/\s+/g, " ").trim();
    function describe(el) {
      let s = el.tagName.toLowerCase();
      if (el.id) s += "#" + marks(String(el.getAttribute("id")));
      for (const c of [...el.classList].slice(0, 12)) s += "." + mark(c);
      for (const a of el.attributes) if (ATTRS.test(a.name) && a.value) s += ` [${a.name}=${marks(a.value)}]`;
      const label = el.getAttribute("aria-label"); if (label) s += ` [aria-label=${mask(label.slice(0, 80))}]`;
      if (el.tagName === "IFRAME") { try { s += ` [from ${new URL(el.src).hostname}]`; } catch {} }
      return s;
    }
    function walk(el, depth) {
      if (el === skip || /^(script|style|link|meta|noscript|template|path|source|track)$/i.test(el.tagName)) return [];
      if (++visits > MAX_VISITS || lines > MAX_LINES) { cut = true; return []; }
      const names = ["id", "class"].map(n => el.getAttribute(n) || "").concat([...el.attributes].filter(a => ATTRS.test(a.name)).map(a => a.value)).join(" ");
      if (PRIVATE.test(names) && !el.contains(main)) return [];
      const r = el.getBoundingClientRect(), vis = shown(el);
      const over = r.width > 0 && r.height > 0 && r.left < m.right && r.right > m.left && r.top < m.bottom && r.bottom > m.top;
      const inside = [], s = shadowOf(el);
      if (s) {
        const sub = [...s.children].flatMap(c => walk(c, depth + 2));
        if (sub.length) inside.push("  ".repeat(depth + 1) + `(shadow root, ${s.mode})`, ...sub);
      }
      for (const c of el.children) inside.push(...walk(c, depth + 1));
      if (!inside.length && !(over && vis) && !AD_MARK.test(names)) return [];
      lines++;
      const text = own(el);
      return ["  ".repeat(depth) + describe(el) + (text ? ` "${mask(text.slice(0, 80))}"` : "") + ` (${box(r)})` + (vis ? "" : " hidden"), ...inside];
    }
    const out = walk(document.documentElement, 0);
    if (cut) out.push("(cut short, the page is very big)");
    return out;
  }

  // The page alone may not say much, so on Netflix netflix-main.js also reads what the player says about ads.
  function netflix() {
    return new Promise(done => {
      const end = lines => { clearTimeout(t); window.removeEventListener("message", got); done(lines); };
      const got = e => {
        if (e.source !== window || !e.data || e.data.__ws !== "nf-report" || !Array.isArray(e.data.lines)) return;
        end(e.data.lines.slice(0, 600).map(l => String(l).slice(0, 6000)));
      };
      const t = setTimeout(() => end(["(no answer)"]), 1500);
      window.addEventListener("message", got);
      window.postMessage({ __ws: "nf", op: "report" }, "*");
    });
  }

  // `skip` is Stream Sync's own element (names and chat). `seen` says what its ad check finds right now.
  return async (skip, seen) => {
    const all = videos(), main = all.filter(shown).sort((a, b) => area(b) - area(a))[0];
    if (!main) return null;
    const at = new Date().toISOString(), before = all.map(videoLine), page = tree(skip, main), found = seen();
    const extra = /(^|\.)netflix\.com$/.test(location.hostname) ? await netflix() : null;
    await new Promise(r => setTimeout(r, 500));
    const place = location.pathname.split("/").filter(Boolean).map(p => /^(watch|video|play|player|playback|detail|browse)$/.test(p) ? p : "xxx").join("/");
    return [
      `Site: ${location.hostname}/${place}`,
      `Time: ${at}`,
      `Stream Sync ${chrome.runtime.getManifest().version}, window ${innerWidth}x${innerHeight}${document.fullscreenElement ? ", fullscreen" : ""}`,
      `Stream Sync sees an ad now: ${found}`,
      "", "Videos",
      ...before.map((l, i) => `${i + 1}. ${l}${all[i] === main ? " (main)" : ""}\n   half a second later: ${clock(all[i])}`),
      ...(extra ? ["", "Netflix player", ...extra] : []),
      "", "On the page", ...page, "",
    ].join("\n");
  };
})();
