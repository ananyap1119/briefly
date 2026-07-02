// briefly-capture: Windows audio capture sidecar.
//
// Captures two parallel streams and writes them as 16-bit PCM mono WAV
// files at 16 kHz, ready for whisper.cpp / Sarvam / Smallest:
//   <outdir>/mic.wav     — microphone (default capture device)
//   <outdir>/system.wav  — system audio loopback (all output audio)
//
// Lifecycle:
//   1. parses --output <dir> from argv
//   2. starts WASAPI mic capture + WASAPI loopback capture via NAudio
//   3. emits JSON status lines to stderr (same protocol as the macOS Swift sidecar)
//   4. stops when <outdir>/.briefly-stop file appears (written by the Node parent)
//      or on Ctrl-C / SIGTERM, finalizes WAV headers and exits 0
//
// Permissions: Windows Privacy Settings → Microphone must allow desktop apps.
// System audio loopback (WasapiLoopbackCapture) requires no extra permissions.
//
// Build:
//   dotnet publish -c Release -r win-x64 --self-contained true \
//     -p:PublishSingleFile=true -p:EnableCompressionInSingleFile=true \
//     -o native/windows/bin

using NAudio.CoreAudioApi;
using NAudio.Wave;
using NAudio.Wave.SampleProviders;
using System.Text.Json;

static void Emit(string eventName, Dictionary<string, object>? extras = null)
{
    var obj = new Dictionary<string, object> { ["event"] = eventName };
    if (extras != null)
        foreach (var kv in extras) obj[kv.Key] = kv.Value;
    Console.Error.WriteLine(JsonSerializer.Serialize(obj));
}

// --- parse --output ---
string? outDir = null;
for (int i = 0; i < args.Length - 1; i++)
    if (args[i] == "--output") { outDir = args[i + 1]; break; }

if (outDir == null)
{
    Console.Error.WriteLine("{\"event\":\"start_error\",\"message\":\"usage: briefly-capture --output <dir>\"}");
    return 2;
}

Directory.CreateDirectory(outDir);
string micPath = Path.Combine(outDir, "mic.wav");
string sysPath = Path.Combine(outDir, "system.wav");
string stopFile = Path.Combine(outDir, ".briefly-stop");

var targetFmt = new WaveFormat(16000, 16, 1);

using var micWriter = new WaveFileWriter(micPath, targetFmt);
using var sysWriter = new WaveFileWriter(sysPath, targetFmt);

// --- mic capture ---
WasapiCapture micCapture;
try
{
    micCapture = new WasapiCapture();
}
catch (Exception ex)
{
    Emit("start_error", new() { ["message"] = $"mic init failed: {ex.Message}" });
    return 3;
}

var micBuffer = new BufferedWaveProvider(micCapture.WaveFormat) { DiscardOnBufferOverflow = true };
var micChain = BuildChain(micBuffer, micCapture.WaveFormat);

micCapture.DataAvailable += (_, e) =>
{
    micBuffer.AddSamples(e.Buffer, 0, e.BytesRecorded);
    Drain(micChain, micWriter);
};
micCapture.RecordingStopped += (_, e) =>
{
    if (e.Exception != null)
        Emit("stream_error", new() { ["message"] = e.Exception.Message });
};

// --- system loopback ---
WasapiLoopbackCapture sysCapture;
try
{
    sysCapture = new WasapiLoopbackCapture();
}
catch (Exception ex)
{
    Emit("start_error", new() { ["message"] = $"loopback init failed: {ex.Message}" });
    micCapture.Dispose();
    return 3;
}

var sysBuffer = new BufferedWaveProvider(sysCapture.WaveFormat) { DiscardOnBufferOverflow = true };
var sysChain = BuildChain(sysBuffer, sysCapture.WaveFormat);

sysCapture.DataAvailable += (_, e) =>
{
    sysBuffer.AddSamples(e.Buffer, 0, e.BytesRecorded);
    Drain(sysChain, sysWriter);
};
sysCapture.RecordingStopped += (_, e) =>
{
    if (e.Exception != null)
        Emit("stream_error", new() { ["message"] = e.Exception.Message });
};

// --- start ---
try
{
    micCapture.StartRecording();
    sysCapture.StartRecording();
}
catch (Exception ex)
{
    Emit("start_error", new() { ["message"] = ex.Message });
    micCapture.Dispose();
    sysCapture.Dispose();
    return 3;
}

var startedAt = DateTime.UtcNow;
Emit("started", new() { ["outDir"] = outDir });

// --- stop signal: Ctrl-C or .briefly-stop file ---
bool stopping = false;
Console.CancelKeyPress += (_, e) => { e.Cancel = true; stopping = true; };

while (!stopping && !File.Exists(stopFile))
    Thread.Sleep(100);

// --- stop ---
Emit("stopping");
micCapture.StopRecording();
sysCapture.StopRecording();
Thread.Sleep(300); // let in-flight buffers flush

// final drain
Drain(micChain, micWriter);
Drain(sysChain, sysWriter);

micCapture.Dispose();
sysCapture.Dispose();

if (File.Exists(stopFile))
    try { File.Delete(stopFile); } catch { }

var duration = (DateTime.UtcNow - startedAt).TotalSeconds;
Emit("stopped", new() { ["durationS"] = Math.Round(duration, 2) });
return 0;

// --- helpers ---

static IWaveProvider BuildChain(BufferedWaveProvider buffer, WaveFormat srcFmt)
{
    ISampleProvider chain = buffer.ToSampleProvider();

    // Downmix to mono
    if (srcFmt.Channels == 2)
        chain = new StereoToMonoSampleProvider(chain);
    else if (srcFmt.Channels > 2)
        // For >2ch (rare on WASAPI), average first two channels
        chain = new StereoToMonoSampleProvider(
            new MultiplexingSampleProvider(new[] { chain }, 2));

    // Resample to 16 kHz
    if (srcFmt.SampleRate != 16000)
        chain = new WdlResamplingSampleProvider(chain, 16000);

    return chain.ToWaveProvider16();
}

static void Drain(IWaveProvider provider, WaveFileWriter writer)
{
    var buf = new byte[4096];
    int read;
    while ((read = provider.Read(buf, 0, buf.Length)) > 0)
        writer.Write(buf, 0, read);
}
