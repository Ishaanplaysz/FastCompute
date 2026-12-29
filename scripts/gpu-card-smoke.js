#!/usr/bin/env node
'use strict';

/*
 * Tests the helper for graphics PCs (gpu-vm-helper.cs) with the real graphics card of this PC, and finds out
 * which doors of such a PC can be closed before strangers may rent one:
 *   vendor   the Hyper-V setting AllowVendorExtension
 *   serial   the serial line (COM1)
 *
 * Windows asks ONCE if this is OK ("Windows PowerShell": Yes). Then everything runs by itself: a freshly built
 * helper with administrator rights on its own pipe, and a new graphics PC for every round. The installed helper
 * and the app's own data are never touched, and the helper ends by itself when this test ends or crashes.
 *
 *   node scripts/dev.mjs node scripts/gpu-card-smoke.js     the rounds plain, vendor, serial and both
 *     --rounds plain,vendor   only these rounds (plain always runs, the others are compared with it)
 *     --hang                  a PC hangs the card and Stop is pressed meanwhile. THE SCREEN CAN FREEZE FOR SOME
 *                             SECONDS. Alone it runs without the rounds, with --rounds it runs after them
 *     --window                a small window with a Start button before Windows asks. Without a visible console
 *                             it comes by itself, because the question would only blink in the task bar
 *     --image <folder>        another GPU image
 *     --pretend               the whole way without administrator rights, without a real PC and without the card
 *     --fault <name>          with --pretend: something goes wrong (see FAULTS)
 */

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { newSshKey } = require('../engine/identity');
const { oneLine, readJson, sleep, writeJson } = require('../engine/util');
const gpuService = require('../engine/vm/gpu-service');
const { HcsPC, GpuVmHelper, whenGone } = require('../engine/vm/hcs-pc');
const paths = require('../engine/vm/paths');
const { run } = require('../engine/vm/qemu');

