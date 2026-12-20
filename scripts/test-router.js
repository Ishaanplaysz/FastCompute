'use strict';
// Test-only home router (scripts/app-e2e.js --router-port, tests/portmap.test.js): a UPnP internet gateway on this PC
// (its description and WANIPConnection control) that really forwards each UDP port it is asked to open to the PC behind
// it, like a router's port forwarding. The app finds it through FASTCOMPUTE_TEST_IGD (engine/net/portmap.js).
// Its outside address is externalIp (default: lanIp, where the opened ports listen). An outside port equal to the
// inside port counts as taken (error 718), so the app's "another port" retry runs, as on a busy real router.
const dgram = require('node:dgram');
const http = require('node:http');

const TYPE = 'urn:schemas-upnp-org:service:WANIPConnection:1';
const DESC = '<?xml version="1.0"?>\r\n<root xmlns="urn:schemas-upnp-org:device-1-0"><specVersion><major>1</major><minor>0</minor></specVersion>'
  + '<device><deviceType>urn:schemas-upnp-org:device:InternetGatewayDevice:1</deviceType><friendlyName>FastCompute test router</friendlyName>'
  + '<deviceList><device><deviceType>urn:schemas-upnp-org:device:WANDevice:1</deviceType>'
  + '<deviceList><device><deviceType>urn:schemas-upnp-org:device:WANConnectionDevice:1</deviceType>'
  + `<serviceList><service><serviceType>${TYPE}</serviceType><serviceId>urn:upnp-org:serviceId:WANIPConn1</serviceId>`
  + '<controlURL>/ctl/IPConn</controlURL><eventSubURL>/evt/IPConn</eventSubURL><SCPDURL>/WANIPCn.xml</SCPDURL></service></serviceList>'
  + '</device></deviceList></device></deviceList></device></root>';

function fault(res, code) {
  res.writeHead(500, { 'Content-Type': 'text/xml; charset="utf-8"' });
  res.end('<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><s:Fault>'
    + '<faultcode>s:Client</faultcode><faultstring>UPnPError</faultstring><detail><UPnPError xmlns="urn:schemas-upnp-org:control-1-0">'
    + `<errorCode>${code}</errorCode><errorDescription>test router</errorDescription></UPnPError></detail></s:Fault></s:Body></s:Envelope>`);
}

function ok(res, action, inner = '') {
  res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' });
  res.end(`<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:${action}Response xmlns:u="${TYPE}">`
    + `${inner}</u:${action}Response></s:Body></s:Envelope>`);
}

const arg = (xml, name) => (new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml) || [])[1];

/** Starts the router: { url (its description address), stats, open() (outside ports now open), stop() }. */
async function startTestRouter({ lanIp = '127.0.0.1', externalIp = lanIp, takenSamePort = true, permanentOnly = false } = {}) {
  const stats = { actions: [], added: [], deleted: [], packetsIn: 0, packetsOut: 0 };
  const forwards = new Map(); // outside port -> { outer, inner: Map(sender -> socket), client, port }

  function forward(ext, client, port) {
    return new Promise((resolve, reject) => {
      const outer = dgram.createSocket('udp4');
      const inner = new Map();
      outer.on('message', (msg, from) => {
        stats.packetsIn++;
        const key = `${from.address}:${from.port}`;
        let s = inner.get(key);
        if (!s) {
          s = dgram.createSocket('udp4');
          s.on('message', (back) => {
            stats.packetsOut++;
            outer.send(back, from.port, from.address, () => {});
          });
          s.on('error', () => {});
          s.bind(0, lanIp);
          inner.set(key, s);
        }
        s.send(msg, port, client, () => {});
      });
      outer.once('error', reject);
      outer.bind(ext, lanIp, () => {
        outer.removeListener('error', reject);
        outer.on('error', () => {});
        forwards.set(ext, { outer, inner, client, port });
        resolve();
      });
    });
  }

  function unforward(ext) {
    const f = forwards.get(ext);
    if (!f) return;
    forwards.delete(ext);
    for (const s of f.inner.values()) s.close();
    f.outer.close();
  }

  async function control(action, body, res) {
    stats.actions.push(action);
    if (action === 'GetExternalIPAddress') return ok(res, action, `<NewExternalIPAddress>${externalIp}</NewExternalIPAddress>`);
    if (action === 'AddPortMapping') {
      const ext = Number(arg(body, 'NewExternalPort'));
      const port = Number(arg(body, 'NewInternalPort'));
      const client = arg(body, 'NewInternalClient');
      const lease = Number(arg(body, 'NewLeaseDuration'));
      if (arg(body, 'NewProtocol') !== 'UDP') return fault(res, 402);
      if (permanentOnly && lease !== 0) return fault(res, 725);
      if (takenSamePort && ext === port) return fault(res, 718);
      const old = forwards.get(ext);
      if (old && (old.client !== client || old.port !== port)) return fault(res, 718);
      if (!old) {
        try {
          await forward(ext, client, port);
        } catch {
          return fault(res, 718);
        }
      }
      forwards.get(ext).description = arg(body, 'NewPortMappingDescription');
      stats.added.push({ ext, client, port, lease, description: arg(body, 'NewPortMappingDescription'), renew: !!old });
      return ok(res, action);
    }
    if (action === 'GetGenericPortMappingEntry') {
      const list = [...forwards.entries()];
      const i = Number(arg(body, 'NewPortMappingIndex'));
      if (!(i >= 0 && i < list.length)) return fault(res, 713); // SpecifiedArrayIndexInvalid: the end of the list
      const [ext, f] = list[i];
      return ok(res, action, `<NewRemoteHost></NewRemoteHost><NewExternalPort>${ext}</NewExternalPort><NewProtocol>UDP</NewProtocol>`
        + `<NewInternalPort>${f.port}</NewInternalPort><NewInternalClient>${f.client}</NewInternalClient><NewEnabled>1</NewEnabled>`
        + `<NewPortMappingDescription>${f.description || ''}</NewPortMappingDescription><NewLeaseDuration>0</NewLeaseDuration>`);
    }
    if (action === 'DeletePortMapping') {
      const ext = Number(arg(body, 'NewExternalPort'));
      if (!forwards.has(ext)) return fault(res, 714); // NoSuchEntryInArray
      unforward(ext);
      stats.deleted.push(ext);
      return ok(res, action);
    }
    return fault(res, 401);
  }

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      if (req.method === 'GET' && req.url === '/rootDesc.xml') {
        res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' });
        res.end(DESC);
        return;
      }
      const action = (/#(\w+)"?\s*$/.exec(String(req.headers.soapaction || '')) || [])[1];
      if (req.method !== 'POST' || req.url !== '/ctl/IPConn' || !action) {
        res.writeHead(404);
        res.end();
        return;
      }
      control(action, body, res).catch(() => fault(res, 501));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/rootDesc.xml`,
    stats,
    open: () => [...forwards.keys()],
    // A port another app (or another PC) already has open on this router.
    async add({ ext, client, port, description }) {
      await forward(ext, client, port);
      forwards.get(ext).description = description;
    },
    stop() {
      for (const ext of [...forwards.keys()]) unforward(ext);
      server.close();
    },
  };
}

module.exports = { startTestRouter };
