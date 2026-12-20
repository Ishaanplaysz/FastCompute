'use strict';
// Router port opening for direct lines (engine/net/portmap.js) against fake routers on this PC: PCP, NAT-PMP and UPnP
// (scripts/test-router.js, which really forwards the opened port). The real app: scripts/app-e2e.js --router-port.
const test = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const { once } = require('node:events');
const { PortMapper, isPublicV4, parseRoutes, LIFETIME_S } = require('../engine/net/portmap');
const { startTestRouter } = require('../scripts/test-router');

const HERE = [{ gateway: '127.0.0.1', iface: '127.0.0.1', metric: 1 }]; // the "router" is this PC

async function udp(onMessage) {
  const s = dgram.createSocket('udp4');
  if (onMessage) s.on('message', (m, from) => onMessage(s, m, from));
  await new Promise((r) => s.bind(0, '127.0.0.1', r));
  return s;
}

// A PCP and/or NAT-PMP router (one UDP port, like a real router's 5351). It gives outside port = inside port + 1000.
async function fakeGateway({ pcp = false, pmp = false, externalIp = '1.2.3.4' } = {}) {
  const seen = [];
  const ip = externalIp.split('.').map(Number);
  const s = await udp((sock, m, from) => {
    seen.push(Buffer.from(m));
    const reply = (b) => sock.send(b, from.port, from.address);
    if (m[0] === 2 && !pcp) return reply(Buffer.from([0, 0x80 | m[1], 0, 1, 0, 0, 0, 0, 0, 0, 0, 0])); // NAT-PMP only
    if (m[0] === 0 && !pmp) {
      const out = Buffer.alloc(24); // PCP only: "unsupported version"
      out[0] = 2;
      out[1] = 0x80 | m[1];
      out[3] = 1;
      return reply(out);
    }
    if (m[0] === 2) {
      const out = Buffer.alloc(m[1] === 1 ? 60 : 24);
      const lifetime = Math.min(m.readUInt32BE(4), 3600);
      out[0] = 2;
      out[1] = 0x80 | m[1];
      out.writeUInt32BE(lifetime, 4);
      if (m[1] === 1) {
        m.copy(out, 24, 24, 60);
        out.writeUInt16BE(lifetime ? m.readUInt16BE(40) + 1000 : 0, 42);
        ip.forEach((x, i) => {
          out[56 + i] = x;
        });
      }
      return reply(out);
    }
    if (m[1] === 0) {
      const out = Buffer.alloc(12);
      out[1] = 128;
      ip.forEach((x, i) => {
        out[8 + i] = x;
      });
      return reply(out);
    }
    const out = Buffer.alloc(16);
    const lifetime = m.readUInt32BE(8);
    out[1] = 129;
    out.writeUInt16BE(m.readUInt16BE(4), 8);
    out.writeUInt16BE(lifetime ? m.readUInt16BE(4) + 1000 : 0, 10);
    out.writeUInt32BE(Math.min(lifetime, 3600), 12);
    return reply(out);
  });
  return { port: s.address().port, seen, stop: () => s.close() };
}

// A UPnP router found by SSDP (no PCP or NAT-PMP answer).
async function upnpWorld(t, routerOptions, routes = HERE) {
  const router = await startTestRouter({ lanIp: '127.0.0.1', ...routerOptions });
  const ssdp = await udp((sock, m, from) => {
    if (!/^M-SEARCH \* HTTP\/1\.1/.test(m.toString())) return;
    sock.send(Buffer.from(`HTTP/1.1 200 OK\r\nCACHE-CONTROL: max-age=120\r\nST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\nLOCATION: ${router.url}\r\n\r\n`),
      from.port, from.address);
  });
  const silent = await udp(null);
  t.after(() => {
    router.stop();
    ssdp.close();
    silent.close();
  });
  const logs = [];
  const make = () => new PortMapper({ routes: async () => routes, pmpPort: silent.address().port, ssdpTargets: [['127.0.0.1', ssdp.address().port]], log: (l) => logs.push(l) });
  const pm = make();
  return { router, pm, logs, make };
}

test('the router\'s address comes from Windows\' default routes ("route print"), best first', () => {
  const text = [
    'IPv4 Route Table', '===========', 'Active Routes:',
    'Network Destination        Netmask          Gateway       Interface  Metric',
    '          0.0.0.0          0.0.0.0    192.168.1.254      192.168.1.2     45',
    '          0.0.0.0          0.0.0.0         10.0.0.1         10.0.0.7     25',
    '          0.0.0.0          0.0.0.0         On-link       172.20.0.1    281',
    'Persistent Routes:', '  Network Address          Netmask  Gateway Address  Metric',
    '          0.0.0.0          0.0.0.0         10.9.9.9  Default',
  ].join('\r\n');
  assert.deepEqual(parseRoutes(text), [
    { gateway: '10.0.0.1', iface: '10.0.0.7', metric: 25 },
    { gateway: '192.168.1.254', iface: '192.168.1.2', metric: 45 },
  ]);
});