const TEST = path.join(paths.appDataDir(), 'test');
const BASE = path.join(TEST, 'gpu-card-smoke');
const IMAGE = path.join(TEST, 'gpu-image', 'out-v2');
const IMAGE_FILES = ['image.json', 'vmlinuz', 'initrd.img', 'root.vhdx'];
const SOURCE = path.join(__dirname, 'gpu-vm-helper.cs');
const WINDOWS = process.env.SystemRoot || 'C:\\Windows';
const SYSTEM = path.join(WINDOWS, 'System32');
const POWERSHELL = path.join(SYSTEM, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const CSC = path.join(WINDOWS, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
/** While the test runs, the helper lies here: only administrators can change files in this folder. */
const ADMIN_FOLDER = 'FastCompute GPU test';

const ROUNDS = { plain: [], vendor: ['vendor'], serial: ['serial'], both: ['vendor', 'serial'] };
const DOORS = { vendor: 'the vendor extension', serial: 'the serial line' };
const FAULTS = {
  no: 'the user says No',
  vendor: 'compute programs need the vendor door',
  serial: 'a PC without a serial line is slow',
  both: 'only both doors together make trouble',
  once: 'the vendor round fails the first time only',
  crash: 'this test crashes in the first round',
  helper: 'the helper dies in the second round',
  guard: 'the guard ends the PC before Stop does',
  'no-hang': 'the card does not hang',
  stuck: 'the PC does not go away',
};
const PC = { cores: 4, ramGb: 4, diskGb: 20 };
const FREE_RAM_GB = 7.5;
const FREE_DISK_GB = 5;
const LIMIT_MIN = 40;
const STOP_MS = 20_000; // like the app's Stop button
const GONE_MS = 65_000; // the time for Stop, then up to 45 seconds until Windows has ended the PC
const HANG_PAUSE_MS = 75_000; // more than 5 hangs within 60 seconds end in a blue screen
const SIMILAR = 0.5; // the same speed, give or take what else this PC does

const began = Date.now();
const failures = [];
let checks = 0;
let logFile = null;
let quiet = false; // nothing was started, so only the log needs the details

/** Ends the test with one plain line. */
class Refuse extends Error {}

const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`;
const localTime = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString();

function log(text) {
  if (logFile) fs.appendFileSync(logFile, `${localTime().slice(11, 23)} ${text}\n`);
}

function say(text = '') {
  if (!quiet) console.log(text);
  log(text);
}

const step = (text) => say(`\n=== [${seconds(Date.now() - began)}] ${text}`);

function check(name, ok, detail = '') {
  checks++;
  if (!ok) failures.push(name);
  say(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  return ok;
}

async function waitFor(fn, ms, what) {
  const until = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > until) throw new Error(`${what} took longer than ${seconds(ms)}`);
    await sleep(250);
  }
}

// ---- programs that run inside the PC ----------------------------------------------------------------------------
// The card and Python work out the same formula: only a card that really worked gets the same numbers.

const DRAW = String.raw`# fc-smoke draw
import ctypes as c, json, os, sys, time
SIZE, TURNS, M = 1024, 256, 0xffffffff
out = {'ok': False}
def stop(why):
    out['why'] = why
    print(json.dumps(out))
    sys.exit()
def lib(*names):
    why = ''
    for name in names:
        try:
            return c.CDLL(name)
        except OSError as problem:
            why = str(problem)
    stop(why)
win = os.name == 'nt'
P, I, U = c.c_void_p, c.c_int, c.c_uint
egl = lib('libEGL.dll' if win else 'libEGL.so.1')
gles = lib('libGLESv2.dll') if win else lib('libGLESv2.so.2', 'libGL.so.1')
def e(name, result, *args):
    f = getattr(egl, name)
    f.restype, f.argtypes = result, args
    return f
address = e('eglGetProcAddress', P, c.c_char_p)
def g(name, result, *args):
    return c.CFUNCTYPE(result, *args)(address(name.encode()) or c.cast(getattr(gles, name), P).value)
display = e('eglGetDisplay', P, P)(None) if win else e('eglGetPlatformDisplay', P, U, P, P)(0x31DD, None, None)
if not e('eglInitialize', U, P, P, P)(display, None, None):
    stop('EGL does not start')
def context():
    for api, kind, want in ((0x30A0, 0x40, [0x3098, 3, 0x3038]), (0x30A2, 8, [0x3098, 3, 0x30FB, 3, 0x30FD, 1, 0x3038])):
        config, count = P(), I()
        e('eglBindAPI', U, U)(api)
        e('eglChooseConfig', U, P, P, P, I, P)(display, (I * 5)(0x3033, 0, 0x3040, kind, 0x3038), c.byref(config), 1, c.byref(count))
        made = e('eglCreateContext', P, P, P, P, P)(display, config, None, (I * len(want))(*want))
        if made and e('eglMakeCurrent', U, P, P, P, P)(display, None, None, made):
            return api
    stop('OpenGL does not start')
head = '#version 300 es\nprecision highp float;\nprecision highp int;\n' if context() == 0x30A0 else '#version 330 core\n'
VERTEX = 'void main() { gl_Position = vec4(vec2((gl_VertexID << 1) & 2, gl_VertexID & 2) * 2.0 - 1.0, 0.0, 1.0); }'
FRAGMENT = '''uniform uint seed; out vec4 color;
void main() {
  uvec2 p = uvec2(gl_FragCoord.xy);
  uint x = p.x * 1664525u + p.y * 1013904223u + seed;
  for (int i = 0; i < %d; i++) { x ^= x << 13; x ^= x >> 17; x ^= x << 5; x += 2654435769u; }
  color = vec4(float(x & 255u), float((x >> 8) & 255u), float((x >> 16) & 255u), float(x >> 24)) / 255.0;
}''' % TURNS
program, notes, good = g('glCreateProgram', U)(), c.create_string_buffer(2000), I()
why = ''
for kind, text in ((0x8B31, VERTEX), (0x8B30, FRAGMENT)):
    shader, source = g('glCreateShader', U, U)(kind), c.c_char_p((head + text).encode())
    g('glShaderSource', None, U, I, P, P)(shader, 1, c.byref(source), None)
    g('glCompileShader', None, U)(shader)
    g('glGetShaderInfoLog', None, U, I, P, P)(shader, 2000, None, notes)
    why += notes.value.decode(errors='replace')
    g('glAttachShader', None, U, U)(program, shader)
g('glLinkProgram', None, U)(program)
g('glGetProgramiv', None, U, U, P)(program, 0x8B82, c.byref(good))
if not good.value:
    stop('the drawing program does not compile: ' + why)
texture, frame, points = U(), U(), U()
g('glGenTextures', None, I, P)(1, c.byref(texture))
g('glBindTexture', None, U, U)(0x0DE1, texture.value)
g('glTexStorage2D', None, U, I, U, I, I)(0x0DE1, 1, 0x8058, SIZE, SIZE)
g('glGenFramebuffers', None, I, P)(1, c.byref(frame))
g('glBindFramebuffer', None, U, U)(0x8D40, frame.value)
g('glFramebufferTexture2D', None, U, U, U, U, I)(0x8D40, 0x8CE0, 0x0DE1, texture.value, 0)
if g('glCheckFramebufferStatus', U, U)(0x8D40) != 0x8CD5:
    stop('no picture to draw into')
g('glGenVertexArrays', None, I, P)(1, c.byref(points))
g('glBindVertexArray', None, U)(points.value)
g('glViewport', None, I, I, I, I)(0, 0, SIZE, SIZE)
g('glUseProgram', None, U)(program)
where = g('glGetUniformLocation', I, U, c.c_char_p)(program, b'seed')
seed, draw, finish = g('glUniform1ui', None, I, U), g('glDrawArrays', None, U, I, I), g('glFinish', None)
pictures = 0
def some(limit):
    global pictures
    first, at = pictures, time.perf_counter()
    while time.perf_counter() - at < limit:
        for _ in range(8):
            pictures += 1
            seed(where, pictures)
            draw(4, 0, 3)
        finish()
    return (pictures - first) / (time.perf_counter() - at)
some(0.5)
speeds = [round(some(1.0), 1) for _ in range(5)]
data = (c.c_ubyte * (SIZE * SIZE * 4))()
g('glReadPixels', None, I, I, I, I, U, U, P)(0, 0, SIZE, SIZE, 0x1908, 0x1401, data)
def want(x, y):
    v = (x * 1664525 + y * 1013904223 + pictures) & M
    for _ in range(TURNS):
        v ^= (v << 13) & M; v ^= v >> 17; v ^= (v << 5) & M; v = (v + 2654435769) & M
    return v
def got(x, y):
    at = (y * SIZE + x) * 4
    return int.from_bytes(bytes(data[at:at + 4]), 'little')
places = [(i * 331 % SIZE, i * 577 % SIZE) for i in range(64)]
right = sum(got(x, y) == want(x, y) for x, y in places)
text, error = g('glGetString', c.c_char_p, U), g('glGetError', U)()
out.update(ok=right == 64 and error == 0, renderer=(text(0x1F01) or b'').decode(), version=(text(0x1F02) or b'').decode(),
           speed=max(speeds), speeds=speeds)
if not out['ok']:
    out['why'] = '%d of 64 numbers are right, OpenGL error %d' % (right, error)
print(json.dumps(out))
`;

const COMPUTE = String.raw`# fc-smoke compute
import ctypes as c, json, os, sys, time
COUNT, TURNS, M = 1 << 20, 1024, 0xffffffff
out = {'ok': False}
def stop(why):
    out['why'] = why
    print(json.dumps(out))
    sys.exit()
try:
    cl = c.CDLL('OpenCL.dll' if os.name == 'nt' else 'libOpenCL.so.1')
except OSError as problem:
    stop(str(problem))
P, I, U, L, N = c.c_void_p, c.c_int, c.c_uint, c.c_uint64, c.c_size_t
def f(name, result, *args):
    x = getattr(cl, name)
    x.restype, x.argtypes = result, args
    return x
def good(code, what):
    if code:
        stop('OpenCL error %d at: %s' % (code, what))
count, code, device = U(), I(), P()
drivers = f('clGetPlatformIDs', I, U, P, P)
error = drivers(0, None, c.byref(count))
if error or not count.value:
    stop('no OpenCL driver (%d)' % error)
platforms = (P * count.value)()
good(drivers(count.value, platforms, None), 'drivers')
for platform in platforms:
    if f('clGetDeviceIDs', I, P, L, U, P, P)(platform, 4, 1, c.byref(device), None) == 0 and device.value:
        break
else:
    stop('OpenCL finds no graphics card')
def about(what):
    text = c.create_string_buffer(300)
    f('clGetDeviceInfo', I, P, U, N, P, P)(device, what, 300, text, None)
    return text.value.decode(errors='replace').strip()
out.update(device=about(0x102B), driver=about(0x102D))
context = f('clCreateContext', P, P, U, P, P, P, P)(None, 1, c.byref(device), None, None, c.byref(code))
good(code.value, 'context')
queue = f('clCreateCommandQueue', P, P, P, L, P)(context, device, 0, c.byref(code))
good(code.value, 'queue')
source = c.c_char_p(b'''__kernel void work(__global uint* out, uint seed) {
  uint x = (uint)get_global_id(0) * 1664525u + seed;
  for (int i = 0; i < %d; i++) { x ^= x << 13; x ^= x >> 17; x ^= x << 5; x += 2654435769u; }
  out[get_global_id(0)] = x;
}''' % TURNS)
program = f('clCreateProgramWithSource', P, P, U, P, P, P)(context, 1, c.byref(source), None, c.byref(code))
good(code.value, 'program')
error = f('clBuildProgram', I, P, U, P, c.c_char_p, P, P)(program, 1, c.byref(device), None, None, None)
if error:
    notes = c.create_string_buffer(2000)
    f('clGetProgramBuildInfo', I, P, P, U, N, P, P)(program, device, 0x1183, 2000, notes, None)
    stop('the compute program does not compile (%d): %s' % (error, notes.value.decode(errors='replace')))
kernel = f('clCreateKernel', P, P, c.c_char_p, P)(program, b'work', c.byref(code))
good(code.value, 'kernel')
memory = P(f('clCreateBuffer', P, P, L, N, P, P)(context, 1, COUNT * 4, None, c.byref(code)))
good(code.value, 'memory')
give, start = f('clSetKernelArg', I, P, U, N, P), f('clEnqueueNDRangeKernel', I, P, P, U, P, P, P, U, P, P)
good(give(kernel, 0, c.sizeof(P), c.byref(memory)), 'memory')
runs, size = 0, N(COUNT)
def some(limit):
    global runs
    first, at = runs, time.perf_counter()
    while time.perf_counter() - at < limit:
        for _ in range(4):
            runs += 1
            good(give(kernel, 1, 4, c.byref(U(runs))), 'seed')
            good(start(queue, kernel, 1, None, c.byref(size), None, 0, None, None), 'start')
        good(f('clFinish', I, P)(queue), 'run')
    return (runs - first) / (time.perf_counter() - at)
some(0.5)
speeds = [round(some(1.0), 1) for _ in range(5)]
data = (U * COUNT)()
good(f('clEnqueueReadBuffer', I, P, P, U, N, N, P, U, P, P)(queue, memory, 1, 0, COUNT * 4, data, 0, None, None), 'result')
def want(n):
    v = (n * 1664525 + runs) & M
    for _ in range(TURNS):
        v ^= (v << 13) & M; v ^= v >> 17; v ^= (v << 5) & M; v = (v + 2654435769) & M
    return v
right = sum(data[n] == want(n) for n in (i * 16411 % COUNT for i in range(64)))
out.update(ok=right == 64, speed=max(speeds), speeds=speeds)
if right != 64:
    out['why'] = '%d of 64 numbers are right' % right
print(json.dumps(out))
`;

// Clearing only the stencil part of such a picture hangs this card when Ubuntu's own Mesa does it (28 Dec: 5 of 5).
const HANG = String.raw`# fc-smoke hang
import ctypes as c, time
P, I, U = c.c_void_p, c.c_int, c.c_uint
egl = c.CDLL('libEGL.so.1')
def e(name, result, *args):
    f = getattr(egl, name)
    f.restype, f.argtypes = result, args
    return f
def g(name, result, *args):
    return c.CFUNCTYPE(result, *args)(e('eglGetProcAddress', P, c.c_char_p)(name.encode()))
display = e('eglGetPlatformDisplay', P, U, P, P)(0x31DD, None, None)
e('eglInitialize', U, P, P, P)(display, None, None)
e('eglBindAPI', U, U)(0x30A2)
config, count = P(), I()
e('eglChooseConfig', U, P, P, P, I, P)(display, (I * 5)(0x3033, 0, 0x3040, 8, 0x3038), c.byref(config), 1, c.byref(count))
context = e('eglCreateContext', P, P, P, P, P)(display, config, None, (I * 7)(0x3098, 3, 0x30FB, 3, 0x30FD, 2, 0x3038))
e('eglMakeCurrent', U, P, P, P, P)(display, None, None, context)
textures, frame = (U * 2)(), U()
g('glGenTextures', None, I, P)(2, textures)
g('glGenFramebuffers', None, I, P)(1, c.byref(frame))
g('glBindFramebuffer', None, U, U)(0x8D40, frame.value)
for texture, kind, places in ((textures[0], 0x8058, [0x8CE0]), (textures[1], 0x8CAD, [0x8D00, 0x8D20])):
    g('glBindTexture', None, U, U)(0x0DE1, texture)
    g('glTexStorage2D', None, U, I, U, I, I)(0x0DE1, 1, kind, 64, 36)
    for place in places:
        g('glFramebufferTexture2D', None, U, U, U, U, I)(0x8D40, place, 0x0DE1, texture, 0)
print('picture 0x%x on %s' % (g('glCheckFramebufferStatus', U, U)(0x8D40), g('glGetString', c.c_char_p, U)(0x1F01)), flush=True)
g('glViewport', None, I, I, I, I)(0, 0, 64, 36)
g('glClearStencil', None, I)(85)
clear, finish, at = g('glClear', None, U), g('glFinish', None), time.time()
print('HANG NOW', flush=True)
clear(0x400)
finish()
print('back after %.1f s, OpenGL error %d' % (time.time() - at, g('glGetError', U)()), flush=True)
`;
const HANG_COMMAND = 'env $(grep -v -e LD_LIBRARY -e LIBVA /run/fc-gpu/env | grep . | xargs) LD_LIBRARY_PATH=/usr/lib/wsl/lib python3 -';

const DESKTOP = `/usr/local/bin/fc-desktop start 1280x720 || exit 1
export XDG_RUNTIME_DIR=/run/user/$(id -u)
export DBUS_SESSION_BUS_ADDRESS=unix:path=$XDG_RUNTIME_DIR/bus
eval "$(systemctl --user show-environment 2>/dev/null | grep -E '^(DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_SESSION_TYPE|XDG_CURRENT_DESKTOP)=' | sed 's/^/export /')"
fc-gpu glxinfo -B 2>&1
fc-gpu timeout 8 glxgears 2>&1 | grep FPS | tail -1`;

/**
 * A small program with normal rights that looks at Windows (tasklist and a new PowerShell can take a minute on a busy PC):
 *   processes, rights <files>: the accounts of virtual machines that may read these files
 *   screen: asks Windows' screen and graphics driver all the time, and says how long the answers take
 */
const LOOK = String.raw`using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Threading;

static class Look
{
    [DllImport("dwmapi.dll")]
    static extern int DwmFlush();
    [DllImport("d3d11.dll")]
    static extern int D3D11CreateDevice(IntPtr adapter, int driver, IntPtr software, uint flags, IntPtr levels, uint count,
        uint sdk, out IntPtr device, out int level, out IntPtr context);

    static readonly Stopwatch Clock = Stopwatch.StartNew();

    sealed class Watch
    {
        readonly string name;
        readonly int pause;
        readonly Func<int> call;
        readonly object gate = new object();
        long since = -1, longest;
        int good, bad, code;

        public Watch(string name, int pause, Func<int> call)
        {
            this.name = name;
            this.pause = pause;
            this.call = call;
            new Thread(Loop) { IsBackground = true }.Start();
        }

        void Loop()
        {
            for (;;)
            {
                lock (gate) since = Clock.ElapsedMilliseconds;
                int result = call();
                lock (gate)
                {
                    longest = Math.Max(longest, Clock.ElapsedMilliseconds - since);
                    since = -1;
                    if (result >= 0) good++; else { bad++; code = result; }
                }
                Thread.Sleep(pause);
            }
        }

        public string Report()
        {
            lock (gate)
            {
                long wait = Math.Max(longest, since < 0 ? 0 : Clock.ElapsedMilliseconds - since);
                longest = 0;
                return "\"" + name + "\":{\"good\":" + good + ",\"bad\":" + bad + ",\"code\":\"0x" + code.ToString("x8") + "\",\"ms\":" + wait + "}";
            }
        }
    }

    static int Card()
    {
        IntPtr device, context;
        int level;
        int result = D3D11CreateDevice(IntPtr.Zero, 1, IntPtr.Zero, 0, IntPtr.Zero, 0, 7, out device, out level, out context);
        if (context != IntPtr.Zero) Marshal.Release(context);
        if (device != IntPtr.Zero) Marshal.Release(device);
        return result;
    }

    static void Screen()
    {
        Watch screen = new Watch("screen", 100, DwmFlush), card = new Watch("card", 1000, Card);
        new Thread(delegate() { while (Console.In.Read() >= 0) { } Environment.Exit(0); }) { IsBackground = true }.Start();
        for (;;)
        {
            Console.WriteLine("{" + screen.Report() + "," + card.Report() + "}");
            Thread.Sleep(500);
        }
    }

    static void Rights(string[] args)
    {
        for (int i = 1; i < args.Length; i++)
            foreach (FileSystemAccessRule rule in File.GetAccessControl(args[i]).GetAccessRules(true, false, typeof(SecurityIdentifier)))
                if (rule.IdentityReference.Value.StartsWith("S-1-5-83-1-")) Console.WriteLine((i - 1) + " " + rule.IdentityReference.Value);
    }

    // icacls can't do this for a virtual machine that is gone: Windows does not know its account any more.
    static void Change(bool give, string file, SecurityIdentifier account)
    {
        FileSecurity rights = File.GetAccessControl(file, AccessControlSections.Access);
        if (give) rights.AddAccessRule(new FileSystemAccessRule(account, FileSystemRights.Read, AccessControlType.Allow));
        else rights.PurgeAccessRules(account);
        File.SetAccessControl(file, rights);
    }

    static void Main(string[] args)
    {
        if (args[0] == "screen") Screen();
        if (args[0] == "processes") foreach (Process p in Process.GetProcesses()) Console.WriteLine(p.ProcessName + "|" + p.Id + "|" + p.SessionId);
        if (args[0] == "rights") Rights(args);
        if (args[0] == "give" || args[0] == "take") Change(args[0] == "give", args[1], new SecurityIdentifier(args[2]));
    }
}
`;

// ---- Windows ----------------------------------------------------------------------------------------------------

// PowerShell also ends a text at the curly quotes, so those are doubled too.
const psText = (text) => `'${String(text).replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`;
const psArgs = (script) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];

async function powershell(script, timeoutMs = 120_000) {
  const { code, stdout, stderr } = await run(POWERSHELL, psArgs(`$ProgressPreference = 'SilentlyContinue'; $ErrorActionPreference = 'Stop'; ${script}`), { timeoutMs });
  if (code !== 0) throw new Error(`Windows PowerShell failed (${code}): ${oneLine(stderr || stdout)}`);
  return stdout;
}

async function look(...args) {
  const { code, stdout, stderr } = await run(live.look, args, { timeoutMs: 60_000 });
  if (code !== 0) throw new Error(`The look at Windows failed (${code}): ${oneLine(stderr || stdout)}`);
  return stdout.split(/\r?\n/).filter(Boolean);
}

async function processes() {
  return (await look('processes')).map((line) => line.split('|')).map(([name, pid, session]) => ({ name: name.toLowerCase(), pid: Number(pid), session: Number(session) }));
}

/** The process numbers of the programs with these names. Windows has one vmwp for every virtual machine. */
const pids = async (...names) => (await processes()).filter((p) => names.includes(p.name)).map((p) => p.pid);
const allGone = (mine, ms) => waitFor(async () => !(await pids('vmwp', 'fc-gpu-vm')).some((pid) => mine.includes(pid)), ms, 'The end')
  .then(() => true, () => false);

/** The rights that Windows gave to virtual machines: "<file number> <account>". */
const pcRights = (files) => look('rights', ...files);

async function build(source, exe) {
  const refs = ['System.Web.Extensions', 'System.ServiceProcess', 'System.Core'].map((name) => `/r:${name}.dll`);
  const { code, stdout } = await run(CSC, ['/nologo', '/warnaserror', '/target:exe', '/platform:x64', '/optimize+', ...refs, `/out:${exe}`, source], { timeoutMs: 180_000 });
  if (code !== 0 || !fs.existsSync(exe)) throw new Refuse(`${path.basename(source)} can't be built: ${oneLine(stdout)}`);
  return exe;
}

/** Reads what the screen check says about Windows' own screen and card. */
class ScreenWatch {
  constructor() {
    this.last = null;
    this.longest = { screen: 0, card: 0 };
    this.child = spawn(live.look, ['screen'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    this.child.on('error', (e) => log(`screen check: ${e.message}`));
    this.child.stdin.on('error', () => {});
    let rest = '';
    this.child.stdout.on('data', (data) => {
      const lines = (rest + data).split(/\r?\n/);
      rest = lines.pop();
      for (const line of lines) {
        this.last = JSON.parse(line);
        for (const part of ['screen', 'card']) this.longest[part] = Math.max(this.longest[part], this.last[part].ms);
      }
    });
  }

  /** True when Windows' screen and card both answer new questions within this time. */
  async answers(ms) {
    const from = this.last;
    const more = (part) => this.last && this.last[part].good > (from ? from[part].good : 0) + 1;
    return waitFor(() => more('screen') && more('card'), ms, 'The screen').then(() => true, () => false);
  }

  forget() {
    this.longest = { screen: 0, card: 0 };
  }

  async close() {
    const gone = new Promise((resolve) => { this.child.once('exit', resolve); });
    if (this.child.exitCode !== null) return;
    this.child.stdin.end();
    await Promise.race([gone, sleep(5000).then(() => this.child.kill())]);
  }
}

// ---- the helper with administrator rights -----------------------------------------------------------------------

/** Everything that must be gone at the end. `mine`: the processes of the PCs. */
const live = { work: null, look: null, pipe: null, ask: null, mine: [], pc: null, screen: null, rights: null, ending: false, cleaning: null };

function swap(text, from, to) {
  const parts = text.split(from);
  if (parts.length !== 2) throw new Refuse(`gpu-service.js starts its helper in another way now, so this test must be changed too: ${from}`);
  return parts.join(to);
}

/**
 * What runs after the Yes: the same way as the app's own setup (a checked copy in a folder that only administrators can
 * change), but it waits for the helper, and tells it to end when this test is gone.
 */
function adminText({ exe, args, pipe, folder }) {
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(exe)).digest('hex');
  const quit = `try { $pipe = [IO.Pipes.NamedPipeClientStream]::new('.', ${psText(pipe)}, [IO.Pipes.PipeDirection]::InOut); $pipe.Connect(60000); `
    + "$ask = [Text.Encoding]::ASCII.GetBytes('{~id~:1,~op~:~quit~}'.Replace('~', [string][char]34) + [char]10); "
    + '$pipe.Write($ask, 0, $ask.Length); $pipe.Flush(); [void]$pipe.ReadByte() } catch { }';
  let text = gpuService.adminScript(exe, sha256, args);
  text = swap(text, "[Environment]::GetFolderPath('ProgramFiles') + '\\FastCompute GPU setup'", folder);
  text = swap(text, '$p.WaitForExit();', `while (-not $p.WaitForExit(500)) { if ($test.HasExited) { ${quit}; `
    + 'if (-not $p.WaitForExit(20000)) { $p.Kill(); $p.WaitForExit() }; break } };');
  return `$test = [Diagnostics.Process]::GetProcessById(${process.pid}); [void]$test.Handle; `
    + `if ($test.ProcessName -ne ${psText(path.parse(process.execPath).name)}) { exit 1 }; ${text}`;
}

/** Asks for the one Yes. It says "started" after the Yes, and ends together with the helper. */
function askText(admin, { elevate, window, sayNo, hang }) {
  const parameters = `-NoProfile -NonInteractive -Command "${admin}"`;
  if (parameters.length > 2000) throw new Refuse(`The text for the administrator part is too long for Windows (${parameters.length}).`);
  const show = `
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  Add-Type -Namespace Fc -Name Win -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int how);'
  [Windows.Forms.Application]::EnableVisualStyles()
  $form = New-Object Windows.Forms.Form
  $form.Text = 'FastCompute graphics test'
  $form.Font = New-Object Drawing.Font 'Segoe UI', 11
  $form.ClientSize = New-Object Drawing.Size 430, 190
  $form.StartPosition = 'CenterScreen'
  $form.FormBorderStyle = 'FixedDialog'
  $form.MaximizeBox = $false
  $form.TopMost = $true
  $label = New-Object Windows.Forms.Label
  $label.Text = "1. Click Start.\`n2. Windows asks if this is OK. Click Yes.${hang ? '\`n3. The screen can freeze for some seconds. That is OK.' : ''}"
  $label.SetBounds(30, 30, 370, 70)
  $button = New-Object Windows.Forms.Button
  $button.Text = 'Start'
  $button.SetBounds(145, 120, 140, 44)
  $button.Add_Click({
    $button.Enabled = $false
    $label.Text = 'Now click Yes in the Windows box.'
    $form.Refresh()
    $go.ErrorDialogParentHandle = $form.Handle
    try { $script:p = [Diagnostics.Process]::Start($go) } catch { $script:problem = $_ }
    $form.Close()
  })
  $form.Controls.AddRange(@($label, $button))
  $form.AcceptButton = $button
  $form.Add_Shown({ [void][Fc.Win]::ShowWindow($form.Handle, 5); $form.Activate() })
  $timer = New-Object Windows.Forms.Timer
  $timer.Interval = ${elevate ? 3_600_000 : 1000}
  $timer.Add_Tick({ $timer.Stop(); ${elevate ? '$form.Close()' : '$button.PerformClick()'} })
  $timer.Start()
  [void]$form.ShowDialog()
  if ($problem) { throw $problem }
  if (-not $p) { exit 1223 }`;
  return `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  $p = $null; $problem = $null
  $go = [Diagnostics.ProcessStartInfo]::new(${psText(POWERSHELL)}, ${psText(parameters)})
  $go.UseShellExecute = $true
  $go.WindowStyle = 'Hidden'
  ${elevate ? "$go.Verb = 'runas'" : ''}
  ${sayNo ? 'throw (New-Object ComponentModel.Win32Exception 1223)' : ''}
  ${window ? show : '$p = [Diagnostics.Process]::Start($go)'}
  [Console]::WriteLine('started')
  $p.WaitForExit()
  exit $p.ExitCode
} catch {
  $cause = $_.Exception.GetBaseException()
  if ($cause.NativeErrorCode -eq 1223 -or $cause.Message.Contains((New-Object ComponentModel.Win32Exception 1223).Message)) { exit 1223 }
  [Console]::Error.WriteLine($cause.Message)
  exit 1
}`;
}

function askWindows(script) {
  const child = spawn(POWERSHELL, psArgs(script), { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const ask = { child, yes: false, code: null, why: '' };
  child.stdout.on('data', (data) => { if (String(data).includes('started')) ask.yes = true; });
  child.stderr.on('data', (data) => { ask.why += data; });
  child.on('error', (e) => { ask.why = e.message; ask.code = 1; });
  child.on('close', (code) => { ask.code = code === null ? 1 : code; });
  return ask;
}

/** One question to the helper on its own connection. */
async function askHelper(op, ms = 60_000) {
  const helper = new GpuVmHelper({ pipe: live.pipe, log: (text) => log(text) });
  try {
    await helper.connect();
    return await helper.request(op, {}, ms);
  } finally {
    helper.close();
  }
}

async function startHelper({ exe, args, folder, elevate, window, sayNo, hang }) {
  const script = askText(adminText({ exe, args, pipe: live.pipe, folder }), { elevate, window, sayNo, hang });
  if (window) say('A small window with a Start button is on the screen now. Click Start, then Yes.');
  else say('Windows asks now if this is OK (it can also blink in the task bar). Please click Yes.');
  const ask = live.ask = askWindows(script);
  const ended = () => {
    if (ask.code === 1223) return new Refuse('Windows got no Yes, so nothing was tested. Nothing was changed.');
    return new Refuse(`The helper did not start (${ask.code}). ${oneLine(ask.why)}`.trim());
  };
  await waitFor(() => ask.yes || ask.code !== null, 75 * 60_000, 'The answer');
  if (!ask.yes) throw ended();
  return waitFor(async () => {
    if (ask.code !== null) throw ended();
    return askHelper('hello').catch((e) => { if (e.code === 'helper-missing') return null; throw e; });
  }, 5 * 60_000, 'The start of the helper');
}

/** The helper tells every step it does: all of that goes into the log. */
const told = [];
function listenToHelper() {
  const { request, _onLine: onLine } = GpuVmHelper.prototype;
  GpuVmHelper.prototype.request = function (op, fields, ms) {
    return request.call(this, op, op === 'hello' ? { ...fields, log: true } : fields, ms);
  };
  GpuVmHelper.prototype._onLine = function (line) {
    let message = null;
    try {
      message = JSON.parse(line);
    } catch {}
    if (message && message.event === 'log') {
      told.push({ at: Date.now(), text: String(message.text) });
      log(`helper: ${message.text}`);
    }
    return onLine.call(this, line);
  };
}

// ---- one round --------------------------------------------------------------------------------------------------

const keys = { renter: null, fcnet: null };
const reason = (e) => oneLine([e.message, e.detail].filter(Boolean).join(': '));
const save = (name, text) => fs.writeFileSync(path.join(path.dirname(logFile), name), text);

function parse(text) {
  for (const part of [text, text.trim().split('\n').pop()]) {
    try {
      const said = JSON.parse(part);
      if (said && typeof said === 'object') return said;
    } catch {}
  }
  return null;
}

/** A connection to the PC, like the renter's. */
class Ssh {
  static async open(port) {
    const { Client } = require('ssh2');
    for (let left = 5; ; left--) {
      const conn = new Client();
      try {
        await new Promise((resolve, reject) => {
          conn.on('ready', resolve).on('error', reject).on('close', () => reject(new Error('The connection was closed')));
          conn.connect({ host: '127.0.0.1', port, username: 'fc', privateKey: keys.renter.private, readyTimeout: 20_000 });
        });
        return Object.assign(new Ssh(), { conn });
      } catch (e) {
        conn.end();
        if (!left) throw e;
        await sleep(1500);
      }
    }
  }

  /** Resolves to { code, out, why }: also when the command fails, takes too long, or the PC is gone. */
  run(command, { input = '', timeoutMs = 60_000, onText = () => {} } = {}) {
    return new Promise((resolve) => {
      let out = '';
      let err = '';
      let over = false;
      const done = (code, why = '') => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        this.conn.off('close', closed);
        log(`$ ${oneLine(command, 90)} -> ${code}${why ? ` (${why})` : ''}\n${`${out}\n${err}`.trim()}`);
        resolve({ code, out, why: oneLine(why || err || out) || `it ended with ${code}` });
      };
      const closed = () => done(null, 'the connection was closed');
      this.conn.exec(command, (e, stream) => {
        if (e) return done(null, e.message);
        stream.on('data', (data) => { out += data; onText(out); });
        stream.stderr.on('data', (data) => { err += data; });
        stream.on('error', () => {});
        stream.on('close', (code) => done(code ?? null));
        stream.end(input);
      });
      const timer = setTimeout(() => done(null, `no answer in ${seconds(timeoutMs)}`), timeoutMs);
      this.conn.on('close', closed);
    });
  }

  close() {
    this.conn.end();
  }
}

/** Runs a test program on the card. When it is much slower than in the first round, once more: this PC may have been busy. */
async function measure(ssh, program, before) {
  let best = null;
  for (let turn = 1; turn <= 2; turn++) {
    const { out, why } = await ssh.run('fc-gpu python3 -', { input: program, timeoutMs: 90_000 });
    const said = parse(out) || { ok: false, why };
    if (!best || (said.ok && said.speed > best.speed)) best = said;
    if (!said.ok || !before || said.speed >= before * SIMILAR) break;
    if (turn === 1) await sleep(5000);
  }
  return best;
}

function newPc(name, without, settings) {
  if (live.ending) throw new Error('The test was stopped');
  const config = path.join(live.work, 'config.json');
  writeJson(config, { hcsGpuPipe: live.pipe, hcsGpuHelper: settings.exe, hcsGpuImage: settings.image, hcsGpuWithout: without });
  const set = readJson(config);
  const pc = new HcsPC({
    id: `card-smoke-${name}`,
    dir: path.join(live.work, `pc-${name}`),
    ...PC,
    renterKey: keys.renter.public,
    fcnetKey: keys.fcnet.public,
    bootTimeoutMs: 120_000,
    runningFile: path.join(live.work, 'running.json'),
    log: (text) => log(text),
    without: set.hcsGpuWithout,
    image: set.hcsGpuImage,
    helper: { pipe: set.hcsGpuPipe, exe: set.hcsGpuHelper, args: settings.args },
  });
  live.pc = pc;
  return pc;
}

const helperGone = () => live.ask.code !== null;

/** Starts a PC and notes its processes: the relay for SSH, and Windows' own one. */
async function startPc(pc) {
  const before = await pids('vmwp');
  try {
    await pc.start();
  } finally {
    const now = await pids('vmwp').catch(() => []);
    live.mine.push(pc.pid, ...now.filter((pid) => !before.includes(pid)));
  }
}

/** Is the card there for programs in this PC? */
async function cardReady(ssh) {
  const { out, why } = await ssh.run('/usr/local/sbin/fc-gpu-mount --wait 240 >/dev/null 2>&1; cat /run/fc-gpu.json', { timeoutMs: 260_000 });
  const said = parse(out) || { why };
  return { ok: said.state === 'ready', detail: said.state === 'ready' ? '' : oneLine(said.error || said.why || out) };
}

/**
 * Starts a new PC, tries everything a renter does with the card, and stops it.
 * @returns {{ facts: Map<string, { ok, detail, value?, speed? }>, hung: boolean, broken: string }}   broken: it says nothing about the doors
 */
async function play(name, turn, settings, plain) {
  const without = ROUNDS[name];
  const title = turn > 1 ? `${name}, try ${turn}` : name;
  const file = turn > 1 ? `${name}-${turn}` : name;
  const result = { facts: new Map(), hung: false, broken: '' };
  const fact = (what, ok, detail = '', more = {}) => {
    result.facts.set(what, { ok, detail, ...more });
    check(`${title}: ${what}`, ok, detail);
  };
  const rate = (what, said, unit) => {
    const before = plain?.facts.get(what)?.speed;
    const share = before ? `, ${Math.round((said.speed / before) * 100)}% of the first round` : '';
    const same = !before || said.speed >= before * SIMILAR;
    fact(what, said.ok && same, said.ok ? `${said.renderer || said.device}: ${said.speed} ${unit} per second${share}` : said.why,
      { value: said.renderer || said.device, speed: said.speed });
  };
  step(`${title}: ${without.length ? `without ${without.map((door) => DOORS[door]).join(' and ')}` : 'a graphics PC as today'}`);
  const pc = newPc(file, without, settings);
  let ssh = null;
  let doing = 'Ubuntu starts';
  try {
    const at = Date.now();
    await startPc(pc);
    fact(doing, true, seconds(Date.now() - at));

    doing = 'the card is ready';
    ssh = await Ssh.open(pc.sshPort);
    const ready = await cardReady(ssh);
    fact(doing, ready.ok, ready.detail || seconds(Date.now() - at));
    if (settings.fault === 'crash') process.kill(process.pid);

    const asked = told.filter((line) => line.at >= at && /^(document|change) /.test(line.text)).map((line) => line.text).join('\n');
    const kernel = (await ssh.run('cat /proc/cmdline')).out;
    const serialLog = path.join(pc.dir, 'serial.log');
    const open = {
      vendor: !/"AllowVendorExtension":\s*false/.test(asked),
      serial: /ttyS/.test(kernel) || /"ComPorts"/.test(asked) || (fs.existsSync(serialLog) && fs.statSync(serialLog).size > 0),
    };
    const wrong = Object.keys(DOORS).filter((door) => open[door] === without.includes(door));
    if (!check(`${title}: the doors are ${without.length ? 'really closed' : 'open'}`, asked && kernel && !wrong.length, wrong.length ? `not ${wrong.join(', ')}` : '')) {
      result.broken = 'the switch did not work';
    }

    doing = 'the private disk opens';
    const unlock = await ssh.run('sudo -n /usr/local/sbin/fc-unlock', { input: `${crypto.randomBytes(12).toString('hex')}\n`, timeoutMs: 180_000 });
    fact(doing, unlock.code === 0, unlock.code === 0 ? '' : unlock.why);

    doing = 'the card report';
    const report = await ssh.run('fc-gpu-report', { timeoutMs: 120_000 });
    save(`${file}-fc-gpu-report.json`, report.out);
    const said = parse(report.out);
    const names = (list) => (Array.isArray(list) ? list : []).map((one) => (typeof one === 'string' ? one : one?.name || JSON.stringify(one)))
      .filter((one) => !/llvmpipe|swrast|pocl/i.test(one)).join(', ');
    for (const [what, value] of [['OpenGL', names([said?.opengl?.renderer].filter(Boolean))], ['Vulkan', names(said?.vulkan)], ['OpenCL', names(said?.opencl)]]) {
      fact(`${what} finds the card`, !!value, value || oneLine(said ? said.errors?.[what.toLowerCase()] || 'found nothing' : report.why), { value });
    }

    doing = '3D program';
    rate(doing, await measure(ssh, DRAW, plain?.facts.get(doing)?.speed), 'pictures');
    doing = 'compute program';
    rate(doing, await measure(ssh, COMPUTE, plain?.facts.get(doing)?.speed), 'runs');

    doing = 'the desktop';
    const desktop = await ssh.run(DESKTOP, { timeoutMs: 200_000 });
    save(`${file}-glxinfo.txt`, desktop.out);
    const renderer = /OpenGL renderer string:\s*(.+)/.exec(desktop.out)?.[1].trim() || '';
    fact(doing, names([renderer]) !== '', renderer || desktop.why, { value: renderer });
    const gears = Number(/([\d.]+) FPS/.exec(desktop.out)?.[1] || 0);
    fact('glxgears on the desktop', gears > 0, `${gears} pictures per second`);
    await ssh.run('sudo -n dmesg | grep -i dxg | tail -20');

    doing = 'Stop';
    const stopAt = Date.now();
    await pc.stop({ timeoutMs: STOP_MS });
    fact(doing, pc.lastStopGraceful === true, `${pc.lastStopGraceful ? 'cleanly, ' : 'Windows had to end it, '}${seconds(Date.now() - stopAt)}`);
  } catch (e) {
    fact(doing, false, reason(e));
  } finally {
    ssh?.close();
    result.hung = pc.hung === true;
    await tidy(`${title}: its files are deleted`, () => pc.destroy());
    live.pc = null;
  }
  if (result.hung) result.broken = 'the card hung';
  else if (helperGone()) result.broken = 'the helper ended by itself';
  if (result.broken) say(`      ${result.broken}`);
  const gone = await allGone(live.mine, 10_000);
  const files = fs.existsSync(pc.dir);
  check(`${title}: nothing is left`, gone && !files, [...(gone ? [] : ['a process still runs']), ...(files ? ['its folder is still there'] : [])].join(', '));
  return result;
}

// ---- what the rounds mean ---------------------------------------------------------------------------------------

const BASICS = ['Ubuntu starts', 'the card is ready', 'OpenGL finds the card', '3D program'];
const works = (result) => !!result && !result.broken && BASICS.every((what) => result.facts.get(what)?.ok);
const why = (result) => [...(result.broken ? [result.broken] : []), ...result.bad].join('; ');

/** What did not work, or for a round with closed doors: what worked in the first round and does not any more. */
function trouble(result, first) {
  const bad = [];
  for (const [what, before] of (first || result).facts) {
    const now = result.facts.get(what);
    if (!now) return [...bad, 'the rest was not reached'];
    if (first && !before.ok) continue;
    if (!now.ok) bad.push(`${what}: ${now.detail || 'does not work'}`);
    else if (before.value && now.value !== before.value) bad.push(`${what}: "${now.value}" and not "${before.value}"`);
  }
  return bad;
}

/** Every round gets a second try with a new PC, but never after a hang of the card. */
async function playRounds(names, settings) {
  const rounds = {};
  let first = null;
  for (const name of names) {
    const tries = rounds[name] = [];
    for (let turn = 1; turn <= 2; turn++) {
      const result = await play(name, turn, settings, first);
      result.bad = trouble(result, first);
      tries.push(result);
      if (!why(result) || result.hung || helperGone()) break;
      if (turn === 1) say(`\nThis round had trouble (${why(result)}). It gets a second try with a new PC.`);
    }
    const last = tries.at(-1);
    if (last.hung || helperGone()) {
      say(`\nThe other rounds are left out: ${last.broken}.`);
      break;
    }
    if (name === 'plain') {
      first = last;
      if (!works(first)) {
        say('\nThe other rounds are left out: a graphics PC as today does not work here.');
        break;
      }
    }
  }
  return rounds;
}

function verdict(door, rounds) {
  if (!works(rounds.plain?.at(-1))) return 'not known (a graphics PC as today did not work)';
  const both = rounds.both?.at(-1);
  const tries = rounds[door];
  if (!tries) return both && !why(both) ? 'can be closed (tried only together with the other one)' : 'not known (this round did not run)';
  const last = tries.at(-1);
  if (last.broken) return `not known (${last.broken})`;
  if (last.bad.length) return `must stay (${last.bad.join('; ')})`;
  return tries.length > 1 ? `can be closed, but only the second of 2 tries was good (first: ${why(tries[0])})` : 'can be closed';
}

function tellVerdict(rounds) {
  const said = Object.keys(DOORS).map((door) => [door, verdict(door, rounds)]);
  for (const [door, text] of said) say(`${door}: ${text}`);
  const both = rounds.both?.at(-1);
  if (both && why(both) && said.every(([, text]) => text.startsWith('can be closed'))) say(`both together: must not be closed at the same time (${why(both)})`);
}

// ---- Stop while the card hangs ----------------------------------------------------------------------------------

/** Windows writes some hangs of the card into its own log. */
async function hangsInWindowsLog(since) {
  const out = await powershell(`try { @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; ProviderName = 'Windows Error Reporting'; StartTime = [DateTimeOffset]::FromUnixTimeMilliseconds(${since}).LocalDateTime } |
    Where-Object { $_.Message -match 'LiveKernelEvent' -and $_.Message -match 'P1: 1(41|17|16)\\s' }).Count } catch { 0 }`);
  return Number(out.trim()) || 0;
}

/** @returns {Promise<string>}   one line about how it went */
async function playHang(settings) {
  step('Stop while the card hangs');
  say('WARNING: in about half a minute the screen can freeze or go black for some seconds. That is the test. Please wait and press nothing.');
  const notes = path.join(BASE, 'last-hang.json');
  const wait = (readJson(notes, {}).at || 0) + HANG_PAUSE_MS - Date.now();
  if (wait > 0 && wait <= HANG_PAUSE_MS) {
    say(`The last hang was a moment ago. First a pause of ${seconds(wait)}.`);
    await sleep(wait);
  }
  const screen = live.screen = new ScreenWatch();
  const fine = await screen.answers(20_000);
  if (!settings.pretend && !check("hang: Windows' screen and card answer before it", fine, fine ? '' : 'so the card was not hung')) return 'not tried';

  const pc = newPc('hang', [], settings);
  let ssh = null;
  let hangAt = 0;
  try {
    await startPc(pc);
    ssh = await Ssh.open(pc.sshPort);
    const ready = await cardReady(ssh);
    if (!check('hang: the card is ready', ready.ok, ready.detail)) return 'not tried';
    const before = await measure(ssh, DRAW);
    if (!check('hang: the 3D program works before it', before.ok, before.ok ? `${before.speed} pictures per second` : before.why)) return 'not tried';

    screen.forget();
    writeJson(notes, { at: Date.now() });
    let over = false;
    const end = () => { over = true; };
    ssh.run(HANG_COMMAND, { input: HANG, timeoutMs: 120_000, onText: (text) => { if (!hangAt && text.includes('HANG NOW')) hangAt = Date.now(); } }).then(end, end);
    await waitFor(() => hangAt || over, 30_000, 'The start of the hang');
    if (!check('hang: the hang program starts', hangAt > 0)) return 'not tried';
    say('      The card should hang now.');
    await sleep(1000);

    const pressed = Date.now();
    const already = pc.state !== 'running';
    say('      Stop is pressed.');
    await pc.stop({ timeoutMs: STOP_MS });
    const ended = Date.now() - pressed;
    const gone = await whenGone({ pipe: live.pipe, maxMs: GONE_MS }) && await allGone(live.mine, GONE_MS);
    const all = seconds(Date.now() - pressed);
    const how = pc.hung ? 'the guard ended it because of the hang' : pc.lastStopGraceful ? 'Ubuntu ended by itself' : 'Windows had to end it';
    const line = gone ? `${already ? 'it was gone before Stop' : `ended after ${seconds(ended)}`}, all gone after ${all}: ${how}`
      : helperGone() ? 'not known, because the helper ended by itself' : `the PC was NOT gone after ${all}`;
    check('hang: the PC is gone after Stop', gone && ended <= GONE_MS, line);
    const again = await screen.answers(60_000);
    const waits = `the longest wait: screen ${seconds(screen.longest.screen)}, card ${seconds(screen.longest.card)}`;
    if (!settings.pretend) check("hang: Windows' screen and card answer again", again, waits);

    const resets = told.filter(({ at, text }) => at >= hangAt && /^(reset|whole card) /.test(text)).length;
    let logged = 0;
    for (let left = 4; !resets && !logged && !settings.pretend && left > 0; left--) {
      await sleep(5000);
      logged = await hangsInWindowsLog(hangAt);
    }
    const real = check('hang: the card really hung', resets > 0 || logged > 0, resets ? `Windows sent ${resets} messages about it` : logged ? "it is in Windows' log" : 'Windows noticed nothing');
    if (!gone) return `${line}; ${waits}`;
    ssh.close();
    await pc.destroy();

    const next = newPc('after-hang', [], settings);
    await startPc(next);
    ssh = await Ssh.open(next.sshPort);
    await cardReady(ssh);
    const after = await measure(ssh, DRAW, before.speed);
    check('hang: a new PC can use the card', after.ok && after.renderer === before.renderer && after.speed >= before.speed * SIMILAR,
      after.ok ? `${after.speed} pictures per second, ${before.speed} before` : after.why);
    await next.stop({ timeoutMs: STOP_MS });
    return real ? `${line}; ${waits}` : 'not known, because the card did not hang';
  } catch (e) {
    check('hang: it goes to the end', false, reason(e));
    return `not known (${reason(e)})`;
  } finally {
    ssh?.close();
    for (const one of new Set([live.pc, pc])) await tidy('hang: the files of the PC are deleted', () => one?.destroy());
    live.pc = null;
  }
}

// ---- cleaning up ------------------------------------------------------------------------------------------------

async function tidy(what, fn) {
  try {
    await fn();
  } catch (e) {
    check(what, false, reason(e));
  }
}

/** Takes everything back, also after a failure or Ctrl+C. The order matters: PCs, helper, rights, files. */
function cleanUp(settings) {
  live.cleaning ??= (async () => {
    step('Cleaning up');
    const { ask } = live;
    await tidy('the last PC is gone', async () => { await live.pc?.destroy(); });
    if (ask && !ask.yes) {
      if (ask.code === null) ask.child.kill();
    } else if (ask) {
      const crashed = helperGone();
      if (!crashed) await tidy('the helper takes the order to end', () => askHelper('quit', 90_000));
      await waitFor(helperGone, 90_000, 'The end of the helper').catch(() => {});
      check('the helper has ended by itself', !crashed && ask.code === 0, crashed ? `it was gone too early (${ask.code})` : ask.code === null ? 'it still runs' : '');
      check('its folder is gone', !fs.existsSync(settings.adminFolder), settings.adminFolder);
    }
    await tidy('the screen check has ended', async () => { await live.screen?.close(); });
    if (live.rights) {
      await tidy('the rights of the GPU image', async () => {
        const left = (await pcRights(settings.files)).filter((right) => !live.rights.includes(right));
        check('no PC has rights to the GPU image any more', !left.length, left.length ? `left over: ${left.length}. They are taken back now` : '');
        for (const right of left) {
          const [file, account] = right.split(' ');
          await look('take', settings.files[file], account);
        }
        if (left.length) check('those rights are taken back', !(await pcRights(settings.files)).some((right) => !live.rights.includes(right)));
      });
    }
    if (live.mine.length) check('no PC of this test runs any more', await allGone(live.mine, 20_000));
    if (live.work) {
      await tidy('the test files', async () => fs.rmSync(live.work, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
      check('the test files are deleted', !fs.existsSync(live.work));
    }
  })();
  return live.cleaning;
}

/** What a test that crashed could not delete. */
function deleteOldWork() {
  for (const name of fs.existsSync(BASE) ? fs.readdirSync(BASE) : []) {
    const pid = Number(/^work-(\d+)$/.exec(name)?.[1]);
    if (!pid) continue;
    try {
      process.kill(pid, 0);
      continue; // that test still runs
    } catch {}
    try {
      fs.rmSync(path.join(BASE, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {} // the next test tries it again
  }
}

// ---- the whole test ---------------------------------------------------------------------------------------------

/** Why the test can't start now, in one plain line ('' when it can). */
function whyNot({ image, ramGb, diskGb, list }) {
  const missing = [SOURCE, CSC, POWERSHELL].find((file) => !fs.existsSync(file));
  if (missing) return `A needed file is missing: ${missing}`;
  const part = IMAGE_FILES.find((name) => !fs.existsSync(path.join(image, name)));
  if (part) return `The GPU image is not there: ${path.join(image, part)}`;
  if (list.some((p) => /^qemu-system-x86_64w?$/.test(p.name))) return 'A PC of FastCompute (QEMU) runs here now. Please stop it first.';
  // The installed helper is a service (session 0). Outside of it the helper only runs beside a graphics PC.
  if (list.some((p) => p.name === 'fc-gpu-vm' && p.session !== 0)) return 'A graphics PC of FastCompute runs here now. Please stop it first.';
  if (ramGb < FREE_RAM_GB) return `Only ${ramGb.toFixed(1)} GB of memory is free. This test needs about 8 GB. Please close some programs.`;
  if (diskGb < FREE_DISK_GB) return `Only ${diskGb.toFixed(1)} GB of disk space is free. This test needs ${FREE_DISK_GB} GB.`;
  return '';
}

function readOptions(argv) {
  const known = { rounds: true, image: true, fault: true, hang: false, window: false, pretend: false };
  const said = {};
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i].replace(/^--/, '');
    if (!argv[i].startsWith('--') || !Object.hasOwn(known, name)) throw new Refuse(`Unknown word: ${argv[i]}. Known are ${Object.keys(known).map((k) => `--${k}`).join(' ')}.`);
    said[name] = known[name] ? argv[++i] : true;
    if (said[name] === undefined) throw new Refuse(`Something is missing after --${name}.`);
  }
  const wanted = said.rounds ? said.rounds.split(',').map((name) => name.trim()) : said.hang ? [] : Object.keys(ROUNDS);
  const wrong = wanted.find((name) => !Object.hasOwn(ROUNDS, name));
  if (wrong !== undefined) throw new Refuse(`There is no round "${wrong}". The rounds are ${Object.keys(ROUNDS).join(', ')}.`);
  if (said.fault && (!said.pretend || !Object.hasOwn(FAULTS, said.fault))) {
    throw new Refuse(`--fault works only with --pretend: ${Object.entries(FAULTS).map(([name, text]) => `${name} (${text})`).join(', ')}.`);
  }
  // The other rounds are compared with a PC as today.
  const rounds = wanted.length ? Object.keys(ROUNDS).filter((name) => name === 'plain' || wanted.includes(name)) : [];
  return { ...said, rounds, image: path.resolve(said.image || IMAGE) };
}

function openLog(pretend) {
  const stamp = localTime().slice(0, 19).replace('T', '_').replace(/:/g, '-');
  const folder = path.join(BASE, `${stamp}${pretend ? '-pretend' : ''}`);
  fs.mkdirSync(folder, { recursive: true });
  logFile = path.join(folder, 'log.txt');
}

/** Builds and checks everything that is needed before Windows is asked. */
async function prepare(options) {
  const { pretend } = options;
  live.work = path.join(BASE, `work-${process.pid}`);
  fs.mkdirSync(live.work, { recursive: true });
  const disk = fs.statfsSync(live.work);
  const now = { image: options.image, ramGb: os.freemem() / 1024 ** 3, diskGb: (disk.bavail * disk.bsize) / 1024 ** 3, list: [] };
  const refuse = (text) => {
    if (text && !pretend) throw new Refuse(text);
    return text;
  };
  let no = refuse(whyNot(now));
  const source = path.join(live.work, 'look.cs');
  fs.writeFileSync(source, LOOK);
  live.look = await build(source, path.join(live.work, 'look.exe'));
  for (let left = 2; !no; left--) {
    const text = whyNot({ ...now, list: await processes() });
    if (!text) break;
    if (!left) no = refuse(text);
    else await sleep(1500); // the app asks its helper something for a moment now and then
  }
  say(`${pretend ? 'PRETEND: no administrator rights, no real PC, no card. ' : ''}The log: ${logFile}`);
  if (no) say(`(The real test would not start now: ${no})`);

  step('Building the helper');
  const exe = await build(SOURCE, path.join(live.work, 'fc-gpu-vm.exe'));
  const probe = parse((await run(exe, ['probe'], { timeoutMs: 60_000 })).stdout) || {};
  const usable = gpuService.usable(probe);
  if (!usable && !pretend) throw new Refuse(`This PC can't lend its graphics card: ${oneLine(probe.detail || probe.error || JSON.stringify(probe))}`);
  say(`      version ${gpuService.HELPER_VERSION}, ${fs.statSync(exe).size} bytes. ${(probe.gpus || []).map((g) => g.name).join(', ') || 'No card found'}`);
  const settings = { pretend, exe, args: [], image: options.image, adminFolder: path.join(process.env.ProgramFiles || 'C:\\Program Files', ADMIN_FOLDER) };
  if (pretend) Object.assign(settings, pretendSettings(options.fault || ''));
  settings.files = IMAGE_FILES.slice(1).map((name) => path.join(settings.image, name));

  for (const name of Object.keys(keys)) keys[name] = newSshKey(`card-smoke-${name}`);
  live.pipe = `fc-gpu-card-smoke-${crypto.randomBytes(4).toString('hex')}`;
  live.rights = await pcRights(settings.files);
  if (live.rights.length) log(`rights that were there before: ${live.rights.join(', ')}`);
  return settings;
}

async function main() {
  let settings = null;
  let rounds = null;
  let hang = '';
  let code = 1;
  const finish = async () => {
    if (settings || live.work) await cleanUp(settings || {});
  };
  const stopNow = (text) => {
    if (live.ending) return;
    live.ending = true;
    failures.push(text);
    say(`\n${text}`);
    finish().finally(() => {
      say(`Everything is written down in ${logFile}`);
      process.exit(1);
    });
  };
  try {
    const options = readOptions(process.argv.slice(2));
    fs.mkdirSync(BASE, { recursive: true });
    deleteOldWork();
    openLog(options.pretend);
    for (const signal of ['SIGINT', 'SIGBREAK', 'SIGHUP']) process.on(signal, () => stopNow('The test was stopped.'));
    listenToHelper();
    settings = await prepare(options);

    step('Starting the helper with administrator rights');
    const elevate = !options.pretend;
    const hello = await startHelper({
      exe: settings.start || settings.exe,
      args: `${settings.startArgs || ''}serve --pipe ${live.pipe} --sid ${await gpuService.userSid()}`,
      folder: settings.folderText || `[Environment]::GetFolderPath('ProgramFiles') + '\\${ADMIN_FOLDER}'`,
      elevate,
      window: options.window || (elevate && !process.stdout.isTTY),
      sayNo: options.fault === 'no',
      hang: options.hang,
    });
    setTimeout(() => stopNow(`The test took longer than ${LIMIT_MIN} minutes.`), LIMIT_MIN * 60_000).unref();
    if (check('the helper runs with administrator rights', hello.elevated === true, `version ${hello.version}, Windows ${hello.build}, ${(hello.gpus || []).map((g) => g.name).join(', ')}`)) {
      if (options.rounds.length) rounds = await playRounds(options.rounds, settings);
      const tired = helperGone() || Object.values(rounds || {}).some((tries) => tries.at(-1).hung);
      if (options.hang) hang = tired ? 'not tried, because of the trouble before' : await playHang(settings);
    }
    code = 0;
  } catch (e) {
    if (!(e instanceof Refuse)) {
      check('the test goes to the end', false, reason(e));
      log(e.stack);
    } else if (!live.ending) {
      quiet = true;
      await finish();
      quiet = false;
      if (!live.ask && logFile) {
        fs.rmSync(path.dirname(logFile), { recursive: true, force: true });
        logFile = null;
      }
      say(`${failures.length ? `Also not good: ${failures.join('; ')}\n` : ''}NOT STARTED: ${e.message}`);
      process.exit(1);
    }
  }
  if (live.ending) return; // stopNow does the rest
  await finish();
  if (live.ending) return;
  if (rounds || hang) {
    step('The result');
    if (rounds) tellVerdict(rounds);
    if (hang) say(`Stop while the card hangs: ${hang}`);
  }
  if (checks) say(failures.length ? `${failures.length} of ${checks} checks FAILED: ${failures.join('; ')}` : `ALL GOOD (${checks} checks)`);
  if (logFile) say(`Everything is written down in ${logFile}`);
  process.exit(code || failures.length ? 1 : 0);
}

// ---- --pretend: a made-up helper, PC and card -------------------------------------------------------------------

/** Everything runs the same way as for real, but Node.js plays the helper, and the image is a few small files. */
function pretendSettings(fault) {
  const image = path.join(live.work, 'image');
  const script = path.join(live.work, 'pretend.js');
  const adminFolder = path.join(live.work, 'elevated');
  const hash = (name) => crypto.createHash('sha256').update(name).digest('hex');
  fs.mkdirSync(path.join(image, 'wsl-lib'), { recursive: true });
  for (const name of ['vmlinuz', 'initrd.img', 'root.vhdx']) fs.writeFileSync(path.join(image, name), name);
  for (const name of ['libd3d12.so', 'libd3d12core.so', 'libdxcore.so']) fs.writeFileSync(path.join(image, 'wsl-lib', name), name);
  writeJson(path.join(image, 'image.json'), { sha256: { vmlinuz: hash('vmlinuz'), initrd: hash('initrd.img'), root: hash('root.vhdx') } });
  fs.writeFileSync(script, `require(${JSON.stringify(__filename)}).pretendHelper(process.argv.slice(2), ${JSON.stringify({ work: live.work, fault })});\n`);
  return { exe: process.execPath, args: [script], start: process.execPath, startArgs: `${script} `, folderText: psText(adminFolder), adminFolder, image, fault };
}

/** What a made-up PC answers. `pc`: { without, turn, hangs }, `card`: how the card behaves meanwhile. */
async function pretendAnswer(command, input, write, pc, fault, card) {
  const closed = (door) => pc.without.includes(door);
  const name = 'D3D12 (Pretend card)';
  const slow = fault === 'serial' && closed('serial') ? 0.1 : 1;
  const json = (value) => ({ out: JSON.stringify(value) });
  if (command.includes('fc-gpu-mount')) return json({ state: 'ready' });
  if (command.includes('/proc/cmdline')) return { out: `root=/dev/sda ro${closed('serial') ? '' : ' console=ttyS0'}` };
  if (command.includes('fc-unlock')) return { code: input.trim() ? 0 : 1 };
  const compute = !(closed('vendor') && (fault === 'vendor' || (fault === 'once' && pc.turn === 1)));
  if (command.includes('fc-gpu-report')) {
    return { out: JSON.stringify({ opengl: { renderer: name }, vulkan: ['Pretend card', 'llvmpipe'], opencl: compute ? ['Pretend OpenCL'] : [], errors: {} }, null, 2) };
  }
  if (command.includes('fc-desktop')) return { out: `ready 5901\nOpenGL renderer string: ${name}\n300 frames in 5.0 seconds = 60.000 FPS\n` };
  if (input.startsWith('# fc-smoke draw')) {
    if (fault === 'both' && pc.without.length === 2) return json({ ok: false, why: '0 of 64 numbers are right' });
    return json({ ok: true, renderer: name, speed: 100 * slow });
  }
  if (input.startsWith('# fc-smoke compute')) return json(compute ? { ok: true, device: 'Pretend OpenCL', speed: 50 * slow } : { ok: false, why: 'no OpenCL driver (-1001)' });
  if (input.startsWith('# fc-smoke hang')) {
    write('HANG NOW\n');
    await card.hang();
    return { out: 'back\n' };
  }
  return {};
}

function pretendPc(answer) {
  const { Server } = require('ssh2');
  const clients = new Set();
  const server = new Server({ hostKeys: [newSshKey('pretend').private] }, (client) => {
    clients.add(client);
    client.on('error', () => {}).on('close', () => clients.delete(client));
    client.on('authentication', (ctx) => (ctx.method === 'publickey' && ctx.username === 'fc' ? ctx.accept() : ctx.reject(['publickey'])));
    client.on('session', (accept) => accept().on('exec', (take, refuse, { command }) => {
      const stream = take();
      let input = '';
      stream.on('error', () => {}).on('data', (data) => { input += data; });
      stream.on('end', async () => {
        const { out = '', code = 0 } = await answer(command, input, (text) => stream.write(text));
        stream.write(out);
        stream.exit(code);
        stream.end();
      });
    }));
  });
  const close = () => {
    server.close();
    for (const client of clients) client.end();
  };
  return new Promise((resolve) => { server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, close })); });
}

/** Plays fc-gpu-vm.exe: its commands mkdisk, relay and serve. */
function pretendHelper([op, ...argv], { work, fault }) {
  const image = path.join(work, 'image', 'vmlinuz');
  const guests = path.join(work, 'guests.json');
  const right = async (what, account) => {
    const { code, stderr } = await run(path.join(work, 'look.exe'), [what, image, account], { timeoutMs: 60_000 });
    if (code !== 0) throw new Error(stderr);
  };
  const tell = (value) => console.log(JSON.stringify(value));
  if (op === 'mkdisk') {
    fs.writeFileSync(argv[2], `pretend ${argv[0]}`);
    tell({ ok: true });
    return;
  }
  if (op === 'relay') {
    const port = readJson(guests, {})[argv[argv.indexOf('--vm') + 1]];
    const server = net.createServer((sock) => {
      const far = net.connect(port, '127.0.0.1');
      for (const [one, other] of [[sock, far], [far, sock]]) one.on('error', () => {}).on('close', () => other.destroy()).pipe(other);
    });
    server.listen(0, '127.0.0.1', () => tell({ ok: true, listen: server.address().port }));
    process.stdin.on('end', () => process.exit(0)).resume();
    return;
  }

  const started = Date.now();
  const pcs = new Map();
  const turns = {};
  const queue = [];
  let client = null;
  let made = 0;
  const send = (value) => { if (client && !client.destroyed) client.write(`${JSON.stringify(value)}\n`); };
  const note = (text) => { if (client?.logging) send({ event: 'log', text }); };

  /** Everybody who wants the PC to end waits for the same end. */
  function end(vm, kind, more = {}) {
    const pc = pcs.get(vm);
    if (!pc) return Promise.resolve(kind);
    pc.ending ??= (async () => {
      await sleep(Math.max(0, pc.stuckUntil - Date.now()));
      pc.guest.close();
      await right('take', pc.account);
      pcs.delete(vm);
      send({ event: 'exit', vm, kind, detail: '', ...more });
      return kind;
    })();
    return pc.ending;
  }
  const endAll = () => Promise.all([...pcs.keys()].map((vm) => end(vm, 'ForcedExit')));

  const ops = {
    hello(q) {
      client.logging = q.log === true;
      return { version: gpuService.HELPER_VERSION, build: 26200, gpus: [{ name: 'Pretend card', linuxLibs: 3 }], lxss: 4, elevated: true, started };
    },
    async create({ vm, dir, without = [] }) {
      made++;
      const kind = without.join();
      turns[kind] = (turns[kind] || 0) + 1;
      const pc = { without, turn: turns[kind], hangs: false, stuckUntil: 0, account: `S-1-5-83-1-1-2-3-${made}` };
      note(`document ${JSON.stringify({ Devices: without.includes('serial') ? {} : { ComPorts: { 0: {} } } })}`);
      note(`change ${JSON.stringify({ Settings: { AllowVendorExtension: !without.includes('vendor') } })}`);
      await right('give', pc.account);
      const card = {
        async hang() {
          if (fault === 'no-hang') return;
          pc.hangs = true;
          if (fault === 'stuck') pc.stuckUntil = Date.now() + 2 * GONE_MS + 10_000;
          await sleep(fault === 'guard' ? 300 : 1500);
          for (const part of ['Start', 'End', 'Info']) note(`reset ${part}, card 0x1`);
          if (fault === 'guard') await end(vm, 'ForcedExit', { reason: 'gpu-hang', detail: 'The graphics card stopped answering too often.' });
        },
      };
      const dies = fault === 'helper' && made === 2;
      pc.guest = await pretendPc((command, input, write) => {
        if (dies && input.startsWith('# fc-smoke compute')) process.exit(3);
        return pretendAnswer(command, input, write, pc, fault, card);
      });
      pcs.set(vm, pc);
      if (!without.includes('serial')) fs.writeFileSync(path.join(dir, 'serial.log'), 'Linux starts\r\n');
      const runtimeId = crypto.randomUUID();
      writeJson(guests, { ...readJson(guests, {}), [runtimeId]: pc.guest.port });
      return { runtimeId, gpu: { mode: 'Mirror', names: ['Pretend card'] } };
    },
    async stop({ vm }) {
      const hangs = pcs.get(vm)?.hangs;
      await sleep(hangs ? 3000 : 300);
      return { kind: await end(vm, hangs ? 'ForcedExit' : 'GracefulExit') };
    },
    kill: async ({ vm }) => ({ kind: await end(vm, 'ForcedExit') }),
    list: () => ({ vms: [...pcs.keys()].map((vm) => ({ vm })) }),
    stats: () => ({ cpuSeconds: 1, ramGb: 1 }),
    quit: async () => {
      await endAll();
      setTimeout(() => process.exit(0), 200);
      return {};
    },
  };

  // Like the real helper: one connection at a time, and the PCs of a lost connection end before the next one is served.
  function next() {
    if (client || !queue.length) return;
    client = queue.shift();
    let rest = '';
    client.on('error', () => {});
    client.on('data', (data) => {
      const lines = (rest + data).split('\n');
      rest = lines.pop();
      for (const line of lines) {
        const q = JSON.parse(line);
        Promise.resolve().then(() => ops[q.op](q)).then((said) => send({ id: q.id, ok: true, ...said }), (e) => send({ id: q.id, ok: false, error: 'failed', detail: e.message }));
      }
    });
    client.on('close', async () => {
      await endAll();
      client = null;
      next();
    });
  }
  net.createServer((sock) => {
    queue.push(sock);
    next();
  }).listen(`\\\\.\\pipe\\${argv[argv.indexOf('--pipe') + 1]}`);
}

module.exports = { COMPUTE, DRAW, HANG, adminText, askText, pretendHelper, readOptions, verdict, whyNot };

if (require.main === module) main();
