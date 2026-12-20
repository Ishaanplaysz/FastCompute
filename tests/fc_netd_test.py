"""Unit tests for engine/vm/guest/fc-netd, the mini-PC's internet for every program (DNS and TCP through the renter's
proxy). tests/fc-netd.test.js runs them; by hand: python tests/fc_netd_test.py"""
import asyncio
import contextlib
import importlib.machinery
import importlib.util
import io
import os
import re
import socket
import struct
import sys
import time
import unittest

sys.dont_write_bytecode = True  # (no __pycache__ next to engine/vm/guest/fc-netd)
HERE = os.path.dirname(os.path.abspath(__file__))
_loader = importlib.machinery.SourceFileLoader('fc_netd', os.path.join(HERE, '..', 'engine', 'vm', 'guest', 'fc-netd'))
netd = importlib.util.module_from_spec(importlib.util.spec_from_loader('fc_netd', _loader))
_loader.exec_module(netd)

IP = '93.184.215.14'  # never in fc-netd's log


def query(name, qid=b'\x12\x34', qtype=1, edns=None):
    q = qid + struct.pack('!5H', 0x0100, 1, 0, 0, 1 if edns else 0)
    q += b''.join(bytes([len(p)]) + p.encode() for p in name.split('.')) + b'\0' + struct.pack('!HH', qtype, 1)
    if edns:
        q += b'\0' + struct.pack('!HHIH', 41, edns, 0, 0)
    return q


def answer(q, ips=(IP,), ttl=300, rcode=0, soa_ttl=None):
    """The answer to q: A records (compressed names) and maybe an SOA in the authority section."""
    qend = netd.parse_query(q)[1]
    body = b''.join(b'\xc0\x0c' + struct.pack('!HHIH', 1, 1, ttl, 4) + socket.inet_aton(ip) for ip in ips)
    if soa_ttl is not None:
        rdata = b'\xc0\x0c\xc0\x0c' + struct.pack('!5I', 1, 2, 3, 4, 60)
        body += b'\xc0\x0c' + struct.pack('!HHIH', 6, 1, soa_ttl, len(rdata)) + rdata
    return q[:2] + struct.pack('!5H', 0x8180 | rcode, 1, len(ips), soa_ttl is not None, 0) + q[12:qend] + body


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


class Asker(asyncio.DatagramProtocol):
    def __init__(self):
        self.got = asyncio.get_running_loop().create_future()

    def datagram_received(self, data, addr):
        if not self.got.done():
            self.got.set_result(data)


