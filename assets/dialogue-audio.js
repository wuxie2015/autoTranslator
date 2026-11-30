const sampleRate = 24000;

export function decodeVoiceChunk(context, pcm) {
  const bytes = typeof pcm === 'string'
    ? Uint8Array.from(atob(pcm), character => character.charCodeAt(0)).buffer
    : pcm;
  const samples = new DataView(bytes);
  const buffer = context.createBuffer(1, bytes.byteLength / 2, sampleRate);
  const channel = buffer.getChannelData(0);
  for (let i = 0; i < channel.length; i++) {
    channel[i] = samples.getInt16(i * 2, true) / 32768;
  }
  return buffer;
}

export function createVoicePlayback(context, analyse, onEnd, {leadTime = .12, silenceLimit = Infinity} = {}) {
  const analyser = analyse ? context.createAnalyser() : null;
  if (analyser) {
    analyser.fftSize = 512;
    analyser.connect(context.destination);
  }
  const sources = new Set();
  let nextStart = 0, complete = false;
  let consecutiveSilence = 0;

  function dispose() {
    analyser?.disconnect();
    onEnd();
  }

  return {
    analyser,
    enqueue(buffer) {
      if (silenceLimit !== Infinity && buffer.getChannelData(0).every(sample => sample === 0)) {
        // Gemini can stream seconds of zero padding between spoken phrases.
        if (!sources.size || consecutiveSilence >= silenceLimit) return;
        consecutiveSilence += buffer.duration;
      } else {
        consecutiveSilence = 0;
      }
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(analyser ?? context.destination);
      sources.add(source);
      source.onended = () => {
        source.disconnect();
        sources.delete(source);
        if (complete && !sources.size) dispose();
      };
      // Leave a small lead for the next audio packet. Reschedule from the
      // current audio clock if an upstream pause drains the queue.
      if (nextStart <= context.currentTime) nextStart = context.currentTime + leadTime;
      source.start(nextStart);
      nextStart += buffer.duration;
    },
    finish() {
      complete = true;
      if (!sources.size) dispose();
    },
    stop() {
      for (const source of sources) {
        source.onended = null;
        source.stop();
        source.disconnect();
      }
      sources.clear();
      dispose();
    },
  };
}
