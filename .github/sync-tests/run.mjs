#!/usr/bin/env node
// Sync drift tests. Two separate headless Chromium browsers play the same test video,
// one as host and one as viewer, and the run fails if their playback positions end up
// further apart than the limits below.
//
//   cd .github/sync-tests && npm ci && npx playwright install chromium
//   node run.mjs                 all five suites
//   node run.mjs party           only the watch party page (party.html)
//   node run.mjs youtube         only the watch party page with a (stand-in) YouTube player
//   node run.mjs extension       only the Stream Sync extension
//   node run.mjs screen          only the screen share page's sound (index.html)
//   node run.mjs report          only the extension's "Report an ad" file
//   node run.mjs party --fault   drops sync messages on purpose; must exit 1
//
// What is real: party.html and every extension script, unmodified, in real browsers
// playing a real video. What is replaced: PeerJS, by fake-peer.js, which carries the same
// messages through a small hub in this file with added latency and jitter. So this checks
// the sync logic, not WebRTC or the public PeerJS broker. The screen suite is the exception:
// its media call is a real RTCPeerConnection, with only the offer and answer going through the hub.
//
// The youtube suite also replaces YouTube's player, by fake-youtube.js.
//
// Exit codes: 0 in sync, 1 drift over a limit, 2 the test itself broke.

import { createServer } from "node:http";
import { appendFileSync, cpSync, createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { WebSocketServer } from "ws";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const num = (name, def) => (process.env[name] ? Number(process.env[name]) : def);

// ---------------------------------------------------------------- limits (milliseconds)
// While playing, the worst sample in each measuring window must stay under these.
// party.html nudges playback speed until it is within 25 ms and seeks past 400 ms.
// YouTube can't be nudged, so party.html leaves a gap under 600 ms alone there.
// The extension lets a gap under 150 ms be, closes one under 2 s by speed on a 4 s heartbeat, and
// seeks past that, so its limit is looser. Paused limits match each tool's own snap distance.
const LIMITS = {
  party: { playing: num("SYNC_PARTY_PLAYING_MS", 150), paused: num("SYNC_PARTY_PAUSED_MS", 300) },
  youtube: { playing: num("SYNC_YT_PLAYING_MS", 750), paused: num("SYNC_YT_PAUSED_MS", 300) },
  extension: { playing: num("SYNC_EXT_PLAYING_MS", 500), paused: num("SYNC_EXT_PAUSED_MS", 650) },
};
// Simulated network, each way: fixed delay plus random jitter, delivered in order.
const NET = { delay: num("SYNC_NET_DELAY_MS", 60), jitter: num("SYNC_NET_JITTER_MS", 40) };
// The viewer's wall clock is set this far ahead of the host's, so the ping/pong clock
// estimate has real work to do (page tests only; an extension's clock can't be faked).
const CLOCK_SKEW = num("SYNC_CLOCK_SKEW_MS", 4321);

const args = process.argv.slice(2);
const fault = args.includes("--fault");
const suites = args.filter(a => !a.startsWith("--"));
const want = name => !suites.length || suites.includes(name);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
class DriftError extends Error {}

// ---------------------------------------------------------------- hub (stands in for the broker and the data channel)
function startHub() {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const peers = new Map();   // id -> socket
  const conns = new Map();   // cid -> { a, b } sockets
  const hub = { dropSync: false, dropped: 0, port: 0, close: () => new Promise(r => { wss.clients.forEach(c => c.terminate()); wss.close(r); }) };
  const tx = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };
  // Delayed, but never reordered: a reliable data channel keeps order too.
  const later = (ws, msg) => {
    const at = Math.max(ws.nextAt || 0, Date.now() + NET.delay + Math.random() * NET.jitter);
    ws.nextAt = at;
    // Two timers due in the same millisecond can fire the wrong way round, so each one sends the oldest message waiting.
    (ws.waiting ||= []).push(msg);
    setTimeout(() => tx(ws, ws.waiting.shift()), at - Date.now());
  };
  const SYNC_TYPES = new Set(["state", "cmd", "tick", "play", "pause", "seek"]);
  wss.on("connection", ws => {
    ws.on("message", raw => {
      const m = JSON.parse(raw);
      if (m.op === "register") {
        const id = m.id || `anon-${Math.random().toString(36).slice(2)}`;
        if (peers.has(id)) return tx(ws, { op: "error", type: "unavailable-id" });
        ws.peerId = id; peers.set(id, ws);
        tx(ws, { op: "open", id });
      } else if (m.op === "connect") {
        const target = peers.get(m.to);
        if (!target) return later(ws, { op: "error", type: "peer-unavailable" });
        conns.set(m.cid, { a: ws, b: target });
        later(target, { op: "incoming", cid: m.cid, from: ws.peerId });
        later(target, { op: "connopen", cid: m.cid });
        later(ws, { op: "connopen", cid: m.cid });
      } else if (m.op === "call") {
        const target = peers.get(m.to);
        if (!target) return later(ws, { op: "error", type: "peer-unavailable" });
        conns.set(m.cid, { a: ws, b: target });
        later(target, { op: "incomingcall", cid: m.cid, from: ws.peerId, sdp: m.sdp });
      } else if (m.op === "data" || m.op === "close") {
        const c = conns.get(m.cid); if (!c) return;
        const other = c.a === ws ? c.b : c.a;
        if (m.op === "close") { conns.delete(m.cid); return later(other, { op: "close", cid: m.cid }); }
        if (hub.dropSync && m.payload && SYNC_TYPES.has(m.payload.type)) { hub.dropped++; return; }
        later(other, { op: "data", cid: m.cid, payload: m.payload });
      }
    });
    ws.on("close", () => {
      if (ws.peerId && peers.get(ws.peerId) === ws) peers.delete(ws.peerId);
      for (const [cid, c] of conns) if (c.a === ws || c.b === ws) { conns.delete(cid); later(c.a === ws ? c.b : c.a, { op: "close", cid }); }
    });
  });
  return new Promise(res => wss.on("listening", () => { hub.port = wss.address().port; res(hub); }));
}

// ---------------------------------------------------------------- static server for the repo, with Range (seeking needs it)
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".woff2": "font/woff2", ".json": "application/json", ".png": "image/png", ".webp": "image/webp", ".mp4": "video/mp4", ".webm": "video/webm", ".zip": "application/zip" };
const fakePeerSource = hubPort => `self.__SYNC_TEST_HUB = "ws://127.0.0.1:${hubPort}";\n` + readFileSync(join(here, "fake-peer.js"), "utf8");
function startServer(hubPort) {
  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
    if (path === "/extension/peerjs.min.js") { res.writeHead(200, { "content-type": TYPES[".js"], "cache-control": "no-store" }); return res.end(fakePeerSource(hubPort)); }
    const file = path === "/__sync-test/sample.webm" ? join(here, "sample.webm") : normalize(join(root, path === "/" ? "index.html" : path));
    if (!file.startsWith(root + sep) || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404); return res.end("not found"); }
    const size = statSync(file).size;
    const head = { "content-type": TYPES[extname(file)] || "application/octet-stream", "accept-ranges": "bytes", "cache-control": "no-store", "access-control-allow-origin": "*" };
    const r = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
    if (r && (r[1] || r[2])) {
      const start = r[1] ? Number(r[1]) : Math.max(0, size - Number(r[2]));
      const end = r[1] && r[2] ? Math.min(Number(r[2]), size - 1) : size - 1;
      if (start > end || start >= size) { res.writeHead(416, { "content-range": `bytes */${size}` }); return res.end(); }
      res.writeHead(206, { ...head, "content-range": `bytes ${start}-${end}/${size}`, "content-length": end - start + 1 });
      return createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...head, "content-length": size });
    createReadStream(file).pipe(res);
  });
  return new Promise(res => server.listen(0, "127.0.0.1", () => res({ port: server.address().port, close: () => new Promise(r => { server.closeAllConnections(); server.close(r); }) })));
}

// ---------------------------------------------------------------- measuring
// Each browser reports its own position together with its own high-resolution wall time,
// so the two samples don't have to be taken at exactly the same instant.
const probe = page => page.evaluate(() => {
  if (self.__yt) { const s = __yt.state; return { t: __yt.getCurrentTime(), paused: s !== 1 && s !== 3, ready: 4, at: performance.timeOrigin + performance.now() }; }
  const v = [...document.querySelectorAll("video")].find(x => x.currentSrc && !x.classList.contains("hidden"));
  return v ? { t: v.currentTime, paused: v.paused, ready: v.readyState, at: performance.timeOrigin + performance.now() } : null;
});
const onVideo = (page, fn, arg) => page.evaluate(([src, a]) => {
  const v = [...document.querySelectorAll("video")].find(x => x.currentSrc && !x.classList.contains("hidden"));
  return new Function("v", "a", `return (${src})(v, a)`)(v, a);
}, [fn.toString(), arg]);

function record(suite, step, kind, worst, limit, ok, note = "") {
  results.push({ suite, step, kind, worst, limit, ok, note });
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${step.padEnd(44)} ${kind.padEnd(8)} worst ${(isFinite(worst) ? Math.round(worst) + " ms" : "n/a").padStart(8)}   limit ${limit} ms${note ? "   " + note : ""}`);
  // With --fault one failure is the whole point; the steps after it would only time out.
  if (fault && !ok) throw new DriftError(step);
}
// A yes/no check that isn't a drift measurement.
function check(suite, step, ok, note = "") {
  results.push({ suite, step, kind: "check", worst: NaN, limit: null, ok, note });
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${step.padEnd(44)} check${note ? "    " + note : ""}`);
  if (fault && !ok) throw new DriftError(step);
}

// Both playing: after `settle`, sample for `window` and compare positions.
async function expectPlayingInSync(suite, step, host, viewer, { settle = 4000, window = 6000 } = {}) {
  const limit = LIMITS[suite].playing;
  await sleep(settle);
  const drifts = []; let first = null, last = null, stuck = 0;
  const end = Date.now() + window;
  while (Date.now() < end) {
    const [h, v] = await Promise.all([probe(host), probe(viewer)]);
    if (!h || !v || h.paused || v.paused) stuck++;
    else { drifts.push((v.t - h.t) * 1000 - (v.at - h.at)); first ||= h; last = h; }
    await sleep(250);
  }
  const worst = drifts.reduce((m, d) => Math.max(m, Math.abs(d)), 0);
  const mean = drifts.length ? drifts.reduce((s, d) => s + d, 0) / drifts.length : 0;
  const advanced = first && last ? (last.t - first.t) / ((last.at - first.at) / 1000 || 1) : 0;
  let note = `mean ${mean >= 0 ? "+" : ""}${Math.round(mean)} ms, ${drifts.length} samples`;
  let ok = worst <= limit;
  if (stuck > 0) { ok = false; note = `${stuck} samples with a browser not playing`; }
  else if (advanced < 0.8 || advanced > 1.2) { ok = false; note = `host video advanced at ${advanced.toFixed(2)}x, expected 1x`; }
  record(suite, step, "playing", stuck ? Infinity : worst, limit, ok, note);
}