class MessageTests(unittest.TestCase):
    def test_parse_query(self):
        key, qend, size = netd.parse_query(query('example.com'))
        self.assertEqual((qend, size), (12 + 13 + 4, 512))
        self.assertEqual(key, query('example.com')[2:])
        self.assertEqual(netd.parse_query(query('example.com', edns=1232))[2], 1232)
        self.assertEqual(netd.parse_query(query('example.com', edns=100))[2], 512)
        self.assertIsNone(netd.parse_query(answer(query('example.com'))))  # an answer, not a question
        self.assertIsNone(netd.parse_query(query('example.com')[:20]))  # cut off
        self.assertIsNone(netd.parse_query(b'\x12\x34' + struct.pack('!5H', 0x0100, 2, 0, 0, 0) + b'\0' * 10))

    def test_servfail(self):
        q = query('example.com')
        sf = netd.servfail(q, netd.parse_query(q)[1])
        flags, qd, an, ns, ar = struct.unpack_from('!5H', sf, 2)
        self.assertEqual(sf[:2], b'\x12\x34')
        self.assertEqual((flags & 0x8000, flags & 0x0100, flags & 0x0080, flags & 0xF), (0x8000, 0x0100, 0x0080, 2))
        self.assertEqual((qd, an, ns, ar), (1, 0, 0, 0))
        self.assertEqual(sf[12:], q[12:])

    def test_big_udp_answer_says_use_tcp(self):
        q = query('example.com')
        big = answer(q, ips=[f'1.2.3.{i}' for i in range(60)])
        self.assertGreater(len(big), 512)
        small = netd.fit_udp(big, 512)
        flags, qd, an, ns, ar = struct.unpack_from('!5H', small, 2)
        self.assertTrue(flags & 0x0200)  # TC
        self.assertEqual((qd, an, ns, ar), (1, 0, 0, 0))
        self.assertEqual(small[12:], q[12:])
        self.assertEqual(netd.fit_udp(big, 4096), big)

    def test_cache_counts_ttls_down(self):
        clock = Clock()
        cache = netd.Cache(clock)
        q = query('example.com')
        cache.put(q[2:], answer(q, ttl=300))
        clock.t += 100
        hit = cache.get(q[2:], b'\xab\xcd')
        self.assertEqual(hit[:2], b'\xab\xcd')
        self.assertEqual(struct.unpack_from('!I', hit, len(hit) - 10)[0], 200)
        clock.t += 200
        self.assertIsNone(cache.get(q[2:], b'\xab\xcd'))

    def test_cache_keeps_only_what_may_be_kept(self):
        cache = netd.Cache(Clock())
        q = query('nothing.example')
        cache.put(q[2:], answer(q, ips=(), rcode=3, soa_ttl=900))  # no such name: as the SOA says, at most 300 s
        self.assertEqual(cache.items[q[2:]][2], netd.NEGATIVE_MAX_TTL)
        for resp in (answer(q, ips=(), rcode=3), answer(q, ttl=0), answer(q, ips=(), rcode=2)):
            cache.items.clear()
            cache.put(q[2:], resp)
            self.assertEqual(cache.items, {})
        cache.put(q[2:], answer(q, ttl=10 ** 6))
        self.assertEqual(cache.items[q[2:]][2], netd.CACHE_MAX_TTL)

    def test_full_cache_forgets_the_oldest(self):
        cache = netd.Cache(Clock())
        old, netd.CACHE_MAX = netd.CACHE_MAX, 3
        try:
            for name in ('a.example', 'b.example', 'c.example', 'd.example'):
                cache.put(query(name)[2:], answer(query(name)))
        finally:
            netd.CACHE_MAX = old
        self.assertEqual(len(cache.items), 3)
        self.assertNotIn(query('a.example')[2:], cache.items)

    def test_private_addresses_never_go_to_the_proxy(self):
        for ip in ('10.0.2.2', '192.168.1.1', '172.16.5.4', '127.0.0.1', '169.254.1.1', '100.64.0.1', '224.0.0.1'):
            self.assertFalse(netd.via_proxy_ok(ip), ip)
        for ip in ('1.1.1.1', IP, '140.82.112.3'):
            self.assertTrue(netd.via_proxy_ok(ip), ip)

    def test_same_lists_as_the_proxy(self):
        # The renter's proxy refuses these anyway (engine/vm/netproxy.js V4_BLOCKED, BLOCKED_PORTS): the lists must match.
        with open(os.path.join(HERE, '..', 'engine', 'vm', 'netproxy.js'), encoding='utf8') as f:
            js = f.read()
        nets = re.search(r'const V4_BLOCKED = \[(.*?)\]\.map', js, re.S).group(1)
        self.assertEqual(sorted(netd.NO_PROXY_NETS), sorted(f'{a}/{b}' for a, b in re.findall(r"\['([\d.]+)', (\d+)\]", nets)))
        ports = re.search(r'const BLOCKED_PORTS = \[([\d, ]+)\]', js).group(1)
        self.assertEqual(sorted(netd.BLOCKED_PORTS), sorted(int(p) for p in ports.split(',')))
        # (blocked ports are refused at once in the mini-PC, as connections to private addresses are)
        self.assertIn('tcp dport { 23, 25, ', netd.RULES['ip'])

    def test_rules(self):
        ip = netd.RULES['ip']
        self.assertIn(f'udp dport 53 redirect to :{netd.DNS_PORT}', ip)
        self.assertIn(f'tcp dport 53 redirect to :{netd.DNS_PORT}', ip)
        self.assertIn(f'meta l4proto tcp redirect to :{netd.TCP_PORT}', ip)
        # DNS first (DHCP's 10.0.2.3 is private; 127.0.0.1:53 too), then private addresses go on unchanged (refused)
        self.assertLess(ip.index('ip daddr 127.0.0.1 udp dport 53'), ip.index('oifname "lo" return'))
        self.assertLess(ip.index('dport 53'), ip.index('ip daddr {'))
        self.assertLess(ip.index('ip daddr {'), ip.index(f':{netd.TCP_PORT}'))
        # nothing ever leaves through the route device: what is not redirected is refused at once (redirected
        # packets still show the device they were routed to before the redirect: accepted first)
        self.assertLess(ip.index('ct status dnat accept'), ip.index(f'oifname "{netd.ROUTE_DEV}" meta l4proto tcp reject'))
        self.assertIn(f'oifname "{netd.ROUTE_DEV}" meta l4proto tcp reject with tcp reset', ip)
        self.assertIn(f'oifname "{netd.ROUTE_DEV}" reject', ip)
        ip6 = netd.RULES['ip6']
        self.assertLess(ip6.index('ct status dnat accept'), ip6.index('ip6 daddr 2000::/3 meta l4proto tcp reject with tcp reset'))

    def test_status_reads_the_kernel_tables(self):
        tcp = ('  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n'
               '   0: 0100007F:0C38 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1 1\n'
               '   1: 0100007F:0C39 0100007F:9C40 01 00000000:00000000 00:00000000 00000000   997        0 2 1\n')
        self.assertTrue(netd.listening(3128, tcp))   # 0x0C38, LISTEN
        self.assertFalse(netd.listening(3129, tcp))  # 0x0C39 is only a connection (state 01), not listening
        route = ('Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n'
                 'enp0s5\t0002000A\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0\n')
        self.assertFalse(netd.routed(route))
        self.assertTrue(netd.routed(route + f'{netd.ROUTE_DEV}\t00000000\t00000000\t0001\t0\t0\t4096\t00000000\t0\t0\t0\n'))


