"""One authenticated display stream for an offline GPU-PV guest."""
from contextlib import ExitStack, closing, contextmanager
import os
from pathlib import Path
import select
import socket
import ssl
import stat
import struct
import threading
import time


VIEWER = '/run/fc-pv/viewer'
IDENTITY = 'FastCompute-GPU-PV-v5'
CIPHER = 'ECDHE-PSK-CHACHA20-POLY1305'
CONFIG = struct.Struct('<I32s')


def private_viewer_path():
    local = os.lstat(VIEWER)
    if not stat.S_ISSOCK(local.st_mode) or local.st_uid != 1000 or local.st_mode & 0o077:
        raise RuntimeError('Not the private Xvnc socket')
    return VIEWER


def configuration(*, private=False):
    with os.fdopen(4, 'rb') as source:
        info = os.fstat(4)
        if not stat.S_ISREG(info.st_mode) or info.st_size != CONFIG.size:
            raise RuntimeError('Expected a single viewer configuration record')
        if private and (info.st_nlink or info.st_uid or info.st_mode & 0o077):
            raise RuntimeError('Expected an unlinked private viewer record')
        data = source.read(CONFIG.size + 1)
    if len(data) != CONFIG.size:
        raise RuntimeError('Invalid viewer configuration length')
    port, secret = CONFIG.unpack(data)
    if not 65536 <= port <= 2147483647 or not any(secret):
        raise RuntimeError('Invalid viewer configuration')
    return port, secret


def remaining(deadline):
    left = deadline - time.monotonic()
    if left <= 0:
        raise TimeoutError('Viewer deadline exceeded')
    return left


def authenticate(stack, start, identity=IDENTITY, *, config=None, listener=None):
    port, secret = configuration() if config is None else config
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.minimum_version = context.maximum_version = ssl.TLSVersion.TLSv1_2
    context.options |= ssl.OP_NO_TICKET | ssl.OP_NO_RENEGOTIATION
    context.set_ciphers(CIPHER)
    context.set_psk_server_callback(lambda offered: secret if offered == identity else b'')

    with closing(listener or socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)) as listener:
        listener.bind((socket.VMADDR_CID_ANY, port))
        listener.listen(1)
        listener.settimeout(remaining(start + 50))
        wire, address = listener.accept()
        stack.callback(wire.close)
    if address[0] != socket.VMADDR_CID_HOST:
        raise RuntimeError('Expected the Hyper-V host')
    wire.settimeout(min(8, remaining(start + 75)))
    peer = context.wrap_socket(wire, server_side=True, suppress_ragged_eofs=False)
    stack.callback(peer.close)
    if peer.version() != 'TLSv1.2' or peer.cipher()[0] != CIPHER:
        raise RuntimeError('Unexpected viewer TLS negotiation')
    return peer


def send(sock, data):
    try:
        count = sock.send(data)
    except (BlockingIOError, ssl.SSLWantWriteError):
        return data
    if not count:
        raise RuntimeError('Viewer write made no progress')
    return data[count:]


def relay(peer, viewer, stop, deadline):
    # One thread owns TLS in both directions. A slow receiver stalls only its own
    # direction, with at most one TLS-sized chunk queued on each side.
    stopped = getattr(stop, 'is_set', stop)  # lab event or desktop process check
    peer.setblocking(False)
    viewer.setblocking(False)
    request = response = b''
    input_limit, output_limit = 1 << 20, 768 << 20
    request_due = response_due = deadline
    while not stopped():
        # The interactive desktop has no lifetime or cumulative traffic limit.
        # Bound each pending write instead; a healthy idle screen needs no input.
        timeout = .05 if deadline is None else min(.05, remaining(deadline))
        reads = [s for s, data in ((peer, request), (viewer, response)) if not data]
        writes = [s for s, data in ((viewer, request), (peer, response)) if data]
        pending = not request and peer.pending()
        readable, writable, _ = select.select(reads, writes, [], 0 if pending else timeout)
        if stopped():
            break
        if deadline is not None:
            remaining(deadline)
        else:
            if request:
                remaining(request_due)
            if response:
                remaining(response_due)
        if viewer in writable:
            request = send(viewer, request)
        if viewer in readable:
            try:
                response = viewer.recv(16384)
                if not response:
                    raise RuntimeError('Xvnc disconnected')
                if deadline is None:
                    response_due = time.monotonic() + 15
                else:
                    output_limit -= len(response)
                    if output_limit < 0:
                        raise RuntimeError('Xvnc exceeded the trial limit')
            except BlockingIOError:
                pass
        # A lease cut need not send TLS close_notify. Only a disconnect on the
        # authenticated peer counts, never a local Xvnc or TLS protocol failure.
        try:
            if pending or peer in readable:
                try:
                    request = peer.recv(16384)
                    if not request:
                        return True
                    if deadline is None:
                        request_due = time.monotonic() + 15
                    else:
                        input_limit -= len(request)
                        if input_limit < 0:
                            raise RuntimeError('Viewer exceeded the trial limit')
                except (BlockingIOError, ssl.SSLWantReadError):
                    pass
            if peer in writable:
                response = send(peer, response)
        except (ssl.SSLEOFError, ssl.SSLZeroReturnError, ConnectionResetError, BrokenPipeError):
            return True
    return False


@contextmanager
def renter(path):
    if path != VIEWER or os.getuid() != 1000 or os.geteuid() != 1000:
        raise RuntimeError('Expected the unprivileged offline viewer')
    ready = os.lstat('/run/fc-pv/ready')
    if not stat.S_ISREG(ready.st_mode) or ready.st_uid != 1000 or ready.st_size:
        raise RuntimeError('Missing viewer readiness signal')
    start = time.monotonic() - max(0, time.time() - ready.st_mtime)
    with ExitStack() as stack:
        peer = authenticate(stack, start)
        local = os.lstat(VIEWER)
        if not stat.S_ISSOCK(local.st_mode) or local.st_uid != 1000:
            raise RuntimeError('Expected the private Xvnc socket')
        viewer = stack.enter_context(closing(socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)))
        viewer.settimeout(min(3, remaining(start + 75)))
        viewer.connect(VIEWER)

        stop = threading.Event()
        disconnected = False
        failure = None

        def forward():
            nonlocal disconnected, failure
            try:
                with stack.pop_all():
                    cut = relay(peer, viewer, stop, start + 90)
                if cut and not stop.is_set():
                    Path('/run/fc-pv/closed').touch(mode=0o600, exist_ok=False)
                    disconnected = True
            except Exception as error:
                failure = error

        worker = threading.Thread(target=forward, name='gpu-pv-viewer', daemon=True)
        worker.start()
        try:
            yield
        finally:
            stop.set()
            worker.join(timeout=1)
        if worker.is_alive() or not disconnected:
            raise RuntimeError('Viewer link ended without a peer disconnect') from failure
