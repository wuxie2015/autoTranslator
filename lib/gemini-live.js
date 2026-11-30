export const model = 'gemini-3.8-live';
const voice = 'Aoede';
export const endpoint = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const instruction = '你的名字是 Silk。你是屏幕中的对话伙伴。用用户使用的语言自然地口语回答，默认简短，必要时可以详细解释。避免读出 Markdown 格式。';

function wav(pcm) {
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(pcm.length + 36, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24000, 24);
  header.writeUInt32LE(48000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]).toString('base64');
}

export function speakWithGemini({key, text, history, signal, onEvent, systemInstruction = instruction, Socket = globalThis.WebSocket}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('已取消请求。'));
    const url = new URL(endpoint);
    url.searchParams.set('key', key);
    const socket = new Socket(url);
    socket.binaryType = 'arraybuffer';
    const chunks = [];
    let bytes = 0, transcript = '', settled = false, ready = false;
    const finish = (error, reply) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
      if (socket.readyState < 2) socket.close();
      if (error) reject(error);
      else resolve(reply);
    };
    const abort = () => finish(new Error('已取消请求。'));
    const timeout = setTimeout(() => finish(new Error('等待 Gemini 语音超时，请重试。')), 60000);
    signal?.addEventListener('abort', abort, {once: true});
    socket.addEventListener('open', () => {
      socket.send(JSON.stringify({setup: {
        model: 'models/' + model,
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: {voiceConfig: {prebuiltVoiceConfig: {voiceName: voice}}},
        },
        ...(history.length && {historyConfig: {initialHistoryInClientContent: true}}),
        systemInstruction: {parts: [{text: systemInstruction}]},
        outputAudioTranscription: {},
      }}));
    });
    socket.addEventListener('message', event => {
      if (settled) return;
      try {
        const packet = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
        if (packet.error) return finish(new Error('Gemini 拒绝了请求，请检查密钥权限与配额。'));
        if (packet.setupComplete && !ready) {
          ready = true;
          if (history.length) socket.send(JSON.stringify({clientContent: {
            turns: history.map(({role, text}) => ({role, parts: [{text}]})),
            turnComplete: true,
          }}));
          socket.send(JSON.stringify({realtimeInput: {text}}));
        }
        const content = packet.serverContent;
        if (!content) return;
        const delta = content.outputTranscription?.text ?? '';
        if (delta) {
          transcript += delta;
          onEvent?.({type: 'transcript', text: delta});
        }
        for (const {inlineData} of content.modelTurn?.parts ?? []) {
          if (!/^audio\/(?:pcm|l16)(?:;|$)/i.test(inlineData?.mimeType ?? '')) continue;
          const chunk = Buffer.from(inlineData.data, 'base64');
          if (!chunk.length || chunk.length % 2 !== 0) continue;
          bytes += chunk.length;
          if (bytes > 8_000_000) return finish(new Error('Gemini 的语音回复过长，请缩短请求。'));
          if (onEvent) onEvent({type: 'audio', pcm: inlineData.data});
          else chunks.push(chunk);
        }
        if (content.turnComplete) {
          if (bytes < 480) return finish(new Error('Gemini 这次没有返回可播放的语音，请重试。'));
          const reply = {transcript: transcript.trim(), model};
          if (!onEvent) reply.audio = wav(Buffer.concat(chunks, bytes));
          finish(null, reply);
        }
      } catch {
        finish(new Error('无法读取 Gemini 的语音回复。'));
      }
    });
    socket.addEventListener('close', event => {
      finish(new Error(event.code === 1008
        ? 'Gemini 拒绝连接，请检查 API 密钥、模型权限与配额。'
        : 'Gemini Live 连接已断开，请检查网络或稍后重试。'));
    });
    socket.addEventListener('error', () => finish(new Error('无法连接 Gemini Live，请检查网络与 API 密钥。')));
  });
}
