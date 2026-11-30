import {WebSocket, WebSocketServer} from 'ws';
import {endpoint} from './gemini-live.js';

export const translationModel = 'gemini-3.5-live-translate-preview';
const route = '/api/interpretation';
const inputMime = 'audio/pcm;rate=16000';

export function relayInterpretation(client, key, Socket = globalThis.WebSocket, targetLanguageCode = 'zh-Hans', {
  includeSource = false,
  audioMode = 'json',
  systemInstruction,
} = {}) {
  const send = event => {
    if (client.readyState !== WebSocket.OPEN) return;
    if (client.bufferedAmount > 1_000_000) {
      client.close(1011);
      return;
    }
    client.send(Buffer.isBuffer(event) ? event : JSON.stringify(event));
  };
  const finish = error => {
    send(error ? {type: 'error', error} : {type: 'done'});
    client.close();
  };
  if (!key) return finish('请在项目的 .env.local 设置 GEMINI_API_KEY 后重启服务。');

  const url = new URL(endpoint);
  url.searchParams.set('key', key);
  const upstream = new Socket(url);
  upstream.binaryType = 'arraybuffer';
  let ready = false, ending = false, closed = false, drainTimer, endDeadline;
  const setupTimer = setTimeout(() => finish('同传连接超时，请重试。'), 12000);
  const scheduleDrain = () => {
    clearTimeout(drainTimer);
    drainTimer = setTimeout(() => finish(), 2500);
  };
  client.once('close', () => {
    closed = true;
    clearTimeout(setupTimer);
    clearTimeout(drainTimer);
    clearTimeout(endDeadline);
    if (upstream.readyState < WebSocket.CLOSING) upstream.close();
  });
  client.once('error', () => client.terminate());
  upstream.addEventListener('open', () => {
    if (closed || client.readyState !== WebSocket.OPEN) return;
    upstream.send(JSON.stringify({
      setup: {
        model: 'models/' + translationModel,
        ...(systemInstruction && {systemInstruction: {parts: [{text: systemInstruction}]}}),
        ...(includeSource && {inputAudioTranscription: {}}),
        outputAudioTranscription: {},
        generationConfig: {
          responseModalities: ['AUDIO'],
          translationConfig: {targetLanguageCode, echoTargetLanguage: false},
        },
      },
    }));
  });
  upstream.addEventListener('message', ({data}) => {
    if (client.readyState !== WebSocket.OPEN) return;
    try {
      const packet = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8'));
      if (packet.error) return finish('Gemini 拒绝了同传请求，请检查权限和配额。');
      if ('setupComplete' in packet && !ready) {
        clearTimeout(setupTimer);
        ready = true;
        send({type: 'ready'});
      }
      if (packet.goAway) return finish('Gemini 同传会话即将到期，请重新开始。');
      const content = packet.serverContent;
      if (!content) return;
      const forwardAudio = mode => {
        for (const {inlineData} of content.modelTurn?.parts ?? []) {
          if (!inlineData?.data || !/^audio\/(?:pcm|l16)(?:;|$)/i.test(inlineData.mimeType ?? '')) continue;
          send(mode === 'pcm' ? Buffer.from(inlineData.data, 'base64') : {type: 'audio', pcm: inlineData.data});
        }
      };
      if (audioMode === 'pcm') forwardAudio(audioMode);
      const source = content.inputTranscription?.text;
      if (includeSource && source) send({type: 'source', text: source});
      const transcript = content.outputTranscription?.text;
      if (transcript) send({type: 'transcript', text: transcript});
      if (audioMode === 'json') forwardAudio(audioMode);
      if (ending && (transcript || content.modelTurn)) scheduleDrain();
    } catch {
      finish('无法读取 Gemini 的译音。');
    }
  });
  upstream.addEventListener('close', event => {
    if (client.readyState !== WebSocket.OPEN) return;
    if (ending && event.code === 1000) finish();
    else finish(event.code === 1008 || event.code === 1011
      ? 'Gemini 同传服务暂不可用，请检查模型权限或配额后重试。'
      : '同传连接已断开，请重试。');
  });
  upstream.addEventListener('error', () => {
    if (client.readyState === WebSocket.OPEN) finish('无法连接 Gemini 同传服务。');
  });
  client.on('message', (data, binary) => {
    if (!ready || ending || upstream.readyState !== WebSocket.OPEN) return;
    if (!binary && data.toString() === 'stop') {
      ending = true;
      upstream.send(JSON.stringify({realtimeInput: {audioStreamEnd: true}}));
      scheduleDrain();
      endDeadline = setTimeout(() => finish(), 8000);
      return;
    }
    if (!binary || !data.length || data.length % 2) return finish('麦克风音频格式不正确。');
    if (upstream.bufferedAmount > 128_000) return finish('上传音频积压，请检查网络后重试。');
    upstream.send(JSON.stringify({realtimeInput: {
      audio: {mimeType: inputMime, data: data.toString('base64')},
    }}));
  });
}

export function mountLiveInterpretation(httpServer, key, selectTarget = () => 'zh-Hans', options = {}) {
  if (!httpServer) return;
  const sockets = new WebSocketServer({noServer: true, maxPayload: 8192});
  httpServer.on('upgrade', (req, socket, head) => {
    if (req.url?.split('?')[0] !== route) return;
    const origin = (req.socket.encrypted ? 'https://' : 'http://') + req.headers.host;
    const target = selectTarget(req);
    const forbidden = req.headers.origin !== origin || !target;
    if (forbidden || sockets.clients.size >= 3) {
      socket.end('HTTP/1.1 ' + (forbidden ? '403 Forbidden' : '503 Service Unavailable')
        + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const audio = new URLSearchParams(req.url.split('?')[1]).get('audio');
    const audioMode = audio === 'pcm' || audio === 'off' ? audio : 'json';
    sockets.handleUpgrade(req, socket, head, client => relayInterpretation(client, key, undefined, target, {...options, audioMode}));
  });
  httpServer.once('close', () => {
    for (const client of sockets.clients) client.terminate();
    sockets.close();
  });
}