test('only real internet addresses count as a way in (not home, provider-shared, test or special ones)', () => {
  for (const ip of ['58.84.10.20', '8.8.8.8', '1.2.3.4']) assert.ok(isPublicV4(ip), ip);
  for (const ip of ['192.168.1.2', '10.1.2.3', '172.20.0.1', '100.64.0.9', '100.127.255.1', '127.0.0.1', '169.254.1.1', '203.0.113.5',
    '224.0.0.1', '0.0.0.0', 'nope', '2402:e280::1']) assert.ok(!isPublicV4(ip), ip);
});

test('PCP: the router opens the port (a 2-hour lease asked), renews it with the same nonce, and closes it again', async (t) => {
  const gw = await fakeGateway({ pcp: true });
  t.after(gw.stop);
  const logs = [];
  const pm = new PortMapper({ routes: async () => HERE, pmpPort: gw.port, ssdpTargets: [], log: (l) => logs.push(l) });
  const m = await pm.open('127.0.0.1', 5555);
  assert.ok(m, logs.join('\n'));
  assert.deepEqual([m.method, m.externalIp, m.externalPort, m.lifetime, m.renewMs], ['PCP', '1.2.3.4', 6555, 3600, 1800e3]);
  const maps = () => gw.seen.filter((b) => b[0] === 2 && b[1] === 1);
  const [ask] = maps();
  assert.equal(ask.length, 60);
  assert.equal(ask.readUInt32BE(4), LIFETIME_S);
  assert.equal(ask.subarray(8, 24).toString('hex'), '00000000000000000000ffff7f000001', 'this PC\'s address');
  assert.equal(ask[36], 17, 'UDP');
  assert.deepEqual([ask.readUInt16BE(40), ask.readUInt16BE(42)], [5555, 5555]);
  await m.renew();
  await m.close();
  const [, renew, close] = maps();
  const nonce = ask.subarray(24, 36);
  assert.ok(renew.subarray(24, 36).equals(nonce) && close.subarray(24, 36).equals(nonce), 'the same nonce');
  assert.deepEqual([renew.readUInt32BE(4), close.readUInt32BE(4)], [LIFETIME_S, 0], 'lifetime 0 closes it');
  // The router is known now: the next direct line asks it at once.
  const checks = gw.seen.length - maps().length;
  assert.ok(await pm.open('127.0.0.1', 5556));
  assert.equal(gw.seen.length - maps().length, checks, 'no new check');
  assert.ok(logs.includes('the router can open ports (PCP)'), logs.join('\n'));
});

test('NAT-PMP: the router tells its outside address, opens the port and closes it', async (t) => {
  const gw = await fakeGateway({ pmp: true, externalIp: '1.2.3.5' });
  t.after(gw.stop);
  const pm = new PortMapper({ routes: async () => HERE, pmpPort: gw.port, ssdpTargets: [] });
  const m = await pm.open('127.0.0.1', 5555);
  assert.ok(m);
  assert.deepEqual([m.method, m.externalIp, m.externalPort, m.lifetime], ['NAT-PMP', '1.2.3.5', 6555, 3600]);
  await m.close();
  const asks = gw.seen.filter((b) => b[0] === 0 && b[1] === 1).map((b) => [b.readUInt16BE(4), b.readUInt16BE(6), b.readUInt32BE(8)]);
  assert.deepEqual(asks, [[5555, 5555, LIFETIME_S], [5555, 0, 0]]);
});

test('a router behind the internet provider\'s router (a shared 100.64.x address) opens nothing: it would not help', async (t) => {
  const gw = await fakeGateway({ pmp: true, externalIp: '100.64.7.8' });
  t.after(gw.stop);
  const logs = [];
  const pm = new PortMapper({ routes: async () => HERE, pmpPort: gw.port, ssdpTargets: [], log: (l) => logs.push(l) });
  assert.equal(await pm.open('127.0.0.1', 5555), null);
  assert.equal(gw.seen.filter((b) => b[0] === 0 && b[1] === 1).length, 0, 'no port asked for');
  assert.ok(logs.some((l) => /behind another router/.test(l)), logs.join('\n'));
});

