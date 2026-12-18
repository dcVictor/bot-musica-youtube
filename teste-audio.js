// Teste offline: simula a página do Meet (nada sai para a internet), pede
// microfone + câmera como o Meet faria, toca um vídeo do cache e confere se o
// som chega no microfone e se a imagem do vídeo chega na câmera.
import { chromium } from 'playwright-core';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pageAudioShim } from './audio-shim.js';
import { serveCached } from './serve.js';

const dir = path.dirname(fileURLToPath(import.meta.url));
const cache = path.join(dir, 'cache');
const files = readdirSync(cache);
const videoFile = files.find((f) => /\.(mp4|webm)$/.test(f) && files.some((a) => a !== f && a.startsWith(f.split('.')[0] + '.') && /\.(m4a|webm)$/.test(a)));
const id = videoFile?.split('.')[0];
const audioFile = files.find((f) => f !== videoFile && f.startsWith(id + '.'));
if (!videoFile || !audioFile) throw new Error('Precisa de um vídeo + áudio do mesmo id em cache/ (use !play uma vez).');
console.log('vídeo:', videoFile, '| áudio:', audioFile);

const ctx = await chromium.launchPersistentContext('', {
  channel: 'chrome',
  headless: true,
  bypassCSP: true,
  serviceWorkers: 'block',
  permissions: ['microphone', 'camera'],
  args: ['--autoplay-policy=no-user-gesture-required', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--mute-audio'],
});
let requests = 0;
await ctx.route('https://meet.google.com/**', (route) => {
  if (route.request().url().includes('/__musicbot/')) {
    requests++;
    return serveCached(route, cache);
  }
  return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>fake meet</title>' });
});
await ctx.exposeBinding('__musicBotEvent', (_s, type, token, d) => console.log('evento:', type, token, d ?? ''));
await ctx.addInitScript(pageAudioShim);
const page = ctx.pages()[0] || (await ctx.newPage());
await page.goto('https://meet.google.com/abc-defg-hij');

const base = 'https://meet.google.com/__musicbot/';
const result = await page.evaluate(
  async ({ audioUrl, videoUrl }) => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: { width: 1280 } });

    // "lado do Meet": ouve o microfone e assiste a câmera
    const ac = new AudioContext();
    const an = ac.createAnalyser();
    ac.createMediaStreamSource(stream).connect(an);
    const abuf = new Float32Array(an.fftSize);
    const rms = () => {
      an.getFloatTimeDomainData(abuf);
      return Math.sqrt(abuf.reduce((s, x) => s + x * x, 0) / abuf.length);
    };
    const cam = document.createElement('video');
    cam.muted = true;
    cam.srcObject = new MediaStream(stream.getVideoTracks());
    await cam.play();
    const c = document.createElement('canvas');
    c.width = 160;
    c.height = 90;
    const g = c.getContext('2d');
    const frame = () => {
      g.drawImage(cam, 0, 0, 160, 90);
      const d = g.getImageData(0, 0, 160, 90).data;
      let sum = 0, sum2 = 0;
      for (let i = 0; i < d.length; i += 4) {
        const y = (d[i] + d[i + 1] + d[i + 2]) / 3;
        sum += y;
        sum2 += y * y;
      }
      const n = d.length / 4;
      return { mean: sum / n, std: Math.sqrt(sum2 / n - (sum / n) ** 2), px: Array.from(d.slice(0, 4000)) };
    };
    const diff = (a, b) => a.px.reduce((s, v, i) => s + Math.abs(v - b.px[i]), 0) / a.px.length;

    await sleep(500);
    const idle = frame(); // cartão "Digite !play..."
    await window.__musicBot.play({ audioUrl, videoUrl, title: 'Teste', token: 1 });
    let peak = 0;
    const frames = [];
    for (let i = 0; i < 60; i++) {
      await sleep(100);
      peak = Math.max(peak, rms());
      if (i % 20 === 19) frames.push(frame());
    }
    const st = window.__musicBot.status();
    window.__musicBot.pause();
    await sleep(300);
    const pausedSt = window.__musicBot.status();
    window.__musicBot.stop();
    return {
      idleStd: idle.std,
      peak,
      videoFrameStd: frames.map((f) => +f.std.toFixed(1)),
      frameChanges: [diff(frames[0], frames[1]), diff(frames[1], frames[2])].map((x) => +x.toFixed(1)),
      differsFromIdle: +diff(idle, frames[2]).toFixed(1),
      audioTime: st.time,
      videoTime: st.videoTime,
      paused: pausedSt.paused,
      camSize: `${cam.videoWidth}x${cam.videoHeight}`,
      tracks: stream.getTracks().map((t) => t.kind),
    };
  },
  { audioUrl: base + encodeURIComponent(audioFile), videoUrl: base + encodeURIComponent(videoFile) }
);

console.log(result, 'pedidos de mídia:', requests);
const ok =
  result.peak > 0.005 &&
  result.idleStd > 5 &&
  result.frameChanges.every((x) => x > 1) &&
  result.differsFromIdle > 5 &&
  Math.abs(result.audioTime - result.videoTime) < 0.4 &&
  result.paused;
console.log(ok ? 'OK: som no microfone e vídeo na câmera' : 'FALHOU');
await ctx.close();
process.exit(ok ? 0 : 1);