class FakeProxy:
    """The renter's proxy for the tests: CONNECT answers 200 (403 for targets in refuse). Port 53 then speaks DNS over
    TCP itself (answer(), holding `hold` questions and answering them last first, closing after `close_after`);
    anything else echoes ("echo:" + data, "bye" at the end)."""

    def __init__(self):
        self.targets = []
        self.refuse = set()
        self.questions = 0
        self.connections = 0
        self.hold = 1
        self.close_after = None

    async def start(self):
        self.server = await asyncio.start_server(self._client, '127.0.0.1', 0)
        self.port = self.server.sockets[0].getsockname()[1]
        return self

    async def _client(self, reader, writer):
        try:
            head = await reader.readuntil(b'\r\n\r\n')
            target = head.split(b' ')[1].decode()
            self.targets.append(target)
            if target in self.refuse:
                writer.write(b'HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n')
                return
            writer.write(b'HTTP/1.1 200 Connection established\r\n\r\n')
            self.connections += 1
            if target.endswith(':53'):
                await self._dns(reader, writer)
            else:
                while True:
                    data = await reader.read(1024)
                    if not data:
                        break
                    writer.write(b'echo:' + data)
                writer.write(b'bye')
        except (OSError, asyncio.IncompleteReadError):
            pass
        finally:
            writer.close()

    async def _dns(self, reader, writer):
        held = []
        answered = 0
        while True:
            n = struct.unpack('!H', await reader.readexactly(2))[0]
            held.append(await reader.readexactly(n))
            self.questions += 1
            if len(held) < self.hold:
                continue
            for q in reversed(held):
                resp = answer(q)
                writer.write(struct.pack('!H', len(resp)) + resp)
                answered += 1
            held = []
            if self.close_after and answered >= self.close_after:
                return


class NetTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        asyncio.get_running_loop().slow_callback_duration = 10  # (the test loop runs in debug mode)
        self.err = io.StringIO()
        self._redirect = contextlib.redirect_stderr(self.err)
        self._redirect.__enter__()
        self.proxy = await FakeProxy().start()
        self._saved = (netd.PROXY, netd.original_dst, netd.State.online)
        netd.PROXY = ('127.0.0.1', self.proxy.port)
        self.resolver = netd.Resolver(netd.Upstream(), netd.Cache())

    async def asyncTearDown(self):
        netd.PROXY, netd.original_dst, netd.State.online = self._saved
        if self.resolver.up.conn:
            self.resolver.up._drop(self.resolver.up.conn)
        self.proxy.server.close()
        self._redirect.__exit__(None, None, None)
        # The renter's privacy: fc-netd's log never says where connections go or what DNS asks.
        self.assertNotIn(IP, self.err.getvalue())
        self.assertNotIn('example', self.err.getvalue())

    async def ask(self, name, qid=b'\x12\x34'):
        return await self.resolver.answer(query(name, qid))

    async def test_dns_through_the_proxy(self):
        resp = await self.ask('example.com')
        self.assertEqual(resp[:2], b'\x12\x34')
        self.assertEqual(resp[3] & 0xF, 0)
        self.assertIn(socket.inet_aton(IP), resp)
        self.assertEqual(self.proxy.targets, ['1.1.1.1:53'])

    async def test_many_questions_on_one_connection(self):
        self.proxy.hold = 2  # answers come back in another order
        names = [f'n{i}.example.com' for i in range(6)]
        resps = await asyncio.gather(*(self.ask(n, bytes([0, i])) for i, n in enumerate(names)))
        for i, (name, resp) in enumerate(zip(names, resps)):
            self.assertEqual(resp[:2], bytes([0, i]))
            self.assertEqual(resp[3] & 0xF, 0, name)
            self.assertIn(name.split('.')[0].encode(), resp)
        self.assertEqual(self.proxy.connections, 1)

    async def test_same_question_asked_once_and_cached(self):
        resps = await asyncio.gather(*(self.ask('example.com', bytes([1, i])) for i in range(3)))
        self.assertEqual([r[:2] for r in resps], [bytes([1, i]) for i in range(3)])
        self.assertEqual(self.proxy.questions, 1)
        self.assertEqual((await self.ask('example.com', b'\x09\x09'))[:2], b'\x09\x09')
        self.assertEqual(self.proxy.questions, 1)

    async def test_new_connection_when_the_server_closes(self):
        self.proxy.close_after = 1
        for i in range(3):
            resp = await self.ask(f'n{i}.example.com')
            self.assertEqual(resp[3] & 0xF, 0)
        self.assertEqual(self.proxy.connections, 3)

    async def test_second_server(self):
        self.proxy.refuse.add('1.1.1.1:53')
        resp = await self.ask('example.com')
        self.assertEqual(resp[3] & 0xF, 0)
        self.assertEqual(self.proxy.targets, ['1.1.1.1:53', '9.9.9.9:53'])

    async def test_internet_off_answers_at_once(self):
        self.proxy.server.close()
        await self.proxy.server.wait_closed()
        t = time.monotonic()
        resp = await self.ask('example.com')
        self.assertEqual(resp[3] & 0xF, 2)  # SERVFAIL
        resp = await self.ask('example.org')  # (waits before trying again: no new connection)
        self.assertEqual(resp[3] & 0xF, 2)
        self.assertLess(time.monotonic() - t, 6)  # not DNS_TIMEOUT (Windows takes 2 s to refuse; Linux refuses at once)
        self.assertIn('no internet', self.err.getvalue())

    async def test_udp_and_tcp_askers(self):
        loop = asyncio.get_running_loop()
        udp, _ = await loop.create_datagram_endpoint(lambda: netd.DnsUdp(self.resolver), local_addr=('127.0.0.1', 0))
        tcp = await asyncio.start_server(lambda r, w: netd.handle_dns_tcp(self.resolver, r, w), '127.0.0.1', 0)
        try:
            big = query('big.example.com')
            self.resolver.cache.put(big[2:], answer(big, ips=[f'1.2.3.{i}' for i in range(60)]))
            for q in (query('example.com'), big):
                asker, proto = await loop.create_datagram_endpoint(Asker, remote_addr=udp.get_extra_info('sockname'))
                asker.sendto(q)
                resp = await asyncio.wait_for(proto.got, 5)
                asker.close()
                self.assertEqual(resp[:2], q[:2])
                self.assertEqual(bool(resp[2] & 0x02), q is big)  # TC: too big for UDP
            reader, writer = await asyncio.open_connection(*tcp.sockets[0].getsockname()[:2])
            writer.write(struct.pack('!H', len(big)) + big)
            n = struct.unpack('!H', await reader.readexactly(2))[0]
            resp = await reader.readexactly(n)
            self.assertEqual(struct.unpack_from('!H', resp, 6)[0], 60)  # all of it over TCP
            writer.close()
        finally:
            udp.close()
            tcp.close()

    async def relay(self, dst):
        netd.original_dst = lambda sock: dst
        server = await asyncio.start_server(netd.handle_tcp, '127.0.0.1', 0, limit=netd.BUF)
        try:
            reader, writer = await asyncio.open_connection(*server.sockets[0].getsockname()[:2])
            writer.write(b'hello')
            await writer.drain()
            got = await asyncio.wait_for(reader.read(100), 5)
            if got:
                writer.write_eof()  # a half-close goes through, the answer still comes back
                got += await asyncio.wait_for(reader.read(100), 5)
            try:
                got += await asyncio.wait_for(reader.read(100), 5)
            except ConnectionResetError:
                got += b'<reset>'
            writer.close()
            return got
        except ConnectionResetError:
            return b'<reset>'
        finally:
            server.close()

    async def test_tcp_through_the_proxy(self):
        self.assertEqual(await self.relay((IP, 443)), b'echo:hellobye')
        self.assertEqual(self.proxy.targets, [f'{IP}:443'])

    async def test_tcp_refused_by_the_proxy(self):
        self.proxy.refuse.add(f'{IP}:25')
        self.assertIn(await self.relay((IP, 25)), (b'', b'<reset>'))
        self.assertEqual(self.proxy.targets, [f'{IP}:25'])

    async def test_tcp_to_private_addresses_never_asks_the_proxy(self):
        for dst in (('192.168.1.1', 80), ('10.0.2.2', 22), ('127.0.0.1', netd.TCP_PORT)):
            self.assertIn(await self.relay(dst), (b'', b'<reset>'))
        self.assertEqual(self.proxy.targets, [])

    async def test_starts_again_when_its_route_is_gone(self):
        saved = netd.routed, netd.ROUTE_CHECK_S
        seen = iter([False, True, True, False])  # not there yet at the start, comes, stays, then is removed
        netd.routed, netd.ROUTE_CHECK_S = (lambda: next(seen)), 0
        try:
            self.assertEqual(await asyncio.wait_for(netd.watch_route(), 5), 3)  # (fc-netd's exit code)
        finally:
            netd.routed, netd.ROUTE_CHECK_S = saved
        self.assertIn('route through fcnet0 is gone', self.err.getvalue())


if __name__ == '__main__':
    unittest.main(verbosity=1)
