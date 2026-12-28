# Screen Share & Watch Party

A personal project for sharing a screen and watching together in sync. Hosted on GitHub Pages: https://chris-203.github.io/screenshare/

| Page | What it does |
|---|---|
| `index.html` | **Screen share.** Streams the host's Windows desktop to a link the viewer opens in a browser, including Safari. |
| `party.html` | **Watch party.** YouTube links, direct video links, or a file on the host's PC, synced on any device (iPhone, iPad, Mac). |
| `sync.html` | **Watch Sync extension.** Teleparty-style sync for Netflix, Disney+, Max, Hulu, Prime Video, etc. in Chrome/Edge. |

## How sync stays tight (watch party)
- The host's page is the source of truth; it broadcasts `{paused, t, at}` every second and instantly on any change.
- The viewer's page estimates the clock offset between the two devices (NTP-style pings) and extrapolates where the video *should* be.
- Small drift is fixed with an invisible playback-speed nudge (±6%); big drift with a seek.
- If either side buffers, everyone pauses until it catches up (toggleable).
- Local files: if the viewer has the same file, the viewer's own copy plays (perfect quality); otherwise it streams live from the host's PC over WebRTC.

## Extension
Source is in `extension/`. A GitHub Action bundles PeerJS into it (checked against a pinned SHA-256) and publishes `watch-sync.zip` on every change.
The pages load that same `extension/peerjs.min.js` from this site instead of a CDN.
Install: unzip → `chrome://extensions` → Developer mode → Load unpacked.

Viewers type a name, and the host presses Allow or Deny before anything is sent to them (screen share and watch party). Each time the host opens a host page, it gets a new code.

Connections are peer-to-peer (WebRTC). The free PeerJS broker only handles the initial handshake.
When a restricted network (a strict firewall, some mobile carriers) blocks the direct path, traffic goes through a TURN relay instead, so people there can still connect. A small Cloudflare Worker in `worker/` hands out short-lived credentials for it.
