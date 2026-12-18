// Roda DENTRO da página do Meet (via addInitScript), antes do código do Meet.
// Troca o getUserMedia: quando o Meet pede microfone/câmera, devolve faixas
// sintéticas:
//   - áudio: Web Audio alimentado por um <audio> que toca a música
//   - vídeo: um <canvas> que desenha o vídeo do YouTube (ou um cartão com o
//     nome da música e um equalizador quando é só áudio / nada tocando)
//
// Tudo aqui continua vivo mesmo com o programa do bot (Node) fechado: os
// eventos ("acabou a música") ficam guardados até o bot voltar e buscá-los, e
// se o carregamento do arquivo falhar durante o reinício, ele tenta de novo.
export function pageAudioShim() {
  if (window.top !== window) return; // só no frame principal
  if (window.__musicBot) return;
  const md = navigator.mediaDevices;
  if (!md || !md.getUserMedia) return;

  const W = 1280;
  const H = 720;
  const FPS = 30;
  const MAX_RETRIES = 40; // ~1 min tentando recarregar
  let ctx, dest, gain, analyser, freq, audio, video, canvas, g, canvasTrack;
  let token = 0;
  let title = '';
  let hasVideo = false;
  let botName = 'Bot de Música';
  let lastTime = 0;
  let audioRetries = 0;
  let videoRetries = 0;
  const events = [];

  const emit = (type, detail) => {
    events.push({ type, token, detail });
    if (events.length > 50) events.shift();
  };

  function ensure() {
    if (ctx) return;
    ctx = new AudioContext();
    dest = ctx.createMediaStreamDestination();
    gain = ctx.createGain();
    gain.gain.value = 0.5;
    analyser = ctx.createAnalyser();
    analyser.fftSize = 128;
    freq = new Uint8Array(analyser.frequencyBinCount);
    gain.connect(dest);
    gain.connect(analyser);

    audio = document.createElement('audio');
    audio.preload = 'auto';
    ctx.createMediaElementSource(audio).connect(gain);
    audio.addEventListener('timeupdate', () => {
      if (audio.currentTime > 0) {
        lastTime = audio.currentTime;
        audioRetries = 0;
      }
    });
    audio.addEventListener('ended', () => emit('ended'));
    audio.addEventListener('error', () => {
      const src = audio.getAttribute('src');
      if (!src) return;
      if (audioRetries < MAX_RETRIES) {
        audioRetries++;
        const t = lastTime;
        setTimeout(() => {
          if (audio.getAttribute('src') !== src) return; // já trocou de música
          audio.src = src;
          audio.currentTime = t;
          audio.play().catch(() => {});
        }, 1500);
        return;
      }
      emit('error', audio.error ? audio.error.message || `código ${audio.error.code}` : 'erro desconhecido');
    });

    video = document.createElement('video');
    video.muted = true; // o som vem do <audio>
    video.playsInline = true;
    video.preload = 'auto';
    video.addEventListener('timeupdate', () => {
      if (video.currentTime > 0) videoRetries = 0;
    });
    video.addEventListener('error', () => {
      const src = video.getAttribute('src');
      if (!src) return;
      if (videoRetries < MAX_RETRIES) {
        videoRetries++;
        setTimeout(() => {
          if (video.getAttribute('src') !== src) return;
          video.src = src;
          video.currentTime = audio.currentTime;
          if (!audio.paused) video.play().catch(() => {});
        }, 1500);
        return;
      }
      hasVideo = false; // desiste do vídeo, mostra o cartão
    });

    canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    g = canvas.getContext('2d');
    canvasTrack = canvas.captureStream(FPS).getVideoTracks()[0];
    draw();
    setInterval(draw, 1000 / FPS);
    setInterval(sync, 1000);
  }

  function sync() {
    if (!hasVideo || audio.paused || !video.getAttribute('src')) return;
    if (video.readyState < 1) return;
    const drift = video.currentTime - audio.currentTime;
    if (Math.abs(drift) > 0.3) video.currentTime = audio.currentTime + 0.05;
    if (video.paused && !video.ended) video.play().catch(() => {});
  }

  function fitText(text, maxW) {
    if (g.measureText(text).width <= maxW) return text;
    while (text.length > 1 && g.measureText(text + '…').width > maxW) text = text.slice(0, -1);
    return text + '…';
  }

  function draw() {
    if (hasVideo && video.readyState >= 2 && video.videoWidth) {
      g.fillStyle = '#000';
      g.fillRect(0, 0, W, H);
      const s = Math.min(W / video.videoWidth, H / video.videoHeight);
      const w = video.videoWidth * s;
      const h = video.videoHeight * s;
      g.drawImage(video, (W - w) / 2, (H - h) / 2, w, h);
      return;
    }
    // cartão: fundo, equalizador e textos
    const grd = g.createLinearGradient(0, 0, W, H);
    grd.addColorStop(0, '#1b1f3b');
    grd.addColorStop(1, '#3b1b3a');
    g.fillStyle = grd;
    g.fillRect(0, 0, W, H);

    const playing = audio && !audio.paused;
    if (playing) analyser.getByteFrequencyData(freq);
    const n = 40;
    const bw = (W - 200) / n;
    for (let i = 0; i < n; i++) {
      const v = playing ? freq[Math.floor((i / n) * freq.length * 0.8)] / 255 : 0.04;
      const h = 12 + v * 260;
      g.fillStyle = `hsl(${280 - i * 4}, 80%, ${55 + v * 15}%)`;
      g.fillRect(100 + i * bw + 3, H - 140 - h, bw - 6, h);
    }

    g.fillStyle = '#fff';
    g.textAlign = 'center';
    g.font = 'bold 40px "Segoe UI", sans-serif';
    g.fillText('🎵 ' + botName, W / 2, 110);
    g.font = '600 46px "Segoe UI", sans-serif';
    g.fillText(fitText(title || 'Digite !play <música> no chat', W - 120), W / 2, H - 70);
    if (title && audio && audio.paused) {
      g.font = '32px "Segoe UI", sans-serif';
      g.fillText('⏸ pausado', W / 2, 170);
    }
  }

  const origGUM = md.getUserMedia.bind(md);
  md.getUserMedia = async (constraints = {}) => {
    if (!constraints || (!constraints.audio && !constraints.video)) return origGUM(constraints);
    ensure();
    ctx.resume().catch(() => {});
    // clones: se o Meet der stop() numa faixa, a próxima chamada ainda funciona
    const tracks = [];
    if (constraints.audio) tracks.push(dest.stream.getAudioTracks()[0].clone());
    if (constraints.video) tracks.push(canvasTrack.clone());
    return new MediaStream(tracks);
  };

  function clearSrc(el) {
    el.pause();
    el.removeAttribute('src');
    el.load();
  }

  window.__musicBot = {
    version: 2,
    async play({ audioUrl, videoUrl, title: t, token: tk }) {
      ensure();
      token = tk;
      title = t || '';
      hasVideo = !!videoUrl;
      lastTime = 0;
      audioRetries = 0;
      videoRetries = 0;
      if (videoUrl) video.src = videoUrl;
      else clearSrc(video);
      audio.src = audioUrl;
      await ctx.resume();
      await audio.play();
      if (hasVideo) {
        video.currentTime = audio.currentTime;
        video.play().catch(() => {});
      }
    },
    pause() {
      if (!audio) return;
      audio.pause();
      video.pause();
    },
    async resume() {
      if (!audio) return;
      await ctx.resume();
      await audio.play();
      if (hasVideo) {
        video.currentTime = audio.currentTime;
        video.play().catch(() => {});
      }
    },
    stop() {
      if (!audio) return;
      token = 0;
      title = '';
      hasVideo = false;
      clearSrc(audio);
      clearSrc(video);
    },
    setVolume(v) {
      ensure();
      gain.gain.value = v;
    },
    setName(n) {
      botName = n;
    },
    drainEvents() {
      return events.splice(0, events.length);
    },
    status() {
      if (!audio) return { token: 0 };
      return {
        token,
        title,
        paused: audio.paused,
        time: audio.currentTime,
        duration: audio.duration,
        videoTime: hasVideo ? video.currentTime : null,
      };
    },
  };
}
