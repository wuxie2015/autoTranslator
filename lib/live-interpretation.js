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
  let active = null, next = null, draining = null;
  let initialReady = false, ending = false, closed = false;
  let reconnectAttempts = 0;
  let drainTimer, endDeadline, handoverTimer, retryTimer;
  const sendUpstream = (upstream, frame) => {
    if (upstream?.readyState === WebSocket.OPEN) upstream.send(JSON.stringify(frame));
  };
  const closeUpstream = upstream => {
    if (upstream && upstream.readyState < WebSocket.CLOSING) upstream.close();
  };
  const stopDraining = () => {
    clearTimeout(handoverTimer);
    handoverTimer = undefined;
    const old = draining;
    draining = null;
    closeUpstream(old);
  };
  const scheduleDrain = () => {
    clearTimeout(drainTimer);
    drainTimer = setTimeout(() => finish(), 2500);
  };
  const scheduleRetry = () => {
    if (closed || ending || next || !active || active.readyState !== WebSocket.OPEN) return;
    if (reconnectAttempts >= 2) return;
    reconnectAttempts++;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (!closed && !ending && !next && active?.readyState === WebSocket.OPEN) connect(true);
    }, 2000);
  };
  const connect = (isReconnect = false) => {
    if (closed || ending) return;
    const upstream = new Socket(url);
    upstream.binaryType = 'arraybuffer';
    if (isReconnect) next = upstream;
    else active = upstream;
    let upstreamReady = false;
    const setupTimer = setTimeout(() => {
      if (upstreamReady || closed) return;
      if (upstream === next) {
        next = null;
        closeUpstream(upstream);
        scheduleRetry();
      } else if (upstream === active) {
        finish('同传连接超时，请重试。');
      }
    }, 12000);
    upstream.addEventListener('open', () => {
      if (closed || client.readyState !== WebSocket.OPEN) return;
      sendUpstream(upstream, {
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
      });
    });
    upstream.addEventListener('message', ({data}) => {
      if (closed || client.readyState !== WebSocket.OPEN) return;
      if (upstream !== active && upstream !== next && upstream !== draining) return;
      try {
        const packet = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8'));
        if (packet.error) {
          clearTimeout(setupTimer);
          if (upstream === next) {
            next = null;
            closeUpstream(upstream);
            scheduleRetry();
            return;
          }
          if (upstream === draining) return stopDraining();
          return finish('Gemini 拒绝了同传请求，请检查权限和配额。');
        }
        if ('setupComplete' in packet && !upstreamReady) {
          clearTimeout(setupTimer);
          upstreamReady = true;
          if (upstream === next) {
            const old = active;
            active = upstream;
            next = null;
            reconnectAttempts = 0;
            stopDraining();
            if (old && old.readyState === WebSocket.OPEN) {
              draining = old;
              sendUpstream(old, {realtimeInput: {audioStreamEnd: true}});
              handoverTimer = setTimeout(stopDraining, 2500);
            } else {
              closeUpstream(old);
            }
          } else if (!initialReady) {
            initialReady = true;
            send({type: 'ready'});
          }
        }
        if (packet.goAway && upstream === active && !ending && !next) {
          reconnectAttempts = 0;
          connect(true);
        }
        const content = packet.serverContent;
        if (!content || (upstream !== active && upstream !== draining)) return;
        const source = content.inputTranscription?.text;
        const transcript = content.outputTranscription?.text;
        if (upstream === active && draining && (source || transcript || content.modelTurn)) stopDraining();
        const forwardAudio = mode => {
          for (const {inlineData} of content.modelTurn?.parts ?? []) {
            if (!inlineData?.data || !/^audio\/(?:pcm|l16)(?:;|$)/i.test(inlineData.mimeType ?? '')) continue;
            send(mode === 'pcm' ? Buffer.from(inlineData.data, 'base64') : {type: 'audio', pcm: inlineData.data});
          }
        };
        if (audioMode === 'pcm') forwardAudio(audioMode);
        if (includeSource && source) send({type: 'source', text: source});
        if (transcript) send({type: 'transcript', text: transcript});
        if (audioMode === 'json') forwardAudio(audioMode);
        if (ending && upstream === active && (transcript || content.modelTurn)) scheduleDrain();
      } catch {
        if (upstream === draining) stopDraining();
        else if (upstream === next) { next = null; closeUpstream(upstream); scheduleRetry(); }
        else finish('无法读取 Gemini 的译音。');
      }
    });
    upstream.addEventListener('close', event => {
      clearTimeout(setupTimer);
      if (closed || client.readyState !== WebSocket.OPEN) return;
      if (upstream === draining) return stopDraining();
      if (upstream === next) {
        next = null;
        scheduleRetry();
        return;
      }
      if (upstream === active) {
        if (ending && event.code === 1000) finish();
        else finish(event.code === 1008 || event.code === 1011
          ? 'Gemini 同传服务暂不可用，请检查模型权限或配额后重试。'
          : '同传连接已断开，请重试。');
      }
    });
    upstream.addEventListener('error', () => {
      clearTimeout(setupTimer);
      if (closed || client.readyState !== WebSocket.OPEN) return;
      if (upstream === draining) return stopDraining();
      if (upstream === next) {
        next = null;
        closeUpstream(upstream);
        scheduleRetry();
        return;
      }
      if (upstream === active) finish('无法连接 Gemini 同传服务。');
    });
  };
  client.once('close', () => {
    closed = true;
    clearTimeout(drainTimer);
    clearTimeout(endDeadline);
    clearTimeout(retryTimer);
    stopDraining();
    closeUpstream(next);
    closeUpstream(active);
    next = active = null;
  });
  client.once('error', () => client.terminate());
  client.on('message', (data, binary) => {
    if (!initialReady || ending || active?.readyState !== WebSocket.OPEN) return;
    if (!binary && data.toString() === 'stop') {
      ending = true;
      clearTimeout(retryTimer);
      closeUpstream(next);
      next = null;
      sendUpstream(active, {realtimeInput: {audioStreamEnd: true}});
      scheduleDrain();
      endDeadline = setTimeout(() => finish(), 8000);
      return;
    }
    if (!binary || !data.length || data.length % 2) return finish('麦克风音频格式不正确。');
    if (active.bufferedAmount > 128_000) return finish('上传音频积压，请检查网络后重试。');
    sendUpstream(active, {realtimeInput: {
      audio: {mimeType: inputMime, data: data.toString('base64')},
    }});
  });
  connect(false);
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
