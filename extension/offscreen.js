// Stream Sync — offscreen document.
// Holds the PeerJS connections for the party and keeps clocks aligned, so
// timestamps from another person's side can be translated into ours.
//
// The host is the hub: every guest connects only to the host. The host asks before letting
// anyone in, keeps one clock offset per guest, and passes each guest's play, pause and seek
// on to the others. A guest only ever talks to the host.

const PREFIX = "chris203-ws-";
const MAX_GUESTS = 8;      // people let in, besides the host
const MAX_PENDING = 5;     // people waiting for Allow / Deny
const STALE_MS = 12000;    // pings arrive every 5s, so this is two missed in a row
// Message types that belong to this file. They are never passed on from one guest to another.
const RESERVED = new Set(["hello", "pending", "denied", "busy", "roster", "ping", "pong", "tick", "joined", "rename", "hostname", "vc", "left", "nameTaken"]);

let peer = null, party = null, retryTimer = null, linkTimer = null;

// ---- guest side: one connection, to the host
let conn = null;
let offset = 0, bestRtt = Infinity; // hostClock ≈ Date.now() + offset
let pass = null;                    // given by the host once allowed, so a dropped connection gets back in without asking again
let welcomed = false, hostName = null, others = [];
let nameTaken = false;              // the host turned our name down; rename() tries again

// ---- host side
const guests = new Map();           // peerId -> { conn, name, ok, offset, bestRtt, lastSeen, joinTimer }; ok = allowed by the host
const passes = new Set();

const toBg = msg => chrome.runtime.sendMessage(Object.assign({ to: "bg" }, msg)).catch(() => {});
const status = (s, extra) => toBg(Object.assign({ type: "peerStatus", status: s }, extra));
const hostId = () => `${PREFIX}${party.code}-host`;
const guestId = () => `${PREFIX}${party.code}-guest${party.id ? "-" + party.id : ""}`;
const cleanName = n => String(n == null ? "" : n).replace(/\s+/g, " ").trim().slice(0, 20) || "Guest";
// Ads and loading are tracked by name, so two people in one party can't share one. Whoever comes second is asked for another.
const isTaken = (name, g) => [party.name, ...[...guests.values()].filter(x => x !== g).map(x => x.name)].some(n => n.toLowerCase() === name.toLowerCase());
// An older extension doesn't know that question and would keep reconnecting, so its second "Guest" becomes "Guest 2".
function freeName(name, g) {
  let out = name;
  for (let n = 2; isTaken(out, g); n++) out = `${name.slice(0, 17)} ${n}`;
  return out;
}
const newPass = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, "0")).join("");
const listNames = a => a.length < 2 ? (a[0] || "") : a.length <= 3 ? `${a.slice(0, -1).join(", ")} and ${a[a.length - 1]}` : `${a[0]}, ${a[1]} and ${a.length - 2} others`;
const sendTo = (c, msg) => { if (c && c.open) { try { c.send(msg); } catch {} } };
const allowed = () => [...guests.values()].filter(g => g.ok);

// ---- video chat signaling for vc.js: offers, answers and ICE candidates for the camera
// connections ride on the party's own connections, so only people the host let in can reach you.
// `to` is a member id ("host" or a guest's peer ID) or "*" for everyone. The host stamps `from`
// and `name` on everything it passes on, so nobody can speak as someone else.
const VC_MAX = 24000; // characters of JSON; an offer is a few thousand
const vcOk = d => { try { return !!d && typeof d === "object" && typeof d.t === "string" && JSON.stringify(d).length <= VC_MAX; } catch { return false; } };
const toVc = msg => chrome.runtime.sendMessage(Object.assign({ to: "vc" }, msg)).catch(() => {});
const myVcId = () => !party ? null : party.role === "host" ? "host" : peer && peer.id;
function relayVc(from, name, to, d) {
  if (!party || party.role !== "host" || typeof to !== "string" || !vcOk(d)) return;
  if (from !== "host" && (to === "host" || to === "*")) toVc({ from, name, d });
  if (to === "host") return;
  for (const [id, x] of guests) if (x.ok && id !== from && (to === "*" || to === id)) sendTo(x.conn, { type: "vc", from, name, d });
}
function sendVc(to, d) {
  if (!party) return;
  if (party.role === "host") relayVc("host", party.name, to, d);
  else if (welcomed && typeof to === "string" && vcOk(d)) sendTo(conn, { type: "vc", to, d });
}

