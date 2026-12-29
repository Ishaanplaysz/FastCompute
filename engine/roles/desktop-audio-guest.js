'use strict';
// Run as the logged-in renter, over an SSH exec channel. No installation, open port or persistent helper.
// Only fixed commands go to the shell; the microphone is binary stdin, never command text.
const common = String.raw`
import ctypes as c
import os, select, shutil, signal, stat, struct, subprocess, sys

def pulse(*args):
    return subprocess.check_output(["pactl", *args], stdin=subprocess.DEVNULL, timeout=2, text=True).strip()

def sources():
    return [row.split("\t")[1] for row in pulse("list", "short", "sources").splitlines()]

opus = c.CDLL("libopus.so.0")
for runtime in (os.path.expanduser("~/.cache/fc-runtime"), "/run/user/%s" % os.getuid()):
    socket = runtime + "/pulse/native"
    if not os.path.exists(socket):
        continue
    info, owner = os.lstat(runtime), os.stat(socket)
    if not stat.S_ISSOCK(owner.st_mode) or owner.st_uid != os.getuid():
        continue
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        continue
    os.environ.update(XDG_RUNTIME_DIR=runtime, PULSE_SERVER="unix:" + socket, LC_ALL="C")
    try:
        monitor = pulse("get-default-sink") + ".monitor"
        available = sources()
        break
    except (OSError, subprocess.SubprocessError):
        pass
else:
    sys.exit(1)

def send(data):
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()

signal.signal(signal.SIGHUP, lambda *_: sys.exit(0))
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
`;

// Probe only the running user's server. Don't record, load modules or change devices on desktop open.
const probe = String.raw`
flags = 1 if monitor in available and shutil.which("parec") else 0
try:
    if pulse("get-default-source") and ("PipeWire" in pulse("info") or "module-pipe-source" in
            subprocess.check_output(["pulseaudio", "--dump-modules"], stdin=subprocess.DEVNULL, timeout=2, text=True)):
        flags |= 2
except (OSError, subprocess.SubprocessError):
    pass
send(bytes([flags]))
`;

// One 20 ms Opus packet per frame. Drop sound rather than building up a backlog on a slow connection.
const sound = String.raw`
if monitor not in available:
    sys.exit(1)
encoder = c.create_string_buffer(opus.opus_encoder_get_size(2))
if opus.opus_encoder_init(encoder, 48000, 2, 2049) or opus.opus_encoder_ctl(encoder, 4002, 64000):
    sys.exit(1)
packet = c.create_string_buffer(1275)
rec = subprocess.Popen(["parec", "--raw", "--device=" + monitor, "--format=s16le", "--rate=48000",
    "--channels=2", "--latency-msec=20", "--process-time-msec=20"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE)
try:
    pcm, pending, ready = b"", 0, False
    while True:
        readers, _, _ = select.select([0, rec.stdout], [], [], 8)
        if not readers:
            break
        if 0 in readers:
            acks = os.read(0, 8)
            if not acks or len(acks) > pending:
                break
            pending -= len(acks)
        if rec.stdout in readers:
            chunk = os.read(rec.stdout.fileno(), 3840 - len(pcm))
            if not chunk:
                break
            pcm += chunk
            if len(pcm) == 3840:
                if pending < 8:
                    n = opus.opus_encode(encoder, pcm, 960, packet, len(packet))
                    if n < 1:
                        break
                    send((b"" if ready else b"\x01") + struct.pack(">H", n) + packet.raw[:n])
                    ready = True
                    pending += 1
                pcm = b""
finally:
    rec.terminate()
    rec.wait(timeout=2)
`;

// A source, not a playback sink: microphone audio must never go to the guest speakers or their monitor.
const mic = String.raw`
import fcntl, time
from contextlib import suppress

def receive(n):
    data = b""
    while len(data) < n:
        if not select.select([0], [], [], 12)[0]:
            sys.exit(0)
        chunk = os.read(0, n - len(data))
        if not chunk:
            sys.exit(0)
        data += chunk
    return data

decoder = c.create_string_buffer(opus.opus_decoder_get_size(1))
if opus.opus_decoder_init(decoder, 48000, 1):
    sys.exit(1)
pcm = c.create_string_buffer(1920)
name = "fc_mic_" + os.urandom(8).hex()
fifo = runtime + "/" + name
original = pulse("get-default-source")
module, fd = None, None
try:
    module = pulse("load-module", "module-pipe-source", "file=" + fifo, "source_name=" + name,
        "format=s16le", "rate=48000", "channels=1", "source_properties=device.description=FastCompute_Microphone")
    if not module.isdigit():
        sys.exit(1)
    for _ in range(20):
        if name in sources() and os.path.exists(fifo) and stat.S_ISFIFO(os.lstat(fifo).st_mode):
            with suppress(OSError):
                fd = os.open(fifo, os.O_WRONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
                break
        time.sleep(0.05)
    if fd is None:
        sys.exit(1)
    fcntl.fcntl(fd, fcntl.F_SETPIPE_SZ, 4096)
    pulse("set-default-source", name)
    send(b"\x01")
    while True:
        n = struct.unpack(">H", receive(2))[0]
        if not 1 <= n <= 1275 or opus.opus_decode(decoder, receive(n), n, pcm, 960, 0) != 960:
            break
        with suppress(BlockingIOError):
            os.write(fd, pcm.raw)
        send(b"\x01")
finally:
    if fd is not None:
        os.close(fd)
    if module and module.isdigit():
        with suppress(Exception):
            if original and pulse("get-default-source") == name:
                pulse("set-default-source", original)
        with suppress(Exception):
            pulse("unload-module", module)
    with suppress(OSError):
        if stat.S_ISFIFO(os.lstat(fifo).st_mode):
            os.unlink(fifo)
`;

const command = (code) => `exec python3 -I -u -c '${(common + code).replace(/\r/g, '').replace(/'/g, "'\\''")}'`;
module.exports = { probe: command(probe), sound: command(sound), mic: command(mic) };
