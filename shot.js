// Turns the picture at the top of a start page into its short clip (data-clip). The still stays for anyone who
// asked for less motion, or if the clip can't play. The clip only runs while it's on screen, and has a pause button.
(() => {
  const img = document.querySelector("img[data-clip]");
  if (!img || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  let started = false, paused = false;
  const box = document.createElement("div"), v = document.createElement("video"), b = document.createElement("button");
  const label = () => { b.setAttribute("aria-label", paused ? "Play the clip" : "Pause the clip"); b.firstChild.className = "i i-" + (paused ? "play" : "pause"); };
  function start() {
    started = true;
    box.className = "shotbox"; v.className = "shot"; b.type = "button";
    v.muted = v.loop = v.playsInline = true; v.setAttribute("muted", ""); v.setAttribute("playsinline", "");
    v.poster = img.currentSrc || img.src; v.width = img.width; v.height = img.height; v.setAttribute("aria-label", img.alt);
    b.append(document.createElement("span")); label();
    b.onclick = () => { paused = !paused; label(); if (paused) v.pause(); else v.play().catch(() => {}); };
    v.addEventListener("error", () => box.replaceWith(img), { once: true });
    v.src = img.dataset.clip;
    img.replaceWith(box); box.append(v, b);
    watch.disconnect(); watch.observe(box);
  }
  const watch = new IntersectionObserver(es => {
    const seen = es[es.length - 1].isIntersecting;
    if (!started) { if (seen) start(); return; }
    // Safari in Low Power Mode refuses to start by itself: show the play button instead.
    if (seen && !paused) v.play().catch(e => { if (e.name === "NotAllowedError") { paused = true; label(); } }); else v.pause();
  });
  watch.observe(img);
})();
