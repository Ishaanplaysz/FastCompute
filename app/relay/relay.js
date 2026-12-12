'use strict';
// Hidden relay worker page (app/main/relay-runner.js): holds the WebRTC links for the engine (engine/net/relay.js talks
// to it over a MessagePort, see PortBackend there).
//   * Relay links use only the relay (iceTransportPolicy 'relay'): this PC's own addresses are never offered.
//   * Direct lines (policy 'all', Private mode off) use this PC's own addresses and the ones a STUN server reports.
//   * No other network here (CSP default-src 'none'); only WebRTC with the servers the engine gives.
//   * Requests:  peer { pc, servers, offer, policy }  -> { sdp }      (an offer when offer is null, else the answer)
//                answer { pc, sdp } | open { pc, ch } | send { ch, data } | close { ch } | drop { pc } | servers { pc, servers }
//     Events:    state { pc, state } | incoming { pc, ch, label } | data { ch, data } | closed { ch }
(() => {
  const GATHER_MS = 8000;
  // A direct line needs this PC's internet address from the STUN server (a "srflx" candidate). Once it is in, wait a
  // little for the rest; without one (no internet answer), go with the local addresses after P2P_GATHER_MS.
  const P2P_GATHER_MS = 4000;
  const P2P_SETTLE_MS = 400;
  const MAX_BUFFER = 8 * 1024 * 1024; // more waiting to be sent means the engine's flow control is broken: close it

  let port = null;
  const peers = new Map();    // pc -> RTCPeerConnection
  const policies = new Map(); // pc -> 'relay' | 'all'
  const channels = new Map(); // ch -> RTCDataChannel
  let nextIn = 0;

  const post = (m) => {
    if (port) port.postMessage(m);
  };
  const reply = (req, ok, extra) => post({ re: req, ok, ...(extra || {}) });

  const config = (servers, policy) => ({
    iceServers: servers,
    iceTransportPolicy: policy === 'all' ? 'all' : 'relay',
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require',
  });

  // The whole offer/answer at once (with every candidate), so the hub carries just two messages.
  function gathered(pc, policy) {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    const direct = policy === 'all';
    return new Promise((resolve) => {
      let timer = null;
      let settle = null;
      const finish = () => {
        clearTimeout(timer);
        clearTimeout(settle);
        pc.removeEventListener('icegatheringstatechange', check);
        pc.removeEventListener('icecandidate', onCandidate);
        resolve();
      };
      const check = () => {
        if (pc.iceGatheringState === 'complete') finish();
      };
      const onCandidate = (e) => {
        if (direct && !settle && e.candidate && / typ srflx /.test(` ${e.candidate.candidate} `)) settle = setTimeout(finish, P2P_SETTLE_MS);
      };
      timer = setTimeout(finish, direct ? P2P_GATHER_MS : GATHER_MS);
      pc.addEventListener('icegatheringstatechange', check);
      pc.addEventListener('icecandidate', onCandidate);
      if (direct && / typ srflx /.test(String(pc.localDescription && pc.localDescription.sdp))) settle = setTimeout(finish, P2P_SETTLE_MS);
    });
  }

  function wireChannel(ch, dc) {
    dc.binaryType = 'arraybuffer';
    channels.set(ch, dc);
    dc.onmessage = (e) => {
      if (typeof e.data !== 'string') post({ op: 'data', ch, data: new Uint8Array(e.data) });
    };
    dc.onclose = () => {
      if (channels.get(ch) !== dc) return;
      channels.delete(ch);
      post({ op: 'closed', ch });
    };
  }

  async function makePeer(m) {
    if (peers.has(m.pc)) throw new Error('that link exists already');
    const policy = m.policy === 'all' ? 'all' : 'relay';
    const pc = new RTCPeerConnection(config(m.servers, policy));
    peers.set(m.pc, pc);
    policies.set(m.pc, policy);
    pc.onconnectionstatechange = () => {
      if (peers.get(m.pc) === pc) post({ op: 'state', pc: m.pc, state: pc.connectionState });
    };
    pc.ondatachannel = (e) => {
      const dc = e.channel;
      const ch = `i${++nextIn}`;
      wireChannel(ch, dc);
      // Announced at once (before any of its data), so the engine knows the channel when its first data comes.
      post({ op: 'incoming', pc: m.pc, ch, label: dc.label });
    };
    if (m.offer) {
      await pc.setRemoteDescription({ type: 'offer', sdp: m.offer });
      await pc.setLocalDescription(await pc.createAnswer());
    } else {
      pc.createDataChannel('fc'); // the link's own channel, so the offer has a data part
      await pc.setLocalDescription(await pc.createOffer());
    }
    await gathered(pc, policy);
    return pc.localDescription.sdp;
  }

  function openChannel(m) {
    const pc = peers.get(m.pc);
    if (!pc) throw new Error('no such link');
    const dc = pc.createDataChannel(`t${m.ch}`, { ordered: true });
    wireChannel(m.ch, dc);
    return new Promise((resolve, reject) => {
      dc.addEventListener('open', () => resolve(), { once: true });
      dc.addEventListener('close', () => reject(new Error('the channel closed')), { once: true });
    });
  }

  function send(m) {
    const dc = channels.get(m.ch);
    if (!dc || dc.readyState !== 'open') return;
    if (dc.bufferedAmount > MAX_BUFFER) {
      dc.close();
      return;
    }
    dc.send(m.data);
  }

  async function onMessage(m) {
    if (!m || typeof m !== 'object') return;
    try {
      switch (m.op) {
        case 'send': // (handled right away, so the data keeps its order)
          send(m);
          return;
        case 'peer':
          reply(m.req, true, { sdp: await makePeer(m) });
          return;
        case 'answer': {
          const pc = peers.get(m.pc);
          if (!pc) throw new Error('no such link');
          await pc.setRemoteDescription({ type: 'answer', sdp: m.sdp });
          reply(m.req, true);
          return;
        }
        case 'open':
          await openChannel(m);
          reply(m.req, true);
          return;
        case 'close': {
          const dc = channels.get(m.ch);
          channels.delete(m.ch);
          if (dc) dc.close();
          return;
        }
        case 'drop': {
          const pc = peers.get(m.pc);
          peers.delete(m.pc);
          policies.delete(m.pc);
          if (pc) pc.close();
          return;
        }
        case 'servers': {
          const pc = peers.get(m.pc);
          if (pc) pc.setConfiguration(config(m.servers, policies.get(m.pc)));
          return;
        }
        default:
      }
    } catch (e) {
      if (m.req) reply(m.req, false, { error: String((e && e.message) || e) });
    }
  }

  // The port to the engine, from the preload. A new engine (after a restart) brings a new port: start clean.
  window.addEventListener('message', (e) => {
    if (e.source !== window || e.data !== 'fc-relay:port' || !e.ports || !e.ports[0]) return;
    for (const pc of peers.values()) pc.close();
    peers.clear();
    policies.clear();
    channels.clear();
    if (port) port.close();
    port = e.ports[0];
    port.onmessage = (ev) => {
      onMessage(ev.data);
    };
  });
})();