function close() {
  clearTimeout(retryTimer); clearTimeout(linkTimer); linkTimer = null;
  const old = [...guests.values()];
  guests.clear();
  old.forEach(g => { clearTimeout(g.joinTimer); try { g.conn.close(); } catch {} });
  if (conn) { try { conn.close(); } catch {} conn = null; }
  welcomed = false; others = [];
  toVc({ reset: true });
  if (peer) { try { peer.destroy(); } catch {} peer = null; }
}

function open(p, attempt = 0) {
  close();
  // Passes belong to one party. Starting or joining another one starts clean.
  if (!party || party.code !== p.code || party.role !== p.role) { passes.clear(); pass = null; }
  party = p;
  peer = new Peer(p.role === "host" ? hostId() : guestId(), { debug: 1, config: ICE.config });
  peer.on("open", () => {
    clearTimeout(retryTimer);
    if (p.role === "host") { hostStatus(); toVc({ up: true }); } else if (!conn || !conn.open) { status("connecting"); ICE.ready().then(dial); }
  });
  peer.on("connection", c => { if (party && party.role === "host") onGuest(c); });
  peer.on("disconnected", () => { if (peer && !peer.destroyed) peer.reconnect(); });
  peer.on("error", e => {
    if (!party) return;
    if (e.type === "peer-unavailable") { status("partner-offline"); clearTimeout(retryTimer); retryTimer = setTimeout(dial, 3000); }
    // The ID is taken: usually our own last session that the broker hasn't dropped yet, so wait it out.
    // After about 30 s it's someone else's party with this room name.
    else if (e.type === "unavailable-id") { if (attempt < 10) { status(attempt ? "room-busy" : "connecting"); retryTimer = setTimeout(() => open(party, attempt + 1), 3000); } else status("room-taken"); }
    else if (e.type === "network" && links().some(c => c.open)) checkLinks();
    else if (["network", "server-error", "socket-error", "socket-closed"].includes(e.type)) { status("reconnecting"); clearTimeout(retryTimer); retryTimer = setTimeout(() => open(party), 4000); }
  });
}

// The broker only does the handshake, so losing it doesn't end a party that's already connected, and PeerJS goes
// back to it by itself. But a computer that changed networks lost both: look again once WebRTC has had time to notice.
const links = () => party.role === "host" ? [...guests.values()].map(g => g.conn) : conn ? [conn] : [];
function checkLinks() {
  linkTimer ||= setTimeout(() => {
    linkTimer = null;
    if (party && !links().some(c => c.open && /^(connected|completed)$/.test(c.peerConnection.iceConnectionState))) { status("reconnecting"); open(party); }
  }, 8000);
}

// ------------------------------------------------------------ clocks
// `o` is anything with offset and bestRtt: a guest record on the host, or `me` on a guest.
const me = { get offset() { return offset; }, set offset(v) { offset = v; }, get bestRtt() { return bestRtt; }, set bestRtt(v) { bestRtt = v; } };
function onPong(o, m) {
  if (typeof m.c !== "number" || typeof m.h !== "number") return;
  const t = Date.now(), rtt = t - m.c;
  if (rtt < 0) return;
  if (rtt <= o.bestRtt * 1.5 || rtt < 40) { o.offset = m.h + rtt / 2 - t; o.bestRtt = Math.min(o.bestRtt, rtt); }
}
const ping = c => sendTo(c, { type: "ping", c: Date.now() });
const burst = (o, c) => { o.bestRtt = Infinity; for (let i = 0; i < 6; i++) setTimeout(() => ping(c), i * 150); };
setInterval(() => {
  if (!party) return;
  if (party.role === "guest") { bestRtt *= 1.05; ping(conn); return; }
  const now = Date.now();
  for (const g of [...guests.values()]) {
    // A guest that has gone quiet is treated as gone, without waiting for WebRTC to notice.
    if (now - g.lastSeen > STALE_MS) { forget(g); continue; }
    if (g.ok) { g.bestRtt *= 1.05; ping(g.conn); }
  }
}, 5000);

