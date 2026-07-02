/* Windows audio capture using Chromium's media APIs. */

(() => {
  let active = null;

  function supportedRecorderMimeType() {
    const candidates = [
      "audio/webm;codecs=opus",
      "audio/webm",
      "audio/ogg;codecs=opus",
    ];
    return candidates.find((type) => window.MediaRecorder?.isTypeSupported?.(type)) || "";
  }

  function createPcmCapture(stream) {
    const context = new AudioContext({ sampleRate: 16000 });
    const source = context.createMediaStreamSource(stream);
    const processor = context.createScriptProcessor(4096, 1, 1);
    const mute = context.createGain();
    const chunks = [];

    mute.gain.value = 0;
    processor.onaudioprocess = (event) => {
      chunks.push(new Float32Array(event.inputBuffer.getChannelData(0)));
    };
    source.connect(processor);
    processor.connect(mute);
    mute.connect(context.destination);

    return {
      async stop() {
        processor.onaudioprocess = null;
        source.disconnect();
        processor.disconnect();
        mute.disconnect();
        await context.close();
        return encodeWav(chunks, context.sampleRate);
      },
    };
  }

  function emptyWav() {
    return encodeWav([], 16000);
  }

  async function decodeToAudioBuffer(blob) {
    const context = new AudioContext();
    try {
      const arrayBuffer = await blob.arrayBuffer();
      return await context.decodeAudioData(arrayBuffer.slice(0));
    } finally {
      await context.close();
    }
  }

  async function audioBufferToWav(audioBuffer, targetRate = 16000) {
    const numChannels = audioBuffer.numberOfChannels;
    const sourceRate = audioBuffer.sampleRate;
    const sourceLength = audioBuffer.length;
    const targetLength = Math.max(1, Math.round(sourceLength * targetRate / sourceRate));
    const mixed = new Float32Array(targetLength);

    for (let channel = 0; channel < numChannels; channel++) {
      const input = audioBuffer.getChannelData(channel);
      for (let i = 0; i < targetLength; i++) {
        const pos = i * (sourceRate / targetRate);
        const left = Math.floor(pos);
        const right = Math.min(left + 1, input.length - 1);
        const frac = pos - left;
        const sample = input[left] * (1 - frac) + input[right] * frac;
        mixed[i] += sample / numChannels;
      }
    }

    return encodeWav([mixed], targetRate);
  }

  function createMediaRecorderCapture(stream) {
    const mimeType = supportedRecorderMimeType();
    if (!mimeType) {
      return createPcmCapture(stream);
    }

    let recorder;
    try {
      recorder = new MediaRecorder(stream, { mimeType });
    } catch {
      return createPcmCapture(stream);
    }
    const chunks = [];
    recorder.addEventListener("dataavailable", (event) => {
      if (event.data && event.data.size > 0) chunks.push(event.data);
    });
    try {
      recorder.start(250);
    } catch {
      return createPcmCapture(stream);
    }

    return {
      async stop() {
        await new Promise((resolve, reject) => {
          recorder.addEventListener("stop", resolve, { once: true });
          recorder.addEventListener("error", () => reject(new Error("MediaRecorder failed")), {
            once: true,
          });
          recorder.stop();
        });
        if (chunks.length === 0) return emptyWav();
        const blob = new Blob(chunks, { type: mimeType });
        const decoded = await decodeToAudioBuffer(blob);
        return audioBufferToWav(decoded, 16000);
      },
    };
  }

  function encodeWav(chunks, sampleRate) {
    const sampleCount = chunks.reduce((total, chunk) => total + chunk.length, 0);
    const buffer = new ArrayBuffer(44 + sampleCount * 2);
    const view = new DataView(buffer);

    writeAscii(view, 0, "RIFF");
    view.setUint32(4, 36 + sampleCount * 2, true);
    writeAscii(view, 8, "WAVE");
    writeAscii(view, 12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeAscii(view, 36, "data");
    view.setUint32(40, sampleCount * 2, true);

    let offset = 44;
    for (const chunk of chunks) {
      for (const sample of chunk) {
        const clamped = Math.max(-1, Math.min(1, sample));
        view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
        offset += 2;
      }
    }
    return new Uint8Array(buffer);
  }

  function writeAscii(view, offset, text) {
    for (let i = 0; i < text.length; i++) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  }

  async function start() {
    if (active) throw new Error("recording already in progress");

    const systemStream = await navigator.mediaDevices.getDisplayMedia({
      audio: true,
      video: { width: 1, height: 1, frameRate: 1 },
    });
    if (systemStream.getAudioTracks().length === 0) {
      systemStream.getTracks().forEach((track) => track.stop());
      throw new Error("Windows did not provide a system-audio track");
    }

    let micStream = null;
    try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      // System audio remains useful when no microphone is available.
    }

    active = {
      systemStream,
      micStream,
      systemCapture: createMediaRecorderCapture(systemStream),
      micCapture: micStream ? createPcmCapture(micStream) : null,
    };
  }

  async function stop() {
    if (!active) throw new Error("no recording in progress");
    const current = active;
    active = null;

    const [systemWav, micWav] = await Promise.all([
      current.systemCapture.stop(),
      current.micCapture ? current.micCapture.stop() : Promise.resolve(emptyWav()),
    ]);
    current.systemStream.getTracks().forEach((track) => track.stop());
    current.micStream?.getTracks().forEach((track) => track.stop());
    return { micWav, systemWav };
  }

  async function cancel() {
    if (!active) return;
    await stop();
  }

  window.browserAudioRecorder = { start, stop, cancel };
})();