test('no router answers: no port after a short wait, and the next direct line does not wait again', async (t) => {
  const silent = await udp(null);
  t.after(() => silent.close());
  const logs = [];
  const pm = new PortMapper({ routes: async () => HERE, pmpPort: silent.address().port, ssdpTargets: [], log: (l) => logs.push(l) });
  let started = Date.now();
  assert.equal(await pm.open('127.0.0.1', 5555), null);
  assert.ok(Date.now() - started < 2500);
  started = Date.now();
  assert.equal(await pm.open('127.0.0.1', 5556), null);
  assert.ok(Date.now() - started < 200, 'remembered');
  assert.deepEqual(logs, ['the router does not open ports (no UPnP, NAT-PMP or PCP answer)']);
  assert.equal(await new PortMapper({ routes: async () => [], ssdpTargets: [] }).open('127.0.0.1', 5555), null, 'no default route: no router');
});

test('UPnP: found by SSDP, the router really forwards the opened port, renews it, and closing it removes the forwarding', async (t) => {
  const { router, pm, logs } = await upnpWorld(t, { externalIp: '1.2.3.6' });
  const inside = await udp((sock, m, from) => sock.send(Buffer.from(`echo ${m}`), from.port, from.address)); // the direct line
  t.after(() => inside.close());
  const port = inside.address().port;
  const m = await pm.open('127.0.0.1', port);
  assert.ok(m, logs.join('\n'));
  assert.deepEqual([m.method, m.externalIp, m.lifetime], ['UPnP', '1.2.3.6', LIFETIME_S]);
  assert.notEqual(m.externalPort, port, 'the same port was taken (718): another one');
  assert.deepEqual(router.stats.added.map((a) => [a.client, a.port, a.lease, a.description]), [['127.0.0.1', port, LIFETIME_S, 'FastCompute direct line']]);
  const other = await udp(null); // the other PC
  t.after(() => other.close());
  other.send('hi', m.externalPort, '127.0.0.1');
  const [answer, from] = await once(other, 'message');
  assert.equal(answer.toString(), 'echo hi');
  assert.equal(from.port, m.externalPort, 'the answer comes back from the opened port');
  await m.renew();
  assert.equal(router.stats.added.at(-1).renew, true);
  await m.close();
  assert.deepEqual(router.stats.deleted, [m.externalPort]);
  assert.deepEqual(router.open(), []);
});

test('UPnP: a router that only keeps ports until they are closed (725) works; one behind another router is not used', async (t) => {
  const permanent = await upnpWorld(t, { externalIp: '1.2.3.7', permanentOnly: true });
  const m = await permanent.pm.open('127.0.0.1', 5557);
  assert.ok(m, permanent.logs.join('\n'));
  assert.deepEqual([m.lifetime, m.renewMs], [0, 0]);
  await m.close();
  assert.deepEqual(permanent.router.stats.deleted, [m.externalPort]);

  const behind = await upnpWorld(t, { externalIp: '100.64.1.1' });
  assert.equal(await behind.pm.open('127.0.0.1', 5558), null);
  assert.deepEqual(behind.router.stats.added, []);
  assert.ok(behind.logs.some((l) => /behind another router/.test(l)), behind.logs.join('\n'));
});

test('UPnP: an answer from another device on the home network (not the router) is ignored', async (t) => {
  const notRouter = await upnpWorld(t, { externalIp: '1.2.3.8' }, [{ gateway: '127.0.0.9', iface: '127.0.0.1', metric: 1 }]);
  assert.equal(await notRouter.pm.open('127.0.0.1', 5559), null);
  assert.deepEqual(notRouter.router.stats.actions, [], 'nothing was asked of it');
});

test('at start, router ports an earlier run left open go; ports that are not ours, this run\'s, or still in use stay', async (t) => {
  const { router, pm, logs, make } = await upnpWorld(t, { externalIp: '1.2.3.9' });
  const old = await pm.open('127.0.0.1', 5561); // an earlier run that was closed hard: nothing uses port 5561 now
  assert.ok(old, logs.join('\n'));
  const live = await udp(null); // a direct line of another FastCompute on this PC, still in use
  t.after(() => live.close());
  const inUse = await pm.open('127.0.0.1', live.address().port);
  assert.ok(inUse);
  await router.add({ ext: 40100, client: '127.0.0.1', port: 5562, description: 'Some game' });
  await router.add({ ext: 40101, client: '127.0.0.2', port: 5563, description: 'FastCompute direct line' }); // another PC
  const next = make(); // FastCompute starts again
  const mine = await next.open('127.0.0.1', 5564); // (a line of this run, opened before the cleanup ran)
  assert.ok(mine);
  assert.equal(await next.cleanup(), 1, logs.join('\n'));
  assert.deepEqual(router.stats.deleted, [old.externalPort]);
  assert.deepEqual(router.open().sort(), [inUse.externalPort, 40100, 40101, mine.externalPort].sort());
  assert.ok(logs.some((l) => /removed 1 router port an earlier run left open/.test(l)), logs.join('\n'));
  // no router, or a router that can't list its ports: nothing happens and nothing throws
  assert.equal(await new PortMapper({ routes: async () => [], ssdpTargets: [] }).cleanup(), 0);
});