// ------------------------------------------------------------ host
// What the host's tab and popup show: who is in, and who is asking.
function hostStatus(joined) {
  if (!party || party.role !== "host") return;
  const ok = allowed();
  const requests = [...guests.entries()].filter(([, g]) => !g.ok).map(([id, g]) => ({ id, name: g.name }));
  status(ok.length ? "connected" : "waiting", { partnerName: listNames(ok.map(g => g.name)), requests, joined });
}
// Each guest is told who else is in, so it can say "Synced with Chris and Sam".
function sendRoster() {
  const ok = allowed();
  ok.forEach(g => sendTo(g.conn, { type: "roster", names: ok.filter(x => x !== g).map(x => x.name) }));
}
function hangUp(c, last) {
  if (last) sendTo(c, last);
  setTimeout(() => { try { c.close(); } catch {} }, last ? 500 : 0); // give the message a moment to go out
}
function forget(g, last) {
  clearTimeout(g.joinTimer);
  const had = guests.get(g.conn.peer) === g;
  if (had) guests.delete(g.conn.peer);
  hangUp(g.conn, last);
  if (had) {
    if (g.ok) {
      sendRoster(); relayVc(g.conn.peer, g.name, "*", { t: "bye" });
      // Anyone waiting for this guest's ad or loading stops waiting now, not when their reports go stale.
      const left = { type: "left", from: g.name, fromHost: false };
      for (const x of guests.values()) if (x.ok) sendTo(x.conn, left);
      toBg({ type: "peerMsg", msg: left });
    }
    hostStatus();
  }
}
function admit(g, p) {
  if (!g.conn.open || guests.get(g.conn.peer) !== g) return hostStatus();
  g.ok = true; passes.add(p);
  // The host's hello is the welcome. Until it arrives the guest shows nothing as connected.
  sendTo(g.conn, { type: "hello", name: party.name, pass: p });
  burst(g, g.conn);
  sendRoster();
  hostStatus(g.name);
  // Let the clock samples land before the tab sends everyone the current state.
  g.joinTimer = setTimeout(() => { if (guests.get(g.conn.peer) === g) toBg({ type: "peerMsg", msg: { type: "joined" } }); }, 900);
}
function decide(id, allow) {
  const g = guests.get(id);
  if (!g || g.ok) return;
  if (!allow) forget(g, { type: "denied" });
  else if (allowed().length >= MAX_GUESTS) forget(g, { type: "busy" });
  else admit(g, newPass());
}

