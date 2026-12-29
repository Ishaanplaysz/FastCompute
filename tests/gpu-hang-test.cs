// Checks the part of the GPU helper that watches the graphics cards (scripts/gpu-vm-helper.cs) with made-up messages, so
// no card has to hang. tests/gpu-vm-helper.test.js builds both files into one program and runs it.
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace FastCompute.GpuVm
{
    static class HangTest
    {
        static readonly Guid Ours = new Guid("5f3a2c1e-7b60-4d0e-9a51-2f1c8e6b7d90");

        static int Main()
        {
            try { Counts(); Reads(); Watches(); return 0; }
            catch (Exception e) { Console.Error.WriteLine(e.Message); return 1; }
        }

        static void Counts()
        {
            var parts = new HangCount();
            Check(!parts.Add(0, 1), "one hang is fine");
            Check(!parts.Add(59000, 1), "two hangs are fine");
            Check(!parts.Add(61000, 1), "the first one is over a minute ago");
            Check(parts.Add(62000, 1), "three hangs within a minute are too many");
            var whole = new HangCount();
            Check(!whole.Add(0, 2), "one whole card is fine");
            Check(whole.Add(1000, 1), "a whole card and a part of one are too many");
            var slow = new HangCount();
            for (int i = 0; i < 5; i++) Check(!slow.Add(i * 100000, 1), "five hangs in ten minutes are fine");
            Check(slow.Add(500000, 1), "six hangs in ten minutes are too many");
            var rare = new HangCount();
            for (int i = 0; i < 20; i++) Check(!rare.Add(i * 125000, 1), "a hang now and then is fine");
        }

        static void Reads()
        {
            foreach (var pair in new Dictionary<string, string> {
                { "Start", "reset Start, card 0xF7BF, engine 3" },
                { "End", "reset End, card 0xF7BF, result 0xC0000001" },
                { "Info", "reset Info, card 0xF7BF, program vmwp.exe (4242), locked out" },
            })
            {
                byte[] all = Message(pair.Key, 7);
                var reset = EngineReset.Read("ResetEngine" + pair.Key, all);
                Check(reset.ToString() == pair.Value, reset.ToString());
                Check(reset.Context == 7, "context of " + pair.Key);
                for (int size = 0; size < all.Length; size++)
                {
                    var part = new byte[size];
                    Array.Copy(all, part, size);
                    Check(EngineReset.Read("ResetEngine" + pair.Key, part).Step == pair.Key, "a short message");
                }
            }
        }

        static void Watches()
        {
            var watch = new HangWatch("FastCompute GPU test " + Guid.NewGuid(), Ours);
            var first = new Listener();
            IDisposable place = watch.Join(first.TooMany, first.Log);
            Send(watch, HangWatch.Windows, "ResetEngineStart", 9); // not from the provider it watches
            Send(watch, Ours, "ResetEngineSomething", 9);
            foreach (string step in new[] { "Start", "End", "Info" }) Send(watch, Ours, "ResetEngine" + step, 1); // one hang
            Send(watch, Ours, "ResetEngineEnd", 2); // its "Start" got lost
            Check(first.EndedAfter(4) == 0, "two hangs end no PC");
            Send(watch, Ours, "ResetEngineStart", 1);
            Check(first.EndedAfter(5) == 1, "the third hang within a minute ends the PC");
            Send(watch, Ours, "ResetEngineStart", 1);
            Check(first.EndedAfter(6) == 1, "a PC is ended once");
            place.Dispose();
            place.Dispose();

            var second = new Listener();
            using (watch.Join(second.TooMany, second.Log))
            {
                Check(second.EndedAfter(0) == 0, "the next PC may start");
                Send(watch, Ours, "ResetEngineEnd", 3);
                Check(second.EndedAfter(1) == 1, "the hangs of the last PC still count");
            }
        }

        sealed class Listener
        {
            readonly List<string> heard = new List<string>();
            int ended;
            public void TooMany(string why) { Interlocked.Increment(ref ended); }
            public void Log(string text) { lock (heard) heard.Add(text); }

            // Waits for this many messages, then says how often the PC was ended.
            public int EndedAfter(int messages)
            {
                int count = 0;
                for (int i = 0; i < 500; i++)
                {
                    lock (heard) count = heard.FindAll(delegate(string text) { return text.StartsWith("reset "); }).Count;
                    if (count >= messages) break;
                    Thread.Sleep(10);
                }
                Check(count == messages, count + " messages instead of " + messages);
                return ended;
            }
        }

        // The bytes Windows writes for these messages.
        static byte[] Message(string step, ulong context)
        {
            var bytes = new MemoryStream();
            var to = new BinaryWriter(bytes);
            if (step == "Info") to.Write((ushort)1);
            to.Write((ulong)0xF7BF);
            byte[] name = Encoding.Unicode.GetBytes("PCI#VEN_8086");
            to.Write((ushort)name.Length);
            to.Write(name);
            if (step == "Start") { to.Write(new byte[24]); to.Write(context); to.Write(3u); to.Write(0u); }
            else if (step == "End") { to.Write(context); to.Write(0u); to.Write(0xC0000001u); to.Write(0u); }
            else
            {
                to.Write(Encoding.Unicode.GetBytes("Intel Arc\0"));
                to.Write(0u);
                to.Write(context);
                to.Write(0u);
                to.Write(4242ul);
                to.Write(Encoding.ASCII.GetBytes("vmwp.exe\0"));
                to.Write(0u);
                to.Write(1u);
            }
            return bytes.ToArray();
        }

        // Hands the watch a message the way Windows does (EVENT_RECORD, the name is in the event's schema).
        static void Send(HangWatch watch, Guid provider, string name, ulong context)
        {
            byte[] data = Message(name.Substring("ResetEngine".Length), context), text = Encoding.UTF8.GetBytes(name);
            var schema = new byte[text.Length + 4]; // size, tags, name, 0
            schema[0] = (byte)schema.Length;
            text.CopyTo(schema, 3);
            IntPtr record = Block(new byte[112]), item = Block(new byte[16]), about = Block(schema), body = Block(data);
            Marshal.WriteInt64(record, 16, DateTime.UtcNow.ToFileTimeUtc());
            Marshal.Copy(provider.ToByteArray(), 0, IntPtr.Add(record, 24), 16);
            Marshal.WriteInt16(record, 84, 1);
            Marshal.WriteInt16(record, 86, (short)data.Length);
            Marshal.WriteIntPtr(record, 88, item);
            Marshal.WriteIntPtr(record, 96, body);
            Marshal.WriteInt16(item, 2, 11);
            Marshal.WriteInt16(item, 6, (short)schema.Length);
            Marshal.WriteIntPtr(item, 8, about);
            watch.OnRecord(record);
            foreach (IntPtr block in new[] { record, item, about, body }) Marshal.FreeHGlobal(block);
        }

        static IntPtr Block(byte[] bytes)
        {
            IntPtr block = Marshal.AllocHGlobal(bytes.Length);
            Marshal.Copy(bytes, 0, block, bytes.Length);
            return block;
        }

        static void Check(bool good, string what)
        {
            if (!good) throw new Exception("wrong: " + what);
        }
    }
}