// Both paused on the same spot.
async function expectPausedInSync(suite, step, host, viewer, { settle = 2500 } = {}) {
  const limit = LIMITS[suite].paused;
  await sleep(settle);
  const [h, v] = await Promise.all([probe(host), probe(viewer)]);
  const bothPaused = h && v && h.paused && v.paused;
  const worst = bothPaused ? Math.abs(v.t - h.t) * 1000 : Infinity;
  record(suite, step, "paused", worst, limit, bothPaused && worst <= limit, bothPaused ? `at ${h.t.toFixed(2)} s` : "a browser is still playing");
}

async function until(what, fn, timeout = 20000) {
  const end = Date.now() + timeout; let lastErr;
  while (Date.now() < end) {
    try { const r = await fn(); if (r) return r; } catch (e) { lastErr = e; }
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${what}${lastErr ? ": " + lastErr.message : ""}`);
}
const hasVideo = page => until("a loaded video", async () => { const p = await probe(page); return p && p.ready >= 2; });

// The steps both suites share once host and viewer are connected and paused at the start.
async function scenario(suite, host, viewer, hub, labels) {
  await onVideo(host, v => v.play());
  await expectPlayingInSync(suite, `${labels.host} presses play`, host, viewer);

  if (fault) { hub.dropSync = true; console.log("  --fault: the hub now drops every sync message"); }

  await onVideo(host, v => { v.currentTime = 60; });
  await expectPlayingInSync(suite, `${labels.host} skips to 1:00 while playing`, host, viewer, { settle: 3500 });

  await onVideo(viewer, v => { v.currentTime = 20; });
  await expectPlayingInSync(suite, `${labels.viewer} skips back to 0:20`, host, viewer, { settle: 3500 });

  await onVideo(host, v => v.pause());
  await expectPausedInSync(suite, `${labels.host} pauses`, host, viewer);

  await onVideo(viewer, v => v.play());
  await expectPlayingInSync(suite, `${labels.viewer} presses play`, host, viewer, { settle: 3500 });

  await onVideo(viewer, v => v.pause());
  await expectPausedInSync(suite, `${labels.viewer} pauses`, host, viewer);

  await onVideo(host, v => { v.currentTime = 100; });
  await expectPausedInSync(suite, `${labels.host} skips to 1:40 while paused`, host, viewer);

  await onVideo(host, v => v.play());
  await expectPlayingInSync(suite, `${labels.host} presses play again`, host, viewer, { settle: 3500 });
}

const LAUNCH_ARGS = ["--autoplay-policy=no-user-gesture-required", "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"];
// Chromium's built-in test camera and mic, allowed without asking. Only the extension suite uses them.
const MEDIA_ARGS = ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--disable-features=WebRtcHideLocalIpsWithMdns"];
const watchErrors = (page, who) => page.on("pageerror", e => console.log(`  [${who} page error] ${e.message}`));

// A press right after the party starts playing. It must count, not be taken for the page's own doing and undone.
async function quickPresses(suite, who, host, viewer, press) {
  await onVideo(host, v => v.pause());
  await expectPausedInSync(suite, "Host pauses before the quick presses", host, viewer);
  await onVideo(host, v => { v.play(); });
  await sleep(700);
  await press(viewer);
  await expectPausedInSync(suite, `${who} pauses right after the host's play`, host, viewer, { settle: 1200 });
  await sleep(6000);
  await expectPausedInSync(suite, `${who}'s quick pause isn't undone`, host, viewer, { settle: 0 });
  await onVideo(viewer, v => { v.play(); });
  await sleep(700);
  await press(host);
  await expectPausedInSync(suite, `Host pauses right after the ${who.toLowerCase()}'s play`, host, viewer, { settle: 1200 });
  await onVideo(host, v => { v.play(); });
  await sleep(3000);
}

// ---------------------------------------------------------------- suite: party.html
async function partySuite(hub, web) {
  console.log(`\nWatch party page (party.html), video link mode. Network ${NET.delay}-${NET.delay + NET.jitter} ms each way, viewer clock ${CLOCK_SKEW} ms ahead.`);
  const base = `http://127.0.0.1:${web.port}`;
  const browsers = await Promise.all([chromium.launch({ args: LAUNCH_ARGS }), chromium.launch({ args: LAUNCH_ARGS })]);
  try {
    const host = await browsers[0].newPage(); watchErrors(host, "host");
    const viewerCtx = await browsers[1].newContext();
    await viewerCtx.addInitScript(skew => { const real = Date.now.bind(Date); Date.now = () => real() + skew; }, CLOCK_SKEW);
    const viewer = await viewerCtx.newPage(); watchErrors(viewer, "viewer");

    await host.goto(`${base}/party.html?host`);
    const code = await until("the party code", () => host.textContent("#codeLabel"));
    await host.click('#tabs button[data-tab="url"]');
    await host.fill("#urlInput", `${base}/__sync-test/sample.webm`);
    await host.press("#urlInput", "Enter");
    await hasVideo(host);

    // The guest's first screen: what's on, before asking and without the host being asked anything.
    const peek = () => viewer.evaluate(() => document.getElementById("peek").classList.contains("hidden") ? "" : `${document.getElementById("peekNote").textContent}|${document.getElementById("peekTitle").textContent}`);
    await viewer.goto(`${base}/party.html?r=ZZZZZZ`);
    check("party", "Guest sees that a party isn't open yet", /hasn't opened the party yet/.test(await until("the closed party note", peek)));
    await viewer.goto(`${base}/party.html?r=${code}`);
    check("party", "Guest sees what's picked before asking to join", await until("the title", peek) === "Up next|sample.webm");
    check("party", "Looking doesn't ask the host for anything", await host.evaluate(() => !document.querySelector("#requests .req")));

    const join = async () => {
      await viewer.goto(`${base}/party.html?r=${code}`);
      await viewer.fill("#nameInput", "Tester");
      await viewer.press("#nameInput", "Enter");
      await host.click("#requests button.primary");   // Allow
      await hasVideo(viewer);
    };
    await join();
    await expectPausedInSync("party", "Viewer joins before anything plays", host, viewer);
    check("party", "Host sees the viewer's name in the status line", await host.textContent("#hostStatus") === "Tester is in the party");
    await scenario("party", host, viewer, hub, { host: "Host", viewer: "Viewer" });
    await quickPresses("party", "Viewer", host, viewer, page => onVideo(page, v => v.pause()));

    // Joining a party that is already playing.
    await join();
    await expectPlayingInSync("party", "Viewer reloads and rejoins mid-playback", host, viewer, { settle: 5000 });

    // The end of the video on a slow network: the viewer's ends before word of the host's ending arrives.
    await onVideo(host, v => { v.currentTime = 143; });
    await sleep(1500);
    const delay = NET.delay; NET.delay = 350;
    await sleep(9000);
    NET.delay = delay;
    const [hEnd, vEnd] = await Promise.all([probe(host), probe(viewer)]);
    check("party", "The video ends on a slow network, nobody starts over", hEnd.t > 149 && vEnd.t > 149, `host at ${hEnd.t.toFixed(1)} s, viewer at ${vEnd.t.toFixed(1)} s`);
    await onVideo(host, v => { v.currentTime = 20; v.play(); });
    await expectPlayingInSync("party", "Host plays it again from 0:20", host, viewer, { window: 3000 });

    await hostOnly("party", "Viewer", host, viewer, on => on ? host.check("#ctrlOpt") : host.uncheck("#ctrlOpt"));

    // Chat: names, avatars, "is typing…" and the unread count, both ways.
    const dom = page => fn => page.evaluate(fn);
    // On a wide screen the host's chat is always open beside the video, so the unread checks need a narrow one.
    await host.setViewportSize({ width: 900, height: 720 });
    await chatChecks("party", dom(host), dom(viewer), { host: "Chris", viewer: "Tester" });
    await host.evaluate(() => { document.getElementById("chatClose").click(); });
    await host.setViewportSize({ width: 1280, height: 720 });
    const beside = await host.evaluate(() => { const c = document.getElementById("chat").getBoundingClientRect(), v = document.getElementById("hostStage").getBoundingClientRect(); return getComputedStyle(document.getElementById("chat")).visibility === "visible" && c.width > 200 && c.left >= v.right; });
    check("party", "Host's chat sits beside the video on a wide screen", beside);

    // The link that just played is listed on the host's empty screen, loads with one click, and can be cleared.
    await host.reload();
    await until("the recent list", () => host.$("#recentList button"));
    check("party", "Host's empty screen lists the last video", await host.textContent("#recentList") === "sample.webm");
    await host.click("#recentList button");
    await hasVideo(host);
    check("party", "Clicking a recent video loads it", await host.evaluate(() => document.getElementById("hostEmpty").classList.contains("hidden")));
    await host.reload();
    await host.click("#recentClear");
    await host.reload();
    check("party", "Clear list empties it for good", await host.evaluate(() => document.getElementById("recent").classList.contains("hidden")));
  } finally {
    await Promise.all(browsers.map(b => b.close().catch(() => {})));
  }
}

// The "Tap to play" cover is only for a browser that refuses to play. A guest whose video loads slowly, or who
// gets a file streamed from the host, must not be left with it over a video that plays.
async function coverChecks(web) {
  const base = `http://127.0.0.1:${web.port}`;
  const browsers = await Promise.all([chromium.launch({ args: LAUNCH_ARGS }), chromium.launch({ args: LAUNCH_ARGS })]);
  try {
    const [host, viewer] = await Promise.all(browsers.map(b => b.newPage()));
    watchErrors(host, "host"); watchErrors(viewer, "viewer");
    await viewer.route("**/sample.webm", async r => { await sleep(3000); await r.continue().catch(() => {}); });
    await host.goto(`${base}/party.html?host`);
    const code = await until("the party code", () => host.textContent("#codeLabel"));
    await host.click('#tabs button[data-tab="url"]');
    await host.fill("#urlInput", `${base}/__sync-test/sample.webm`);
    await host.press("#urlInput", "Enter");
    await hasVideo(host);
    await viewer.goto(`${base}/party.html?r=${code}`);
    await viewer.fill("#nameInput", "Tester");
    await viewer.press("#nameInput", "Enter");
    await host.click("#requests button.primary");
    const cover = () => viewer.evaluate(() => document.getElementById("vOverlay").classList.contains("hidden") ? "" : document.getElementById("vTitle").textContent);
    await sleep(1000);
    await onVideo(host, v => { v.play(); });
    await expectPlayingInSync("party", "Viewer's video link loads slowly", host, viewer, { settle: 9000, window: 2000 });
    check("party", "No cover over the slow video once it plays", await cover() === "", await cover());
    await host.click('#tabs button[data-tab="file"]');
    await host.setInputFiles("#fileInput", join(here, "sample.webm"));
    await until("the file on the host", () => host.evaluate(() => [...document.querySelectorAll("video")].some(v => v.src.startsWith("blob:") && v.readyState >= 3)));
    await onVideo(host, v => { v.play(); });
    const moving = () => viewer.evaluate(() => { const v = [...document.querySelectorAll("video")].find(x => x.srcObject); return v && !v.paused ? v.currentTime : 0; });
    const t = await until("the streamed file on the viewer", moving);
    await sleep(2000);
    check("party", "Streamed file plays with no cover over it", await moving() > t + 1 && await cover() === "", await cover());
  } finally {
    await Promise.all(browsers.map(b => b.close().catch(() => {})));
  }
}

// ---------------------------------------------------------------- suite: party.html with a YouTube video
// YouTube itself is replaced by fake-youtube.js. Everything is pressed by the guest, with the player's own controls.
async function youtubeSuite(web) {
  console.log("\nWatch party page (party.html), YouTube mode, stand-in player. The guest presses everything.");
  const base = `http://127.0.0.1:${web.port}`;
  const browsers = await Promise.all([chromium.launch({ args: LAUNCH_ARGS }), chromium.launch({ args: LAUNCH_ARGS })]);
  try {
    const [host, viewer] = await Promise.all(browsers.map(b => b.newPage()));
    for (const [page, who] of [[host, "host"], [viewer, "viewer"]]) {
      watchErrors(page, who);
      await page.route("https://www.youtube.com/iframe_api", r => r.fulfill({ contentType: TYPES[".js"], body: readFileSync(join(here, "fake-youtube.js"), "utf8") }));
      await page.route("https://i.ytimg.com/**", r => r.abort());
    }
    await host.goto(`${base}/party.html?host`);
    const code = await until("the party code", () => host.textContent("#codeLabel"));
    await host.fill("#ytInput", "https://youtu.be/aqz-KE-bpKQ");
    await host.press("#ytInput", "Enter");
    await viewer.goto(`${base}/party.html?r=${code}`);
    await viewer.fill("#nameInput", "Tester");
    await viewer.press("#nameInput", "Enter");
    await host.click("#requests button.primary");
    await until("both players", async () => (await probe(host)) && (await probe(viewer)));
    await sleep(2000);
    const guest = (what, t) => viewer.evaluate(([w, t]) => __yt[w](t), [what, t]);
    const near = async (step, t) => { const h = await probe(host); check("youtube", step, h.t >= t - 1 && h.t < t + 15, `host at ${h.t.toFixed(2)} s`); };
    const playing = step => expectPlayingInSync("youtube", step, host, viewer, { settle: 3500, window: 2000 });

    await guest("userPlay"); await playing("Viewer starts the video");
    await guest("userSeek", 60); await playing("Viewer skips to 1:00"); await near("The host went to 1:00 too", 60);
    await guest("userDrag", 200); await playing("Viewer drags to 3:20"); await near("The host went to 3:20 too", 200);
    await guest("userPause"); await expectPausedInSync("youtube", "Viewer pauses", host, viewer);
    await guest("userSeek", 100); await expectPausedInSync("youtube", "Viewer skips to 1:40 while paused", host, viewer); await near("The host went to 1:40 too", 100);
    await guest("userPlay"); await playing("Viewer presses play again");
    await host.evaluate(() => __yt.userPause()); await sleep(2500);
    await host.evaluate(() => __yt.userPlay()); await until("the viewer to play", async () => !(await probe(viewer)).paused && (await viewer.evaluate(() => __yt.state)) === 1);
    await sleep(300); await guest("userPause"); await expectPausedInSync("youtube", "Viewer pauses right after the host's play", host, viewer);
    await guest("userPlay"); await playing("Viewer plays on");
    // The other way round: the host's own presses must not come back from the viewer as commands.
    await host.evaluate(() => __yt.userSeek(300)); await playing("Host skips to 5:00"); await near("The host stays at 5:00", 300);
    await host.evaluate(() => __yt.userPause()); await expectPausedInSync("youtube", "Host pauses", host, viewer);
    // Host only: the viewer's play and skip are undone.
    await host.check("#ctrlOpt"); await sleep(1500);
    const before = (await probe(host)).t;
    await guest("userPlay"); await expectPausedInSync("youtube", "Host only: viewer's play is undone", host, viewer);
    await guest("userSeek", 20); await expectPausedInSync("youtube", "Host only: viewer's skip is undone", host, viewer);
    check("youtube", "Host only: the host stays put", Math.abs((await probe(host)).t - before) < 1);
    await host.uncheck("#ctrlOpt");
    // A guest whose YouTube takes long to load: it must settle, not load over and over trying to catch up.
    for (const load of [1000, 2500]) {
      await host.evaluate(() => __yt.userPause());
      await viewer.addInitScript(ms => { self.__ytLoad = ms; }, load);
      await viewer.goto(`${base}/party.html?r=${code}`);
      await viewer.fill("#nameInput", "Tester");
      await viewer.press("#nameInput", "Enter");
      await host.click("#requests button.primary");
      await until("the slow player", () => probe(viewer)); await sleep(2000);
      await host.evaluate(() => __yt.userPlay()); await sleep(8000);
      const seeks = () => viewer.evaluate(() => __yt.seeks || 0), n = await seeks();
      await expectPlayingInSync("youtube", `Viewer whose YouTube loads for ${load / 1000} s`, host, viewer, { settle: 0, window: 5000 });
      const more = await seeks() - n;
      check("youtube", "It isn't moved again once it plays", more === 0, `${more} more seeks`);
      // The guest is still loading the new spot, paused, when the host plays on. That must not count as the guest pausing.
      await host.evaluate(() => __yt.userSeek(400));
      await expectPlayingInSync("youtube", "Host skips while it loads that slowly", host, viewer, { settle: 11000, window: 2000 });
    }
  } finally {
    await Promise.all(browsers.map(b => b.close().catch(() => {})));
  }
}

// ---------------------------------------------------------------- suite: the extension
// Loads a copy of extension/ whose only difference is peerjs.min.js (the fake). The streaming
// site is a stand-in page answered locally for a youtube.com address, so the content script
// runs on it exactly as it would on the real site.
async function extensionSuite(hub, web) {
  console.log(`\nStream Sync extension. Network ${NET.delay}-${NET.delay + NET.jitter} ms each way.`);
  const work = mkdtempSync(join(tmpdir(), "sync-tests-"));
  const ext = join(work, "extension");
  cpSync(join(root, "extension"), ext, { recursive: true });
  writeFileSync(join(ext, "peerjs.min.js"), fakePeerSource(hub.port));
  const SITE = "https://www.youtube.com/watch?v=sync-test";
  const html = `<!doctype html><meta charset="utf-8"><title>Sync test video</title><body style="margin:0;background:#000">
    <div id="movie_player" class="html5-video-player"><video src="/sample.webm" width="640" height="360" controls preload="auto"></video></div>`;
  // The video is answered here too (with Range, so seeking works) because Chromium asks for a
  // permission before a public https page may load anything from 127.0.0.1.
  const sample = readFileSync(join(here, "sample.webm"));
  const serve = route => {
    const req = route.request();
    if (new URL(req.url()).pathname !== "/sample.webm") return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: html });
    const r = /^bytes=(\d+)-(\d*)$/.exec(req.headers().range || "");
    const start = r ? Number(r[1]) : 0, end = r && r[2] ? Math.min(Number(r[2]), sample.length - 1) : sample.length - 1;
    const headers = { "accept-ranges": "bytes", "cache-control": "no-store" };
    if (r) headers["content-range"] = `bytes ${start}-${end}/${sample.length}`;
    return route.fulfill({ status: r ? 206 : 200, contentType: "video/webm", headers, body: sample.subarray(start, end + 1) });
  };

  const open = async name => {
    // The invite page is answered locally too, from this repo's sync.html.
    const ctx = await chromium.launchPersistentContext(join(work, name), {
      channel: "chromium", headless: true,
      args: [...LAUNCH_ARGS, ...MEDIA_ARGS, `--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
    });
    await ctx.route("https://www.youtube.com/**", serve);
    await ctx.route("https://chris-203.github.io/**", serveInvite);
    const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent("serviceworker", { timeout: 20000 });
    const id = new URL(worker.url()).host;
    const page = ctx.pages()[0] || await ctx.newPage(); watchErrors(page, name);
    await page.goto(SITE);
    await hasVideo(page);
    // Stand in for the popup: an extension page that sends the popup's own commands for the video tab.
    const popup = await ctx.newPage();
    await popup.goto(`chrome-extension://${id}/popup.html`);
    const bg = cmd => popup.evaluate(async c => {
      const me = await chrome.tabs.getCurrent();
      const tab = (await chrome.tabs.query({})).find(t => t.id !== me.id);
      return chrome.runtime.sendMessage({ to: "bg", ...c, tabId: tab.id });
    }, cmd);
    // A command sent from a fresh popup page, for after the first one is closed.
    const once = async c => { const p = await ctx.newPage(); await p.goto(`chrome-extension://${id}/popup.html`); const r = await p.evaluate(c => chrome.runtime.sendMessage({ to: "bg", ...c }), c); await p.close(); return r; };
    return { ctx, page, popup, bg, worker, once, id };
  };

  const sides = [];
  try {
    const host = await open("host"); sides.push(host);
    const guest = await open("guest"); sides.push(guest);
    // The host starts with a saved room name, so the code (and the invite link) is the room's.
    const started = await until("the host to start a party", async () => { const r = await host.bg({ cmd: "start", name: "Host", room: "movie night" }); return r && r.ok && r; });
    check("extension", "Saved room name becomes the party code", started.party.code === "MOVIE-NIGHT", started.party.code);
    await until("the guest to join", async () => { const r = await guest.bg({ cmd: "join", code: started.party.code, name: "host" }); return r && r.ok; });
    // The host's name is taken: the guest is asked for another on the page, and only then does the host get the request.
    const joinUi = await shadow(guest.page);
    const asked = await until("the guest to be asked for another name", () => joinUi(() => !document.getElementById("taken").hidden && document.getElementById("tlbl").textContent), 15000).catch(() => "");
    const early = ((await host.bg({ cmd: "status" })).requests || []).length;
    check("extension", "Joining with a taken name asks for another", !!asked && !early, asked || "nothing shown");
    await joinUi(() => { document.getElementById("tname").value = "Guest"; document.getElementById("taken").requestSubmit(); });
    // The host has to let the guest in. The real Allow buttons are in the popup and in the tab's
    // closed shadow root, and the service worker only takes that answer from those two places,
    // so the worker hands the answer to the offscreen document here the way it does for them.
    const asking = await until("the guest's request to reach the host", async () => { const r = (await host.bg({ cmd: "status" })).requests; return r && r.length && r; });
    await host.worker.evaluate(id => chrome.runtime.sendMessage({ to: "off", cmd: "decide", id, allow: true }), asking[0].id);
    for (const s of sides) await until("both sides to connect", async () => (await s.bg({ cmd: "status" })).status === "connected");
    for (const s of sides) { await s.popup.close(); }
    await sleep(2500);   // clock samples and the first forced heartbeat

    await expectPausedInSync("extension", "Guest joins before anything plays", host.page, guest.page, { settle: 500 });
    await scenario("extension", host.page, guest.page, hub, { host: "Host", viewer: "Guest" });
    // A real click, because the extension tells a person's press from a player's own events by it.
    await quickPresses("extension", "Guest", host.page, guest.page, page => page.mouse.click(300, 150));

    // Ad breaks. The stand-in page marks an ad the way YouTube does (ad-showing on the player), and the
    // video keeps playing as the ad would. The other side has to wait, and both pick up together after.
    await adBreak("Guest", guest.page, host.page, guest.page);
    await adBreak("Host", host.page, host.page, guest.page);
    // Disney+ marks its ads with a badge inside a shadow root beside the player, not around the video.
    await adBreak("Guest", guest.page, host.page, guest.page, "disney");

    // Next episode: the host moves to another video and starts it; the guest follows by itself.
    const next = SITE.replace("sync-test", "sync-test-2");
    await host.page.goto(next);
    await hasVideo(host.page);
    await onVideo(host.page, v => v.play());
    let followed = true;
    try { await until("the guest to follow the host", async () => guest.page.url() === next, 20000); } catch { followed = false; }
    check("extension", "Host starts the next episode, guest follows", followed, followed ? "" : `guest stayed on ${guest.page.url()}`);
    if (followed) {
      await hasVideo(guest.page);
      await expectPlayingInSync("extension", "Both play the next episode together", host.page, guest.page, { settle: 5000 });
    }

    // Buffering: a video that's playing but stuck (playback rate 0 stands in for a stalled stream) makes
    // the other side pause until it's moving again, then both carry on together.
    if (followed) {
      await speedCatchUp(host.page, guest.page);
      await shortStop("Guest", guest.page, host.page, guest.page);
      await shortStop("Host", host.page, host.page, guest.page);
      await backToStart(host.page, guest.page);
      await bufferHold("Guest", guest.page, host.page, guest.page);
      await bufferHold("Host", host.page, host.page, guest.page);
      await backToStart(host.page, guest.page);
      await slowGuestPlays(host.page, guest.page);
      await adInOwnPlayer(host.page, guest.page);
      // The test video is 150 s long: start the long checks below from near the beginning.
      await backToStart(host.page, guest.page);
      await shakyGuest(host.page, guest.page);
      await backToStart(host.page, guest.page);
      await stuckGuest(host.page, guest.page);
      // Last, because a player that refuses gets no more speed changes on that page.
      await backToStart(host.page, guest.page);
      await speedRefused(host.page, guest.page);
    }

    await hostOnly("extension", "Guest", host.page, guest.page, on => host.once({ cmd: "setControl", hostOnly: on }));

    // Chat: the same checks through the extension's on-page panel, plus a rename reaching the host's party list.
    await chatChecks("extension", await shadow(host.page), await shadow(guest.page), { host: "Host", viewer: "Guest" },
      async () => (await host.once({ cmd: "status" })).partnerName);

    // Changing to a name someone else has: refused, and the old name stays.
    await sleep(1000);   // the host takes one rename every 2 s
    const nameUi = await shadow(guest.page), nameWas = (await host.once({ cmd: "status" })).partnerName;
    await nameUi(() => { const n = document.getElementById("pname"); n.value = "Host"; n.dispatchEvent(new Event("change", { bubbles: true })); });
    const told = await until("the guest to be told", () => nameUi(() => { const t = document.getElementById("ttxt").textContent; return /already taken/.test(t) && t; }), 8000).catch(() => "");
    const nameNow = (await host.once({ cmd: "status" })).partnerName, kept = (await guest.once({ cmd: "status" })).party.name;
    check("extension", "Changing to a taken name is refused", !!told && nameNow === nameWas && kept === nameWas, `${told || "nothing shown"} Host lists ${nameNow}, guest has ${kept}`);

    await videoChat(host, guest);
    await bubbleControls(host);

    // The guest leaves in the middle of an ad. The host must not stay stuck waiting for them.
    await onVideo(host.page, v => v.play());
    await sleep(2000);
    await guest.page.evaluate(() => document.querySelector(".html5-video-player").classList.add("ad-showing"));
    await sleep(2500);
    const hw = await probe(host.page);
    check("extension", "Guest in an ad: host waits (before the guest leaves)", !!(hw && hw.paused), hw ? `host ${hw.paused ? "paused" : "playing"}` : "no video");
    await guest.once({ cmd: "leave" });
    let freed = true;
    try { await until("the host to stop waiting", async () => { const x = await probe(host.page); return x && !x.paused; }, 5000); } catch { freed = false; }
    check("extension", "Guest leaves mid-ad: host plays on within 5 s", freed);
    await guest.page.evaluate(() => document.querySelector(".html5-video-player").classList.remove("ad-showing"));

    // Invite link: the guest has left, the host moves on to another title and copies the link,
    // and the guest opening it lands on that title and joins by itself.
    const third = SITE.replace("sync-test", "sync-test-3");
    await host.page.goto(third);
    await hasVideo(host.page);
    await onVideo(host.page, v => v.play());
    await sleep(1500);
    const invite = await host.once({ cmd: "invite" });
    const link = invite && invite.ok ? invite.link : "";
    check("extension", "Invite link carries the code and the title", link.startsWith(INVITE_PAGE + "?join=" + started.party.code) && link.includes("&to=" + encodeURIComponent(third)), link || "no link");
    // Someone without Stream Sync gets the install steps instead.
    const plain = await chromium.launch({ args: LAUNCH_ARGS });
    try {
      const p = await plain.newPage();
      await p.route("https://chris-203.github.io/**", serveInvite);
      await p.goto(link);
      await sleep(3200);
      const text = await p.textContent("#inviteText");
      check("extension", "Without Stream Sync the link shows install steps", /Install Stream Sync first/.test(text) && text.includes(started.party.code), text);
    } finally { await plain.close(); }
    await guest.page.goto(link);
    let landed = true;
    try { await until("the guest to land on the host's title", async () => guest.page.url() === third, 20000); } catch { landed = false; }
    check("extension", "Opening the link opens the host's title", landed, landed ? "" : `guest is on ${guest.page.url()}`);
    if (landed) {
      await hasVideo(guest.page);
      const asking2 = await until("the link guest's request to reach the host", async () => { const r = (await host.once({ cmd: "status" })).requests; return r && r.length && r; });
      await host.worker.evaluate(id => chrome.runtime.sendMessage({ to: "off", cmd: "decide", id, allow: true }), asking2[0].id);
      await until("the link guest to connect", async () => (await guest.once({ cmd: "status" })).status === "connected");
      await expectPlayingInSync("extension", "Guest joins from the invite link mid-playback", host.page, guest.page, { settle: 5000 });
    }
  } finally {
    await Promise.all(sides.map(s => s.ctx.close().catch(() => {})));
    rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- chat
// Runs a function against the extension's closed shadow root. Page scripts can't reach it, so this
// goes through the DevTools protocol, which can. `fn` gets an object with the same $ (by id) as content.js.
async function shadow(page) {
  const cdp = await page.context().newCDPSession(page);
  return async fn => {
    const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
    const find = n => { if (!n) return null; for (const r of n.shadowRoots || []) if (r.shadowRootType === "closed") return r; for (const c of n.children || []) { const f = find(c); if (f) return f; } return null; };
    const sr = find(root);
    if (!sr) throw new Error("no Stream Sync panel on the page");
    const { object } = await cdp.send("DOM.resolveNode", { backendNodeId: sr.backendNodeId });
    const src = `function () { const document = { getElementById: id => this.getElementById(id) }; return (${fn.toString()})(); }`;
    const r = await cdp.send("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: src, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
}

// The same chat checks for the page and the extension. Element ids differ, so each step looks both up.
// `run(page)(fn)` runs fn where `document.getElementById` finds that tool's chat elements.
async function chatChecks(suite, host, viewer, names, partnerName) {
  const ui = () => {
    const $ = id => document.getElementById(id);
    const pick = (...ids) => ids.map($).find(Boolean);
    return {
      input: pick("chatInput", "cin"), form: pick("chatForm", "cform"), log: pick("chatLog", "log"), typing: $("typing"),
      badge: pick("chatBadge", "badge"), profBtn: pick("profBtn", "pbtn"), profName: pick("profName", "pname"), avs: $("avs"), close: pick("chatClose", "cclose"),
    };
  };
  const helpers = `const U = (${ui.toString()})();
    const visible = el => !!el && !el.hidden && !el.classList.contains("hidden");
    const last = () => { const r = U.log.lastElementChild; return r ? { who: r.querySelector(".who").textContent, av: r.querySelector(".av").textContent, txt: r.querySelector(".txt").textContent } : null; };`;
  const on = (side, body) => side(new Function(`${helpers} ${body}`));
  const type = (side, text) => on(side, `U.input.value = ${JSON.stringify(text)}; U.input.dispatchEvent(new Event("input", { bubbles: true }));`);
  const submit = side => on(side, `U.form.requestSubmit();`);
  const typingText = side => on(side, `return visible(U.typing) ? U.typing.textContent : "";`);
  const badge = side => on(side, `return visible(U.badge) ? U.badge.textContent : "";`);
  const lastMsg = side => on(side, `return last();`);
  const soft = async (what, fn, ms = 8000) => { try { return await until(what, fn, ms); } catch { return null; } };

  // Both chats closed. The viewer picks the fox picture, starts typing, then sends.
  await on(host, `if (U.close) U.close.click();`); await on(viewer, `if (U.close) U.close.click();`);
  await on(viewer, `U.profBtn.click(); [...U.avs.querySelectorAll("button")].find(b => b.textContent === "🦊").click(); U.profBtn.click();`);
  await type(viewer, "hel");
  const seen = await soft("the host to see the typing note", async () => { const t = await typingText(host); return t && t; });
  check(suite, `Host sees "${names.viewer} is typing…"`, seen === `${names.viewer} is typing…`, seen || "nothing shown");
  await type(viewer, "hello there"); await submit(viewer);
  const got = await soft("the message to reach the host", async () => { const m = await lastMsg(host); return m && m.txt === "hello there" && m; });
  check(suite, "Host sees the sender's name and picture", !!got && got.who.startsWith(names.viewer + " ·") && got.av === "🦊", got ? `${got.who} ${got.av}` : "no message");
  check(suite, "Typing note clears when the message lands", (await typingText(host)) === "");
  const b1 = await badge(host);
  check(suite, "Closed chat shows an unread count", b1 === "1", b1 || "no badge");

  // The host answers with the initials avatar. The viewer's own row reads "You".
  await type(host, "hi!"); await submit(host);
  const back = await soft("the reply to reach the viewer", async () => { const m = await lastMsg(viewer); return m && m.txt === "hi!" && m; });
  const initial = names.host[0].toUpperCase();
  check(suite, "Viewer sees the host's name and initials", !!back && back.who.startsWith(names.host + " ·") && back.av === initial, back ? `${back.who} ${back.av}` : "no message");
  const b2 = await badge(viewer);
  check(suite, "Viewer's closed chat counts the reply", b2 === "1", b2 || "no badge");
  await on(viewer, `document.getElementById("chatBtn") ? document.getElementById("chatBtn").click() : document.getElementById("cbtn").click();`);
  check(suite, "Opening the chat clears the count", (await badge(viewer)) === "");

  // The viewer renames themselves in the chat panel; their next message carries the new name.
  await on(viewer, `U.profBtn.click(); U.profName.value = "Sam"; U.profName.dispatchEvent(new Event("change", { bubbles: true })); U.profBtn.click();`);
  await sleep(1500);
  await type(viewer, "new name"); await submit(viewer);
  const renamed = await soft("the renamed message to reach the host", async () => { const m = await lastMsg(host); return m && m.txt === "new name" && m; });
  check(suite, "A new name shows on the next message", !!renamed && renamed.who.startsWith("Sam ·"), renamed ? renamed.who : "no message");
  if (partnerName) {
    const list = await soft("the host's party list to show the new name", async () => { const n = await partnerName(); return n === "Sam" && n; });
    check(suite, "The host's party list shows the new name", list === "Sam", list || "unchanged");
  }
}

// The invite page, from this repo. Anything else on that site is a 404.
const INVITE_PAGE = "https://chris-203.github.io/screenshare/sync.html";
const serveInvite = route => new URL(route.request().url()).pathname === "/screenshare/sync.html"
  ? route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: readFileSync(join(root, "sync.html"), "utf8") })
  : route.fulfill({ status: 404, body: "not found" });

// Someone's video stalls while playing. The other side pauses and waits, the stalled side's position
// stays put, and once it's moving again both play on in sync.
// A 3 s stop in the middle of playing: the other side plays on untouched, and whoever stopped speeds up, with no jump.
async function shortStop(who, slow, hostPage, guestPage) {
  const other = slow === hostPage ? guestPage : hostPage;
  const watch = p => onVideo(p, v => { v.__jumps = 0; v.__jump = () => v.__jumps++; v.addEventListener("seeking", v.__jump); v.addEventListener("pause", v.__jump); });
  const jumps = p => onVideo(p, v => { v.removeEventListener("seeking", v.__jump); v.removeEventListener("pause", v.__jump); return v.__jumps; });
  await Promise.all([watch(slow), watch(other)]);
  await onVideo(slow, v => { v.playbackRate = 0; setTimeout(() => { v.playbackRate = 1; }, 3000); });
  await sleep(24000);
  const [a, b] = [await jumps(slow), await jumps(other)];
  check("extension", `${who}'s 3 s stop: nobody pauses or jumps`, !a && !b, `${a} on the stopped side, ${b} on the other`);
  await expectPlayingInSync("extension", `${who} has caught up by speed`, hostPage, guestPage, { settle: 0, window: 3000 });
}
async function backToStart(hostPage, guestPage) {
  await onVideo(hostPage, v => { v.currentTime = 5; });
  await expectPlayingInSync("extension", "Host skips back to the start", hostPage, guestPage, { settle: 4000, window: 2000 });
}
async function bufferHold(who, slow, hostPage, guestPage, first = 7000) {
  const other = slow === hostPage ? guestPage : hostPage;
  await onVideo(slow, v => { v.playbackRate = 0; });
  await sleep(first);
  const [a, w] = await Promise.all([probe(slow), probe(other)]);
  check("extension", `${who} buffering: the other side waits`, !!(a && w && !a.paused && w.paused), w ? `waiting at ${w.t.toFixed(2)} s, stuck at ${a.t.toFixed(2)} s` : "no video");
  await sleep(2000);
  const w2 = await probe(other);
  check("extension", `${who} buffering: still waiting ${(first + 2000) / 1000} s in`, !!(w2 && w2.paused), w2 ? `other side ${w2.paused ? "paused" : "playing"} at ${w2.t.toFixed(2)} s` : "no video");
  await onVideo(slow, v => { v.playbackRate = 1; });
  await expectPlayingInSync("extension", `${who}'s video loads, both play on`, hostPage, guestPage, { settle: 28000 });
}

// The guest presses play and their video takes 3 s to start (a slow connection, or an ad loading), and any
// move in the 20 s after that starts the loading over (an ad does that when it's skipped around in). The
// host waits for the guest, then both must settle into playing together. Snapping the guest to the host's
// spot after the wait started the loading over, which paused the host again, over and over, so the guest's
// play button seemed to do nothing.
async function slowGuestPlays(hostPage, guestPage) {
  await onVideo(guestPage, v => v.pause());
  await expectPausedInSync("extension", "Guest pauses before a slow start", hostPage, guestPage);
  await onVideo(guestPage, v => {
    let started = 0;
    const stall = () => { v.playbackRate = 0; clearTimeout(v.__slow); v.__slow = setTimeout(() => { v.playbackRate = 1; }, 3000); };
    v.__stall = e => { if (e.type === "play") { started = Date.now(); stall(); } else if (Date.now() - started < 20000) stall(); };
    v.addEventListener("play", v.__stall);
    v.addEventListener("seeking", v.__stall);
  });
  await onVideo(guestPage, v => v.play());
  await expectPlayingInSync("extension", "Slow guest presses play, both play on", hostPage, guestPage, { settle: 12000, window: 8000 });
  await onVideo(guestPage, v => { v.removeEventListener("play", v.__stall); v.removeEventListener("seeking", v.__stall); clearTimeout(v.__slow); v.playbackRate = 1; });
}

// An ad that plays in a second video while the show's video sits "playing" but frozen (some players do this).
// The host waits, and the guest's ad and show are left alone: nothing pauses or moves them.
async function adInOwnPlayer(hostPage, guestPage) {
  await onVideo(guestPage, v => {
    v.playbackRate = 0;
    const ad = document.createElement("video");
    ad.id = "fake-ad"; ad.src = "/sample.webm"; ad.muted = true; ad.width = 320; ad.height = 180;
    v.parentElement.appendChild(ad); ad.play();
  });
  await sleep(4000);
  const adState = () => guestPage.evaluate(() => { const a = document.getElementById("fake-ad"); return { t: a.currentTime, paused: a.paused }; });
  const [h, g, a1] = await Promise.all([probe(hostPage), probe(guestPage), adState()]);
  await sleep(3000);
  const [g2, a2] = await Promise.all([probe(guestPage), adState()]);
  check("extension", "Guest's ad in its own player: host waits", !!(h && h.paused), h ? `host ${h.paused ? "paused" : "playing"} at ${h.t.toFixed(2)} s` : "no video");
  check("extension", "The guest's ad keeps playing", !a2.paused && a2.t - a1.t > 2, `ad at ${a1.t.toFixed(2)} s, then ${a2.t.toFixed(2)} s`);
  check("extension", "The guest's show isn't paused or moved", !!(g && g2 && !g2.paused && Math.abs(g2.t - g.t) < 0.05), g2 ? `${g2.paused ? "paused" : "playing"} at ${g2.t.toFixed(2)} s` : "no video");
  await onVideo(guestPage, v => { document.getElementById("fake-ad").remove(); v.playbackRate = 1; });
  await expectPlayingInSync("extension", "Guest's ad ends, both play on", hostPage, guestPage, { settle: 5000 });
}

// A shaky connection: the guest's video stops for 1.4 s, five times, 5 s apart. Holding everyone each time
// makes the whole party choppy, so at most the first stop may hold the host; then a long stop (5 s) still does,
// and both end up playing together.
async function shakyGuest(hostPage, guestPage) {
  let holds = 0;
  for (let i = 0; i < 5; i++) {
    await onVideo(guestPage, v => { v.playbackRate = 0; setTimeout(() => { v.playbackRate = 1; }, 1400); });
    let paused = false;
    for (let k = 0; k < 14; k++) { await sleep(250); const h = await probe(hostPage); if (h && h.paused) paused = true; }
    if (paused) holds++;
    await sleep(1500);
  }
  check("extension", "Shaky guest: short stops don't hold the host", holds === 0, `host held ${holds} of 5 times`);
  await bufferHold("Shaky guest", guestPage, hostPage, guestPage);
}

// The guest's video is stuck loading for good. The host waits, but not forever: after 45 s it carries on,
// and once the guest's video moves again both play together.
async function stuckGuest(hostPage, guestPage) {
  await onVideo(guestPage, v => { v.playbackRate = 0; });
  await sleep(8000);
  const h = await probe(hostPage);
  check("extension", "Guest stuck loading: host waits at first", !!(h && h.paused), h ? `host ${h.paused ? "paused" : "playing"}` : "no video");
  let carried = true;
  try { await until("the host to carry on", async () => { const x = await probe(hostPage); return x && !x.paused; }, 50000); } catch { carried = false; }
  check("extension", "Guest stuck loading: host carries on after 45 s", carried);
  await onVideo(guestPage, v => { v.playbackRate = 1; });
  await expectPlayingInSync("extension", "Stuck guest's video moves, both play on", hostPage, guestPage, { settle: 8000 });
}

// The guest falls about 1 s behind (played at 0.8x for 5 s). That gap is closed by playing a little faster,
// not by a jump: no seek on the guest, and the two end up within 0.25 s.
async function speedCatchUp(hostPage, guestPage) {
  await onVideo(guestPage, v => { v.playbackRate = 0.8; });
  await sleep(5000);
  await onVideo(guestPage, v => { v.__seeks = 0; v.__seekFn = () => v.__seeks++; v.addEventListener("seeking", v.__seekFn); v.playbackRate = 1; });
  const gap = async () => { const [h, g] = await Promise.all([probe(hostPage), probe(guestPage)]); return h && g ? h.t - g.t : NaN; };
  const before = await gap();
  await sleep(15000);
  const after = await gap();
  const seeks = await guestPage.evaluate(() => { const v = document.querySelector("video"); v.removeEventListener("seeking", v.__seekFn); return v.__seeks; });
  check("extension", "Guest 1 s behind catches up by speed, no jump", seeks === 0 && Math.abs(after) < 0.25, `gap ${before.toFixed(2)} s, then ${after.toFixed(2)} s, ${seeks} seeks`);
  await expectPlayingInSync("extension", "Both play on after catching up", hostPage, guestPage, { settle: 1000 });
}

// A player that puts its own speed straight back (as strict players may). The guest falls 1.6 s behind;
// speed changes stop for that page and it's brought back with a jump instead.
async function speedRefused(hostPage, guestPage) {
  await onVideo(guestPage, v => { v.playbackRate = 0.6; });
  await sleep(4000);
  await onVideo(guestPage, v => { v.playbackRate = 1; v.__fight = () => { if (v.playbackRate !== 1) v.playbackRate = 1; }; v.addEventListener("ratechange", v.__fight); });
  await expectPlayingInSync("extension", "Player refuses speed changes: guest jumps back in sync", hostPage, guestPage, { settle: 12000 });
  await onVideo(guestPage, v => v.removeEventListener("ratechange", v.__fight));
}

// Host only: with both playing, the guest's pause and skip are undone and the host doesn't move.
// Then everyone gets control back and the guest's pause counts again.
async function hostOnly(suite, who, host, viewer, setHostOnly) {
  await setHostOnly(true);
  await sleep(1500);
  await onVideo(viewer, v => v.pause());
  await expectPlayingInSync(suite, `Host only: ${who.toLowerCase()}'s pause is undone`, host, viewer, { settle: 3000 });
  const h0 = (await probe(host)).t, target = h0 > 60 ? h0 - 30 : h0 + 30;
  await onVideo(viewer, (v, t) => { v.currentTime = t; }, target);
  await expectPlayingInSync(suite, `Host only: ${who.toLowerCase()}'s skip is undone`, host, viewer, { settle: 3500 });
  const h1 = (await probe(host)).t;
  check(suite, `Host only: the host stays put`, Math.abs(h1 - target) > 15, `host at ${h1.toFixed(2)} s, ${who.toLowerCase()} tried ${target.toFixed(2)} s`);
  await setHostOnly(false);
  await sleep(1500);
  await onVideo(viewer, v => v.pause());
  await expectPausedInSync(suite, `Everyone again: ${who.toLowerCase()}'s pause counts`, host, viewer);
}

// One person's ad break, from start to end. `hostPage` and `guestPage` are only for the drift check.
async function adBreak(who, inAd, hostPage, guestPage, style = "youtube") {
  const other = inAd === hostPage ? guestPage : hostPage;
  const setAd = style === "disney"
    ? on => inAd.evaluate(on => {
      if (!on) return document.getElementById("fake-player-ui").remove();
      const ui = document.createElement("div");
      ui.id = "fake-player-ui";
      document.body.appendChild(ui);
      const badge = document.createElement("div");
      badge.setAttribute("data-qa", "ad-badge-overlay.badge"); badge.textContent = "Ad";
      ui.attachShadow({ mode: "open" }).appendChild(document.createElement("ad-badge-overlay")).attachShadow({ mode: "open" }).appendChild(badge);
    }, on)
    : on => inAd.evaluate(on => document.querySelector(".html5-video-player").classList.toggle("ad-showing", on), on);
  if (style !== "youtube") who = `${who} (${style})`;
  await setAd(true);
  await sleep(2500);
  const [a, w] = await Promise.all([probe(inAd), probe(other)]);
  check("extension", `${who} in an ad: the other side waits`, !!(a && w && !a.paused && w.paused), w ? `waiting at ${w.t.toFixed(2)} s` : "no video");
  // The ad has its own timeline. Nothing it does may reach the side that's waiting.
  await onVideo(inAd, v => { v.currentTime = 5; });
  await sleep(2000);
  const w2 = await probe(other);
  check("extension", `${who}'s ad seeks stay on ${who === "Host" ? "the host" : "the guest"}`, !!(w && w2 && w2.paused && Math.abs(w2.t - w.t) < 0.3), w2 ? `other side at ${w2.t.toFixed(2)} s` : "no video");
  await setAd(false);
  await expectPlayingInSync("extension", `${who}'s ad ends, both play on`, hostPage, guestPage, { settle: 5000 });
}

// ---------------------------------------------------------------- video chat (extension)
// vc.html is opened as its own tab on each side (on a real site it sits in a frame in the party's
// tab, which a test can't reach through the closed shadow root). Chromium's fake camera and mic
// stand in for real ones. The signaling goes through the party connection above (the fake PeerJS);
// the media is a real RTCPeerConnection between the two browsers.
async function videoChat(host, guest) {
  console.log("\nVideo chat");
  // Wait for vc.js to draw your own tile, not for the browser's "load" event: now and then that event never
  // reaches the test even though the page is up and working, and the run died there after 30 s.
  const vc = async s => { const p = await s.ctx.newPage(); watchErrors(p, "video chat"); await p.goto(`chrome-extension://${s.id}/vc.html`, { waitUntil: "commit" }); await p.waitForSelector(".tile.me"); return p; };
  // What one side sees of the other: [has a live picture, mic shown as on].
  const remote = p => p.evaluate(() => {
    const t = document.querySelector(".tile:not(.me)"); if (!t) return null;
    const v = t.querySelector("video");
    return { picture: !t.classList.contains("nocam") && v.videoWidth > 0 && v.readyState >= 2, mic: !t.classList.contains("nomic"), connecting: !!t.querySelector(".wait") };
  });
  const check = async (step, fn, timeout = 25000) => {
    const t0 = Date.now();
    try { await until(step, fn, timeout); record("extension", step, "video", NaN, "-", true, `${Date.now() - t0} ms`); }
    catch (e) { record("extension", step, "video", NaN, "-", false, String(e.message || e).slice(0, 120)); throw new VideoStop(); }
  };
  class VideoStop extends Error {}   // the steps after a failed one would only time out
  const [a, b] = [await vc(host), await vc(guest)];
  try {
    await check("Both open video chat, nothing captured", async () => {
      const [ra, rb] = [await remote(a), await remote(b)];
      return ra && rb && !ra.picture && !rb.picture && !ra.mic && !rb.mic;
    });
    await a.click("#cam"); await a.click("#mic");
    await check("Host turns camera and mic on, guest sees it", async () => { const r = await remote(b); return r && r.picture && r.mic && !r.connecting; });
    // The guest must actually receive the host's mic: audio packets arrive and the tile's element is playing it.
    const hears = p => p.evaluate(async () => {
      const x = [...peers.values()][0]; if (!x || !x.pc) return null;
      let bytes = 0; (await x.pc.getStats()).forEach(r => { if (r.type === "inbound-rtp" && r.kind === "audio") bytes = r.bytesReceived; });
      // Whatever element plays the sound must really be running (readyState 2+), not just "not paused".
      const el = [...x.tile.tile.querySelectorAll("audio, video")].find(m => !m.muted && m.srcObject && m.srcObject.getAudioTracks().length);
      const at = el && el.srcObject.getAudioTracks()[0];
      return { bytes, playing: !!el && !el.paused && el.readyState >= 2 && el.volume > 0, track: !!at && at.readyState === "live" && !at.muted };
    });
    await check("Guest hears the host's mic", async () => { const h = await hears(b); return h && h.bytes > 2000 && h.playing && h.track; });
    await b.click("#mic");
    // The guest's camera is still off: their voice must play without a picture.
    await check("Host hears the guest's mic, guest's camera off", async () => { const h = await hears(a); return h && h.bytes > 2000 && h.playing && h.track; });
    await b.click("#mic");
    await b.click("#cam");
    await check("Guest turns camera on, host sees it", async () => { const r = await remote(a); return r && r.picture && !r.mic; });
    await a.click("#cam");
    await check("Host turns camera off, guest sees that", async () => { const r = await remote(b); return r && !r.picture && r.mic; });
    await a.click("#cam");
    await check("Host turns camera back on", async () => { const r = await remote(b); return r && r.picture; });
    await b.close();
    await check("Guest closes video chat, host drops the tile", async () => !(await a.$(".tile:not(.me)")));
  } catch (e) { if (!(e instanceof VideoStop)) throw e; }
  await a.close().catch(() => {}); await b.close().catch(() => {});
}

// ---------------------------------------------------------------- video chat bubbles: reaching your buttons
// As separate bubbles, the frame only takes the pointer while it is over a bubble or your buttons, and
// the buttons show on hover. This drives the real mouse on the party's tab, so content.js's handoff of
// the pointer is part of the test: point at your bubble, travel down to the buttons and press them.
async function bubbleControls(s) {
  console.log("\nVideo chat bubbles");
  const page = s.page, sh = await shadow(page);
  const step = (name, ok, note = "") => record("extension", name, "video", NaN, "-", ok, note);
  const rect = id => sh(eval(`() => { const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }`));
  const vcClass = () => sh(() => document.getElementById("vc").className);
  const frameOf = () => page.frames().find(f => f.url().endsWith("/vc.html"));
  await page.bringToFront();
  await page.mouse.move(1000, 600);
  let at = await rect("vbtn");
  await page.mouse.move(at.x, at.y, { steps: 4 }); await page.mouse.click(at.x, at.y);
  let f = null;
  try { await until("video chat frame", async () => (f = frameOf()) && await f.evaluate(() => typeof mine === "object").catch(() => false), 10000); }
  catch { step("Bubbles: video chat opens on the page", false, "no frame"); return; }
  if (!(await vcClass()).includes("bubbles")) {
    at = await rect("vc");
    await page.mouse.move(at.x, at.y, { steps: 4 });
    at = await rect("vclay"); await page.mouse.move(at.x, at.y, { steps: 3 }); await page.mouse.click(at.x, at.y);
  }
  const ok = await until("bubbles", async () => (await vcClass()).includes("bubbles") && await f.evaluate(() => document.body.classList.contains("bubbles")), 5000).then(() => true, () => false);
  step("Bubbles: switch to separate bubbles", ok);
  if (!ok) return;
  // The buttons show by themselves for 4 s after opening; wait that out, with the pointer off the bubbles.
  await page.mouse.move(900, 500, { steps: 4 });
  await sleep(4500);
  const geo = () => f.evaluate(() => {
    const sp = spots.get(mine.tile), c = id => { const r = $(id).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; };
    return { me: { x: sp.x + sp.s / 2, y: sp.y + sp.s / 2 }, mic: c("mic"), cam: c("cam"), min: c("bmin"),
      shown: getComputedStyle($("tools")).opacity === "1", micOn: $("mic").getAttribute("aria-pressed") === "true" };
  });
  let g = await geo();
  step("Bubbles: buttons hidden until you point at your bubble", !g.shown);
  // Counts presses that reach the camera button. (The fake camera can't always start in a frame on
  // this stand-in site, so the press itself is what's checked, not the picture.)
  await f.evaluate(() => { window.camPresses = 0; $("cam").addEventListener("click", () => camPresses++); });
  // From the video, onto your bubble, then down to the mic button, the way a hand would go.
  await page.mouse.move(600, 300);
  await page.mouse.move(g.me.x, g.me.y, { steps: 8 });
  await sleep(300);
  g = await geo();
  step("Bubbles: pointing at your bubble shows your buttons", g.shown);
  const micWas = g.micOn;
  await page.mouse.move(g.mic.x, g.mic.y, { steps: 12 });
  await sleep(300);
  g = await geo();
  step("Bubbles: the buttons stay while moving onto them", g.shown);
  await page.mouse.click(g.mic.x, g.mic.y);
  step("Bubbles: the mic button can be pressed", await until("mic", async () => (await geo()).micOn !== micWas, 4000).then(() => true, () => false));
  await page.mouse.move(g.cam.x, g.cam.y, { steps: 4 }); await page.mouse.click(g.cam.x, g.cam.y);
  step("Bubbles: the camera button can be pressed", (await f.evaluate(() => camPresses)) === 1);
  // Put the mic back, then leave: the buttons wait a moment before hiding, and then the page gets the pointer back.
  await sleep(1000);
  g = await geo();
  if (g.micOn !== micWas) { await page.mouse.move(g.mic.x, g.mic.y, { steps: 4 }); await page.mouse.click(g.mic.x, g.mic.y); await sleep(300); }
  await f.evaluate(() => turn("video", false));
  await page.mouse.move(g.mic.x, g.mic.y + 120, { steps: 6 });
  await sleep(300);
  step("Bubbles: the buttons wait a moment after the pointer leaves", (await geo()).shown);
  await page.mouse.move(900, 500, { steps: 4 });
  await sleep(2000);
  g = await geo();
  step("Bubbles: then they hide and the page gets the pointer back", !g.shown && !(await vcClass()).includes("hot"));
  // Touch: no hover, so a tap on your bubble shows the buttons for a few seconds.
  await f.evaluate(() => {
    const t = mine.tile, r = t.getBoundingClientRect(), o = { pointerType: "touch", pointerId: 7, isPrimary: true, bubbles: true, button: 0, buttons: 1, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    t.dispatchEvent(new PointerEvent("pointerdown", o)); t.dispatchEvent(new PointerEvent("pointerup", Object.assign({}, o, { buttons: 0 })));
  });
  await sleep(300);
  step("Bubbles: a tap on your bubble shows your buttons (touch)", (await geo()).shown);
  // Minimize, from the buttons under your bubble.
  g = await geo();
  await page.mouse.move(g.me.x, g.me.y, { steps: 4 });
  await page.mouse.move(g.min.x, g.min.y, { steps: 10 }); await page.mouse.click(g.min.x, g.min.y);
  step("Bubbles: the minimize button can be pressed", await until("min", async () => (await vcClass()).includes("min"), 4000).then(() => true, () => false));
  await f.evaluate(() => toParent({ wsvc: "cmd", c: "layout" })).catch(() => {});
  await f.evaluate(() => toParent({ wsvc: "cmd", c: "close" })).catch(() => {});
  await sleep(500);
}

// ---------------------------------------------------------------- suite: index.html (screen share sound)
// The host's getDisplayMedia is replaced by a moving canvas plus, when sound is asked for, a
// 440 Hz tone, the way Chrome hands back a tab with "Also share tab audio" on. window.__pickNoSound
// makes it behave like a picked window, which Chrome shares without sound. The media is a real
// RTCPeerConnection between the two browsers. The viewer's browser keeps Chromium's normal
// autoplay rule (sound needs a click on the page first), which the other suites turn off.
async function screenSuite(web) {
  console.log("\nScreen share page (index.html): the host's sound reaches the viewer");
  const base = `http://127.0.0.1:${web.port}`;
  const VIEWER_ARGS = LAUNCH_ARGS.filter(a => !a.startsWith("--autoplay-policy")).concat("--disable-features=WebRtcHideLocalIpsWithMdns");
  const browsers = await Promise.all([chromium.launch({ args: [...LAUNCH_ARGS, ...MEDIA_ARGS] }), chromium.launch({ args: VIEWER_ARGS }), chromium.launch({ args: VIEWER_ARGS })]);
  const ok = (step, pass, note = "") => check("screen", step, !!pass, note);
  try {
    const hostCtx = await browsers[0].newContext();
    await hostCtx.addInitScript(() => {
      const picked = [];
      navigator.mediaDevices.getDisplayMedia = async (c = {}) => {
        // window.__failWhileLive: refuse a new capture while an earlier one still has live sound,
        // the way Chrome on Windows can when switching from a tab with sound to a screen.
        if (window.__failWhileLive && picked.some(s => s.getAudioTracks().some(t => t.readyState === "live")))
          throw new DOMException("Could not start audio source", "NotReadableError");
        // One-shot failures: a capture error we can't foresee, or the person pressing Cancel.
        if (window.__failNext) { window.__failNext = false; throw new DOMException("Could not start video source", "NotReadableError"); }
        if (window.__cancelNext) { window.__cancelNext = false; throw new DOMException("Permission denied", "NotAllowedError"); }
        const canvas = Object.assign(document.createElement("canvas"), { width: 640, height: 360 });
        const g = canvas.getContext("2d"); let n = 0;
        setInterval(() => { g.fillStyle = `hsl(${n++ % 360} 60% 50%)`; g.fillRect(0, 0, 640, 360); }, 33);
        const out = canvas.captureStream(30);
        if (c.audio && !window.__pickNoSound) {
          const ac = new AudioContext(), osc = ac.createOscillator(), dest = ac.createMediaStreamDestination();
          osc.frequency.value = 440; osc.connect(dest); osc.start();
          out.addTrack(dest.stream.getAudioTracks()[0]);
        }
        window.__lastPick = c; picked.push(out);
        return out;
      };
    });
    const host = await hostCtx.newPage(); watchErrors(host, "host");
    let alerts = 0; host.on("dialog", d => { alerts++; d.dismiss().catch(() => {}); });
    // Keep every RTCPeerConnection the page makes, to read what actually arrives.
    // strict: play() with sound is refused unless it runs inside a tap, the way Safari on a Mac,
    // iPhone or iPad behaves (Chromium lets sound play any time after the first click).
    const viewerPage = async (browser, who, strict) => {
      const ctx = await browser.newContext();
      if (strict) await ctx.addInitScript(() => {
        const real = HTMLMediaElement.prototype.play; let inTap = false;
        for (const t of ["pointerdown", "pointerup", "click"]) addEventListener(t, () => { inTap = true; setTimeout(() => inTap = false); }, true);
        HTMLMediaElement.prototype.play = function () {
          if (!this.muted && !inTap) return Promise.reject(new DOMException("needs a tap", "NotAllowedError"));
          return real.call(this);
        };
      });
      await ctx.addInitScript(() => {
        const Real = window.RTCPeerConnection; window.__pcs = [];
        window.RTCPeerConnection = function (...a) { const pc = new Real(...a); window.__pcs.push(pc); return pc; };
        window.RTCPeerConnection.prototype = Real.prototype;
      });
      const p = await ctx.newPage(); watchErrors(p, who); return p;
    };
    const viewer = await viewerPage(browsers[1], "viewer");
    const join = async (page, name) => {
      await page.goto(`${base}/index.html?w=${code}`);
      ok(`${name} sees that the screen is live before asking`, await until("the live note", () => page.$eval("#peek", p => p.classList.contains("hidden") ? "" : p.textContent)) === "Live now");
      await page.fill("#nameInput", name);
      await page.click("#nameForm button");   // the one click the viewer makes before the picture arrives
      await until("the host's Allow button", () => host.$("#requests .req button.primary"));
      await host.click("#requests .req button.primary");
    };

    await host.goto(`${base}/index.html?host`);
    const code = await until("the share code", async () => { const t = await host.textContent("#bigCode"); return /^[A-Z0-9]{6}$/.test(t) && t; });
    await until("the host to be ready", () => host.$eval("#startBtn", b => !b.disabled));
    ok("Host page shares computer sound by default", await host.$eval("#withAudio", b => b.checked));
    await host.$eval("#withAudio", b => { b.checked = true; });
    await host.click("#startBtn");
    await until("the host to go live", () => host.$eval("#liveRow", r => !r.classList.contains("hidden")));
    ok("Host asks Chrome for sound without voice processing", await host.evaluate(() => { const a = window.__lastPick.audio; return a && a.echoCancellation === false && a.noiseSuppression === false && a.autoGainControl === false; }));

    await join(viewer, "Tester");

    // What the viewer gets: picture, and sound that is playing, unmuted, with signal in it.
    const heard = (page = viewer) => page.evaluate(async () => {
      const v = document.getElementById("remote");
      const s = v.srcObject, a = s && s.getAudioTracks()[0];
      let energy = 0;
      // The newest open call is the one playing now (a switch replaces the call).
      const pc = window.__pcs.filter(x => x.connectionState !== "closed").pop();
      if (pc) (await pc.getStats()).forEach(r => { if (r.type === "inbound-rtp" && r.kind === "audio") energy = r.totalAudioEnergy || 0; });
      return { picture: v.videoWidth > 0 && !v.paused, track: !!a && a.readyState === "live", muted: v.muted, paused: v.paused, energy, vol: v.volume };
    });
    const hears = async (step, page = viewer, timeout = 15000) => {
      let last = null, t0 = Date.now();
      try {
        // Sound energy must keep rising between two samples a moment apart.
        await until(step, async () => {
          const before = (await heard(page)).energy; await sleep(300); last = await heard(page);
          return last.picture && last.track && !last.muted && !last.paused && last.vol > 0 && last.energy > before;
        }, timeout);
        ok(step, true, `${Date.now() - t0} ms`);
      } catch { ok(step, false, JSON.stringify(last)); }
    };
    await hears("Viewer hears the host's sound without pressing anything else");
    // The call's sdpTransform puts H.264 first (hardware on Windows and iPhones), so the picture must arrive in it.
    ok("Picture arrives as H.264", await viewer.evaluate(async () => {
      for (const pc of window.__pcs) {
        if (pc.connectionState === "closed") continue;
        const st = await pc.getStats(), codecs = {}; let id = null;
        st.forEach(r => { if (r.type === "codec") codecs[r.id] = r.mimeType; if (r.type === "inbound-rtp" && r.kind === "video" && r.framesDecoded > 0) id = r.codecId; });
        if (id) return codecs[id] === "video/H264";
      }
      return false;
    }));

    await host.click("#switchBtn");
    await sleep(1000);
    await hears("Host switches what's shared, viewer still hears it");

    // A browser that refuses sound until a tap: picture plays muted, the viewer gets "Tap for sound".
    const strict = await viewerPage(browsers[2], "Safari-like viewer", true);
    await join(strict, "Strict");
    ok("Strict browser: picture plays muted, Tap for sound shows", await until("the Tap for sound button", async () => {
      const [r, btn] = [await heard(strict), await strict.$eval("#unmuteBtn", b => !b.classList.contains("hidden"))];
      return r.picture && r.muted && btn;
    }).catch(() => false));
    await strict.click("#unmuteBtn");
    await hears("Strict browser: one tap and the viewer hears it", strict);
    ok("Strict browser: Tap for sound goes away", await strict.$eval("#unmuteBtn", b => b.classList.contains("hidden")));
    // The toolbar fades after a few seconds; moving the mouse brings it back, as it does for a person.
    await strict.mouse.move(300, 200); await strict.mouse.move(320, 220);
    await strict.click("#soundBtn");
    ok("Sound button mutes, page keeps saying sound is off", await until("the sound off state", () => strict.evaluate(() => {
      const $ = id => document.getElementById(id);
      return $("remote").muted && $("soundBtn").textContent.includes("Sound off") && !$("unmuteBtn").classList.contains("hidden") && $("unmuteBtn").textContent.includes("Sound off");
    }), 3000).catch(() => false));
    await strict.click("#unmuteBtn");
    await hears("Tapping that turns sound back on", strict);

    // Chrome won't open a capture with sound while an earlier one still holds sound: switching
    // must let go of the old sound first, so it works in one go.
    await host.evaluate(() => { window.__failWhileLive = true; });
    await host.click("#switchBtn");
    ok("Switch to a new source with sound works first time", await host.$eval("#pickErr", n => n.classList.contains("hidden")) && !alerts);
    await hears("After that switch, viewer hears it");

    // Cancelling the picker mid-switch: the picture keeps going, the host is told sound is paused.
    await host.evaluate(() => { window.__cancelNext = true; });
    await host.click("#switchBtn");
    ok("Cancelled switch: picture stays live, host told sound is paused", await until("the paused note", () => host.$eval("#pickErr", n => !n.classList.contains("hidden") && n.textContent.includes("paused")), 5000).catch(() => false)
      && await host.$eval("#liveRow", r => !r.classList.contains("hidden")) && (await heard()).picture);
    await host.click("#switchBtn");
    await hears("Switching again brings the sound back");
    ok("The paused note goes away", await host.$eval("#pickErr", n => n.classList.contains("hidden")));

    // Any other switch failure: the old share stops, the viewer stays connected, the host is told
    // to pick again, and that pick works.
    await host.evaluate(() => { window.__failNext = true; });
    await host.click("#switchBtn");
    ok("Failed switch: host is told what to do", await until("the switch note", () => host.$eval("#pickErr", n => !n.classList.contains("hidden") && n.textContent.includes("pick the new one")), 5000).catch(() => false));
    ok("Failed switch: no alert box, start button back", !alerts && await host.$eval("#startBtn", b => !b.classList.contains("hidden")));
    ok("Failed switch: viewer stays connected, waiting", await until("the viewer's waiting note", () => viewer.$eval("#ovSub", n => n.textContent.includes("pick a screen")), 5000).catch(() => false));
    await host.click("#startBtn");
    await hears("Picking again after a failed switch, viewer hears it");
    ok("The switch note goes away", await host.$eval("#pickErr", n => n.classList.contains("hidden")));
    await host.evaluate(() => { window.__failWhileLive = false; });

    // A share that came back without sound (a picked window): the host is told.
    await host.click("#stopBtn");
    await host.evaluate(() => { window.__pickNoSound = true; });
    await host.click("#startBtn");
    await until("the host to go live again", () => host.$eval("#liveRow", r => !r.classList.contains("hidden")));
    ok("Host is warned when the share has no sound", await until("the no-sound warning", () => host.$eval("#noSound", n => !n.classList.contains("hidden")), 5000).catch(() => false));
    await host.click("#stopBtn");
    await host.evaluate(() => { window.__pickNoSound = false; });
    await host.click("#startBtn");
    await hears("Host shares again with sound, viewer hears it");
    ok("Warning goes away once there is sound", await host.$eval("#noSound", n => n.classList.contains("hidden")));
  } finally {
    await Promise.all(browsers.map(b => b.close()));
  }
}


// ---------------------------------------------------------------- "Report an ad" (extension)
// The real popup page and its real download, on a stand-in Netflix page that has a name, an email, an account
// number and a title planted wherever a site might put them. The file must describe the ad and hold none of those.
async function reportSuite() {
  console.log("\nStream Sync's Report an ad file.");
  const ok = (step, pass, note = "") => check("report", step, !!pass, note);
  const work = mkdtempSync(join(tmpdir(), "sync-tests-")), ext = join(root, "extension");
  const sample = readFileSync(join(here, "sample.webm"));
  const html = `<!doctype html><meta charset="utf-8"><title>Zebulon Heist - Netflix</title><body style="margin:0;background:#000">
    <div class="watch-video" data-uia="player" style="position:relative;width:640px;height:360px"><video src="/sample.webm" width="640" height="360" muted autoplay></video>
      <div style="position:absolute;left:0;top:0">
        <div class="x1abc-AdPill" data-uia="modular-ads-pill" id="pill"><span>Ad</span> <span>1 of 2 · 0:28</span></div>
        <h4 data-uia="video-title">Zebulon Heist</h4>
        <a href="/account?email=quillfeather@example.com" aria-label="Quillfeather, 5550142233">Hi Quillfeather quillfeather@example.com</a>
        <div data-uia="profile-Quillfeather">Quillfeather</div><div class="user-5550142233" data-testid="Quillfeather Home">555 014 2233</div>
        <img alt="Quillfeather" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></div></div>
    <div id="closed" style="position:absolute;left:0;top:300px;width:90px;height:20px"></div>
    <script>
      document.getElementById("closed").attachShadow({ mode: "closed" }).innerHTML = '<b class="closed-ad-timer">Ad</b>';
      const player = { getCurrentTime: () => 61000, getDuration: () => 5400000, play() {}, pause() {}, getAdBreaks() { window.adCalled = true; } };
      const state = { profiles: { q: { adName: "Quillfeather" } }, player: { adBreak: { isPlaying: true, position: 1, token: "Quillfeather-token", id: 5550142233 } }, title: "Zebulon" };
      window.netflix = { appContext: { state: { playerApp: { getState: () => state, getAPI: () => ({ videoPlayer: { getAllPlayerSessionIds: () => ["watch-1"], getVideoPlayerBySessionId: () => player } }) } } } };
    </script>`;
  const ctx = await chromium.launchPersistentContext(join(work, "profile"), {
    channel: "chromium", headless: true, acceptDownloads: true,
    args: [...LAUNCH_ARGS, ...MEDIA_ARGS, `--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });
  try {
    await ctx.route("https://www.netflix.com/**", route => new URL(route.request().url()).pathname === "/sample.webm"
      ? route.fulfill({ status: 200, contentType: "video/webm", body: sample })
      : route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: route.request().url().includes("/watch/") ? html : "<p>No video here" }));
    const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent("serviceworker", { timeout: 20000 });
    const page = ctx.pages()[0] || await ctx.newPage();
    await page.goto("https://www.netflix.com/watch/81234567?trackId=5550142233");
    await hasVideo(page);
    // The popup is opened in a tab of its own here, so "the active tab" has to be pointed at the show.
    const popup = await ctx.newPage(); watchErrors(popup, "popup");
    await popup.addInitScript(() => { const query = chrome.tabs.query.bind(chrome.tabs); chrome.tabs.query = async () => { const me = await chrome.tabs.getCurrent(); return (await query({})).filter(t => t.id !== me.id); }; });
    await popup.goto(`chrome-extension://${new URL(worker.url()).host}/popup.html`);
    // In a party Stream Sync's own chat and names are on the page too, and they must stay out of the file.
    await popup.evaluate(async () => { const [tab] = await chrome.tabs.query({}); await chrome.tabs.sendMessage(tab.id, { type: "activate", role: "host", name: "Quillfeather", status: "connected" }); });
    const shot = async name => { if (process.env.REPORT_SHOTS) await popup.locator("main").screenshot({ path: join(process.env.REPORT_SHOTS, name) }); };
    await shot("1-button.png");
    const save = async button => {
      await popup.click("#report");
      await popup.waitForSelector(button, { timeout: 8000 });
      await shot("2-question.png");
      const [d] = await Promise.all([popup.waitForEvent("download"), popup.click(button)]);
      return { name: d.suggestedFilename(), text: readFileSync(await d.path(), "utf8") };
    };
    const ad = await save("#wasAd");
    await shot("3-saved.png");
    ok("The ad file is saved with a clear name", /^stream-sync-ad-netflix-\d{6}\.txt$/.test(ad.name) && /Playing when pressed: an ad/.test(ad.text), ad.name);
    ok("It has the ad's marks and wording", /AdPill.*data-uia=modular-ads-pill/.test(ad.text) && ad.text.includes('"1 of 2 · 0:28"'));
    ok("It looks inside closed shadow roots", /closed-ad-timer "?.*Ad/.test(ad.text));
    ok("It has the video's time", /1\. .* at \d+\.\d\d of \d+\.\d\d, playing/.test(ad.text));
    ok("It has what Netflix's player says about ads", /adBreak\.isPlaying = true/.test(ad.text) && /getAdBreaks/.test(ad.text));
    ok("It only lists the player's functions, it doesn't call them", !(await page.evaluate(() => window.adCalled)));
    const leaked = ["quillfeather", "example.com", "zebulon", "heist", "5550142233", "2233", "81234567"].filter(x => ad.text.toLowerCase().includes(x));
    ok("No name, email, account number or title in it", !leaked.length, leaked.join(", "));
    ok("Stream Sync's own chat isn't in it", !/chatbtn|cform|vcbtn/.test(ad.text));
    await page.evaluate(() => { document.getElementById("pill").remove(); });
    const calm = await save("#wasShow");
    ok("The show file is told apart from the ad file", /^stream-sync-show-/.test(calm.name) && /Playing when pressed: the show/.test(calm.text) && !/AdPill/.test(calm.text), calm.name);
    await page.goto("https://www.netflix.com/browse");
    await popup.click("#report");
    const told = await until("the popup to say there's no video", () => popup.evaluate(() => !document.getElementById("err").classList.contains("hidden") && document.getElementById("err").textContent), 8000).catch(() => "");
    ok("Without a video it says so", /no video/.test(told), told || "nothing shown");
  } finally {
    await ctx.close().catch(() => {});
    rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- run
function summary() {
  const failed = results.filter(r => !r.ok);
  const out = process.env.GITHUB_STEP_SUMMARY;
  if (out) {
    const ms = n => (isFinite(n) ? `${Math.round(n)} ms` : "n/a");
    const rows = results.map(r => `| ${r.suite} | ${r.step} | ${r.kind} | ${ms(r.worst)} | ${r.limit == null ? "n/a" : r.limit + " ms"} | ${r.ok ? "ok" : "**FAIL**"} | ${r.note} |`);
    appendFileSync(out, [`### Sync drift${fault ? " (fault injected, failure expected)" : ""}`, "", "| Suite | Step | State | Worst drift | Limit | Result | Notes |", "|---|---|---|---|---|---|---|", ...rows, ""].join("\n"));
  }
  return failed;
}

let exit = 0;
const hub = await startHub();
const web = await startServer(hub.port);
try {
  if (want("party")) { await partySuite(hub, web); await coverChecks(web); }
  if (want("youtube") && !fault) await youtubeSuite(web);
  if (want("screen")) await screenSuite(web);
  if (want("extension")) { hub.dropSync = false; await extensionSuite(hub, web); }
  if (want("report")) await reportSuite();
  const failed = summary();
  if (failed.length) { exit = 1; console.log(`\n${failed.length} of ${results.length} checks out of sync.`); }
  else console.log(`\nAll ${results.length} checks in sync.`);
} catch (e) {
  summary();
  if (e instanceof DriftError) { exit = 1; console.log(`\n--fault: "${e.message}" went out of sync after ${hub.dropped} dropped messages, as it should.`); }
  else { exit = 2; console.error(`\nThe test could not finish: ${e.stack || e}`); }
} finally {
  await web.close(); await hub.close();
}
process.exit(exit);