function onGuest(c) {
  const g = { conn: c, name: "", ok: false, offset: 0, bestRtt: Infinity, lastSeen: Date.now(), joinTimer: null };
  let greeted = false;
  // The guest has to introduce itself first; a connection that never does is closed.
  const noHello = setTimeout(() => { if (!greeted) hangUp(c); }, 15000);
  c.on("data", m => {
    if (!m || typeof m !== "object") return;
    if (m.type === "hello") {
      if (greeted) return;
      greeted = true; clearTimeout(noHello);
      // The same person coming back (same peer ID) replaces their old connection.
      const old = guests.get(c.peer);
      if (old) { clearTimeout(old.joinTimer); guests.delete(c.peer); hangUp(old.conn); }
      g.asks = m.asks === true;
      const name = cleanName(m.name);
      if (g.asks && isTaken(name, g)) { hangUp(c, { type: "nameTaken" }); if (old) { sendRoster(); hostStatus(); } return; }
      g.name = freeName(name, g);
      const known = typeof m.pass === "string" && passes.has(m.pass);
      if (allowed().length >= MAX_GUESTS) { hangUp(c, { type: "busy" }); if (old) { sendRoster(); hostStatus(); } return; }
      guests.set(c.peer, g);
      if (known) return admit(g, m.pass);
      // Keep the list short: if it is full, the oldest request makes room (it may be someone who already left).
      const waiting = [...guests.values()].filter(x => !x.ok && x !== g);
      if (waiting.length >= MAX_PENDING) forget(waiting[0], { type: "denied" });
      sendTo(c, { type: "pending" });
      if (old && old.ok) sendRoster();
      hostStatus();
      return;
    }
    if (guests.get(c.peer) !== g) return;
    g.lastSeen = Date.now();
    if (m.type === "ping") return sendTo(c, { type: "pong", c: m.c, h: Date.now() });
    // Nothing else from a guest is read until the host has pressed Allow.
    if (!g.ok) return;
    if (m.type === "pong") return onPong(g, m);
    if (m.type === "rename") {
      // A guest changed their name in the chat. Everyone's list and the host's tab follow.
      if (Date.now() - (g.renamedAt || 0) < 2000) return;
      const wanted = cleanName(m.name);
      if (g.asks && isTaken(wanted, g)) return sendTo(c, { type: "nameTaken", name: wanted, keep: g.name });
      const name = freeName(wanted, g);
      if (name === g.name) return;
      g.renamedAt = Date.now(); g.name = name; sendRoster(); hostStatus();
      return;
    }
    if (m.type === "vc") return relayVc(c.peer, g.name, m.to, m.d);
    if (RESERVED.has(m.type)) return;
    if (typeof m.at === "number") m.at -= g.offset; // their clock → ours
    m.from = g.name;                                // set here, so a guest can't speak as someone else
    m.fromHost = false;                             // only the host's own messages may say they're from the host
    // Pass it on to everyone else. `at` is now on the host's clock, which is what each guest translates from.
    for (const x of guests.values()) if (x.ok && x !== g) sendTo(x.conn, m);
    toBg({ type: "peerMsg", msg: m });
  });
  const gone = () => { clearTimeout(noHello); if (guests.get(c.peer) === g) forget(g); };
  c.on("close", gone);
  c.on("error", gone);
}

// ------------------------------------------------------------ guest
function dial() {
  if (!peer || peer.destroyed || !party || party.role !== "guest") return;
  attach(peer.connect(hostId(), { reliable: true }));
}
const guestLabel = () => listNames([hostName, ...others]);

