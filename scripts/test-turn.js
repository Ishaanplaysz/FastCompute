'use strict';
// A local TURN server for the relay tests only (scripts/relay-smoke.js, scripts/app-e2e.js --relay): node-turn (MIT),
// installed outside the repo:
//   cd %LOCALAPPDATA%\FastCompute\dev\relay-test; npm install --allow-remote=all node-turn@0.0.6
//
// node-turn 0.0.6 has bugs that break Chrome's WebRTC links (real TURN servers such as Cloudflare's don't have them):
// - its ChannelBind "success" has no MESSAGE-INTEGRITY, so Chrome ignores it, keeps asking, and fails the connection
//   when that request times out (39.75 s): every relay link died about 40 s after it opened;
// - it never reads ChannelData from a client (only STUN messages), so once a channel IS bound, nothing gets through;
// - Refresh reads server.defaultLifetime and server.maxAllocateTimeout, which don't exist, so Chrome's refresh (a minute
//   before the 600 s lifetime ends) removes the allocation at once.
// All three are fixed here on the running server object; the package itself is not changed.
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');

function startTestTurn(ip, { level = 'OFF', log = null } = {}) {
  const dir = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'FastCompute', 'dev', 'relay-test',
    'node_modules', 'node-turn');
  const Turn = require(dir);
  const lib = (name) => require(path.join(dir, 'lib', name));
  const ChannelMsg = lib('channelMessage');
  const Transport = lib('transport');
  const Address = lib('address');
  const UDP = lib('constants').TRANSPORT.PROTOCOL.UDP;
  const password = crypto.randomBytes(12).toString('hex');
  const turn = new Turn({
    listeningPort: 3478, listeningIps: [ip], relayIps: [ip], minPort: 49200, maxPort: 49400,
    authMech: 'long-term', credentials: { fctest: password }, realm: 'fastcompute.test', debugLevel: level,
    log: log || undefined,
  });
  turn.defaultLifetime = turn.defaultAllocatetLifetime;
  turn.maxAllocateTimeout = turn.maxAllocateLifetime;
  const handler = turn.channelBind;
  const channelBind = handler.channelBind.bind(handler);
  handler.channelBind = (msg, reply) => {
    const resolve = reply.resolve.bind(reply);
    reply.resolve = (...args) => {
      reply.addAttribute('software', turn.software);
      reply.addAttribute('message-integrity');
      return resolve(...args);
    };
    return channelBind(msg, reply);
  };
  turn.start();
  // ChannelData from a client (first two bits 01): relay it to the peer bound to that channel, like a Send indication.
  const here = new Address(ip, 3478);
  for (const socket of turn.network.sockets) {
    socket.on('message', (data, rinfo) => {
      if (data.length < 4 || (data[0] & 0xc0) !== 0x40) return;
      const m = new ChannelMsg();
      if (!m.read(data)) return;
      const allocation = turn.allocations[new Transport(UDP, new Address(rinfo.address, rinfo.port), here, socket).get5Tuple()];
      const peer = allocation && allocation.channelBindings[m.channelNumber];
      const permission = peer && allocation.permissions[peer.address];
      if (!permission || permission < Date.now()) return;
      allocation.sockets[0].send(m.data, peer.port, peer.address);
    });
  }
  return {
    servers: [{ urls: [`turn:${ip}:3478?transport=udp`], username: 'fctest', credential: password }],
    stop: () => turn.stop(),
  };
}

module.exports = { startTestTurn };
