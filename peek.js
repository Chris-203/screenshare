// Before a guest asks to join, the page shows what the host is up to. It asks over a short
// connection of its own: one "peek" out, one answer back, then it hangs up. The host answers
// without a prompt, so the answer only holds what anyone with the link may see.
//
// Usage: const stop = Peek.watch(hostPeerId, info => …). info is the host's answer (untrusted),
// or null when the host's page isn't open. It asks again every 10 seconds until stop() is called.
window.Peek = {
  watch(id, onInfo) {
    let conn = null, timer = 0, stopped = false;
    const peer = new Peer({ debug: 0, config: ICE.config });
    const ask = () => {
      if (stopped || peer.destroyed || document.hidden) return;
      if (conn) conn.close();
      const c = conn = peer.connect(id, { reliable: true });
      c.on("open", () => c.send({ type: "peek" }));
      c.on("data", m => {
        if (stopped || c !== conn || !m || m.type !== "peek") return;
        onInfo(m); conn = null; c.close();
      });
    };
    peer.on("open", () => ICE.ready().then(() => { if (stopped) return; ask(); clearInterval(timer); timer = setInterval(ask, 10000); }));
    peer.on("disconnected", () => { if (!peer.destroyed) peer.reconnect(); });
    peer.on("error", err => { if (!stopped && err.type === "peer-unavailable") onInfo(null); });
    return () => { stopped = true; clearInterval(timer); peer.destroy(); };
  },
};