function attach(c) {
  if (conn && conn !== c) { try { conn.close(); } catch {} }
  conn = c; welcomed = false; others = []; nameTaken = false;
  let refused = false, denied = false, joinTimer = null;
  c.on("open", () => {
    sendTo(c, { type: "hello", name: party.name, pass, asks: true });
    burst(me, c);
  });
  c.on("data", m => {
    if (conn !== c || !m || typeof m !== "object") return;
    if (m.type === "ping") return sendTo(c, { type: "pong", c: m.c, h: Date.now() });
    if (m.type === "pong") return onPong(me, m);
    if (m.type === "busy") { refused = true; status("party-full"); return; }
    if (m.type === "denied") { denied = true; pass = null; status("denied"); return; }
    if (m.type === "nameTaken" && !welcomed) { denied = nameTaken = true; status("name-taken"); return; }
    if (refused || denied) return;
    if (m.type === "pending") { if (!welcomed) status("asking"); return; }
    if (m.type === "hello") {
      welcomed = true; hostName = cleanName(m.name);
      if (typeof m.pass === "string") pass = m.pass.slice(0, 64);
      status("connected", { partnerName: guestLabel() });
      toVc({ up: true });
      // Let the clock samples land before the tab exchanges state.
      if (!joinTimer) joinTimer = setTimeout(() => { if (conn === c) toBg({ type: "peerMsg", msg: { type: "joined" } }); }, 900);
      return;
    }
    if (!welcomed) return;
    if (m.type === "nameTaken") {
      // Already in the party: we keep the name we had.
      party.name = cleanName(m.keep);
      toBg({ type: "nameTaken", name: cleanName(m.name), keep: party.name });
      return;
    }
    if (m.type === "hostname") {
      hostName = cleanName(m.name);
      status("connected", { partnerName: guestLabel() });
      return;
    }
    if (m.type === "roster") {
      others = (Array.isArray(m.names) ? m.names : []).slice(0, MAX_GUESTS).map(cleanName);
      status("connected", { partnerName: guestLabel() });
      return;
    }
    if (m.type === "vc") { if (typeof m.from === "string" && vcOk(m.d)) toVc({ from: m.from.slice(0, 100), name: cleanName(m.name), d: m.d }); return; }
    if (typeof m.at === "number") m.at -= offset; // host's clock → ours
    toBg({ type: "peerMsg", msg: m });
  });
  c.on("close", () => {
    clearTimeout(joinTimer);
    if (conn !== c) return;
    conn = null; welcomed = false;
    toVc({ reset: true });
    if (!party || denied) return; // no automatic retry after a no
    if (!refused) status("reconnecting");
    // Keep trying after "full" too, more slowly: a seat frees up when someone leaves.
    clearTimeout(retryTimer); retryTimer = setTimeout(dial, refused ? 8000 : 3000);
  });
}

// ------------------------------------------------------------ from the tab and popup, by way of the service worker
function send(msg) {
  if (!party || !msg || typeof msg !== "object") return;
  if (party.role === "guest") { if (welcomed) sendTo(conn, msg); return; }
  msg.from = party.name; msg.fromHost = true;
  for (const g of guests.values()) if (g.ok) sendTo(g.conn, msg);
}

// Your own new name, from the chat panel. The host tells every guest; a guest tells the host, which tells the rest.
function rename(name) {
  if (!party) return;
  name = cleanName(name);
  if (party.role === "host" && [...guests.values()].some(g => g.name.toLowerCase() === name.toLowerCase())) return toBg({ type: "nameTaken", name, keep: party.name });
  party.name = name;
  if (nameTaken) { nameTaken = false; status("connecting"); if (peer && !peer.destroyed) dial(); else open(party); return; }
  if (party.role === "guest") { if (welcomed) sendTo(conn, { type: "rename", name: party.name }); return; }
  for (const g of guests.values()) if (g.ok) sendTo(g.conn, { type: "hostname", name: party.name });
}

chrome.runtime.onMessage.addListener((m, _sender, reply) => {
  if (!m || m.to !== "off") return;
  if (m.cmd === "rename") return rename(m.name);
  // From vc.js on the party's tab.
  if (m.cmd === "vcHello") { reply({ id: myVcId(), name: party ? party.name : "", up: !!party && (party.role === "host" || welcomed) }); return; }
  if (m.cmd === "vc") return sendVc(m.dest, m.d);
  if (m.cmd === "open") {
    const same = party && peer && !peer.destroyed && party.code === m.party.code && party.role === m.party.role;
    if (!same) open(m.party);
  }
  else if (m.cmd === "close") { party = null; passes.clear(); pass = null; close(); }
  else if (m.cmd === "send") send(m.msg);
  else if (m.cmd === "decide" && party && party.role === "host") decide(m.id, !!m.allow);
});

// If this document was recreated (e.g. after the extension reloaded), rejoin.
toBg({ type: "offReady" }).then(r => { if (r && r.party && !party) open(r.party); });
