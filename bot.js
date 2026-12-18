// Bot de música/vídeo para Google Meet.
//
// O Chrome do bot roda como processo separado (chrome.js). Este programa se
// conecta a ele, entra na chamada (se ainda não estiver nela) e controla o
// "microfone" e a "câmera" virtuais (audio-shim.js). Pode ser fechado com
// Ctrl+C e aberto de novo — por exemplo depois de atualizar o código — que o
// bot continua na chamada e o programa retoma a fila de onde parou.
//
// Comandos pelo chat do Meet (!play, !skip, ...) ou digitados neste terminal.

import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { pageAudioShim } from './audio-shim.js';
import { serveCached } from './serve.js';
import { chromeAlive, startChrome, connectChrome, closeChrome } from './chrome.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------- config ---
const args = process.argv.slice(2);
const opt = (name) => {
  const a = args.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : undefined;
};
const LOGIN_MODE = args.includes('--login');
const STOP_MODE = args.includes('--parar');
const LISTEN = args.includes('--ouvir'); // não silencia o Chrome do bot
const MEET_URL = args.find((a) => /^https:\/\/meet\.google\.com\//.test(a)) || process.env.MEET_URL;
const BOT_NAME = opt('nome') || process.env.BOT_NAME || 'Bot de Música';
const START_VOLUME = opt('volume');
const PYTHON = process.env.PYTHON || 'python';
const PROFILE_DIR = process.env.MUSICBOT_PROFILE || path.join(__dirname, 'perfil-chrome');
const CACHE_DIR = path.join(__dirname, 'cache');
const STATE_FILE = process.env.MUSICBOT_STATE || path.join(__dirname, 'estado.json');
const FAKE_MEET = process.env.MUSICBOT_FAKE_MEET; // só para testes
const HEADLESS = process.env.MUSICBOT_HEADLESS === '1'; // só para testes
const ROUTE_PREFIX = 'https://meet.google.com/__musicbot/';
const POLL_MS = 1000;

mkdirSync(CACHE_DIR, { recursive: true });

const log = (...a) => console.log(new Date().toLocaleTimeString('pt-BR'), ...a);
const meetCode = (url) => (/meet\.google\.com\/([a-z]{3,}-[a-z]{3,}-[a-z]{3,})/i.exec(url || '') || [])[1]?.toLowerCase();

// ------------------------------------------------------- modos especiais ---
if (STOP_MODE) {
  const closed = await closeChrome();
  console.log(closed ? 'Chrome do bot fechado (saiu da chamada).' : 'O Chrome do bot não estava aberto.');
  process.exit(0);
}

if (LOGIN_MODE) {
  if (await chromeAlive()) {
    console.log('O Chrome do bot está aberto. Rode "npm run parar" antes de fazer login.');
    process.exit(1);
  }
  const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
    channel: 'chrome',
    headless: false,
    viewport: null,
    ignoreDefaultArgs: ['--enable-automation'],
    args: ['--disable-blink-features=AutomationControlled'],
  });
  const p = ctx.pages()[0] || (await ctx.newPage());
  await p.goto('https://accounts.google.com/');
  console.log('\nFaça login com a conta que o bot vai usar e depois FECHE a janela do Chrome.\n');
  await new Promise((r) => ctx.on('close', r));
  console.log('Perfil salvo em', PROFILE_DIR);
  process.exit(0);
}

// --------------------------------------------------------------- yt-dlp ---
// Baixa áudio (e, se withVideo, também o vídeo sem som, até 720p) em arquivos
// separados — assim não precisa de ffmpeg para juntar.
function fetchTrack(query, withVideo) {
  const target = /^https?:\/\//i.test(query) ? query : `ytsearch1:${query}`;
  const audioFmt = 'ba[ext=webm]/ba[ext=m4a]/ba';
  const videoFmt = 'bv[height<=720][fps<=30]/bv[height<=720]/b[height<=720]/bv';
  const ytArgs = [
    '-m', 'yt_dlp', target,
    '--no-playlist',
    '-f', withVideo ? `${videoFmt},${audioFmt}` : audioFmt,
    '-o', path.join(CACHE_DIR, '%(id)s.%(format_id)s.%(ext)s'),
    '--print', 'after_move:%(id)s\t%(title)s\t%(duration)s\t%(vcodec)s\t%(filepath)s',
    '--no-warnings',
    '--js-runtimes', 'node',
    '--max-filesize', '400M',
  ];
  return new Promise((resolve, reject) => {
    const p = spawn(PYTHON, ytArgs, { windowsHide: true });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => reject(new Error(`não consegui rodar o yt-dlp (${e.message})`)));
    p.on('close', () => {
      const info = { audio: null, video: null };
      for (const line of out.trim().split(/\r?\n/).filter(Boolean)) {
        const [id, title, duration, vcodec, file] = line.split('\t');
        Object.assign(info, { id, title, duration: Number(duration) || 0 });
        if (!vcodec || vcodec === 'none') info.audio = file;
        else info.video = file;
      }
      if (!info.audio) {
        const msg = err.trim().split(/\r?\n/).pop() || 'nada encontrado (ou arquivo grande demais)';
        return reject(new Error(msg.replace(/^ERROR:\s*/, '')));
      }
      resolve(info);
    });
  });
}

const fmtTime = (s) => {
  s = Math.round(s || 0);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

// ---------------------------------------------------------------- estado ---
let browser;
let context;
let page;
let queue = [];
let current = null; // { token, query, by, withVideo, ready, info }
let tokenSeq = 0;
let paused = false;
let volume = 50;
let generation = 0;
let seen = new Set(); // ids de mensagens do chat já lidas
let restored = false;

// item da fila -> o que vai para o arquivo
const slim = (it) => it && { token: it.token, query: it.query, by: it.by, withVideo: it.withVideo, info: it.info || null };

function filesExist(info) {
  return info && info.audio && existsSync(info.audio) && (!info.video || existsSync(info.video));
}

function makeItem(data) {
  const item = { ...data };
  item.ready = filesExist(item.info) ? Promise.resolve(item.info) : fetchTrack(item.query, item.withVideo);
  item.ready.then(
    (info) => {
      item.info = info;
      saveState();
    },
    () => {} // erro é tratado na hora de tocar
  );
  return item;
}

// grava na hora (arquivo pequeno): o programa pode ser fechado a qualquer momento
function saveState() {
  try {
    writeFileSync(
      STATE_FILE,
      JSON.stringify(
        {
          meet: meetCode(page?.url()),
          tokenSeq,
          volume,
          paused,
          current: slim(current),
          queue: queue.map(slim),
          seen: [...seen].slice(-2000),
        },
        null,
        1
      )
    );
  } catch (e) {
    log('não consegui salvar o estado:', e.message);
  }
}

function loadState(code) {
  try {
    const s = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    if (!code || s.meet !== code) return false;
    tokenSeq = s.tokenSeq || 0;
    volume = s.volume ?? volume;
    paused = !!s.paused;
    seen = new Set(s.seen || []);
    queue = (s.queue || []).map(makeItem);
    current = s.current ? makeItem(s.current) : null;
    return true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------ navegador ---
async function pageCall(fn, ...a) {
  try {
    return await page.evaluate(([fnName, a]) => window.__musicBot && window.__musicBot[fnName](...a), [fn, a]);
  } catch (e) {
    log('erro no navegador:', e.message.split('\n')[0]);
    return undefined;
  }
}

async function say(text) {
  log('>>', text);
  if (!page) return;
  try {
    const box = page.locator('textarea[aria-label]').last();
    if (!(await box.isVisible({ timeout: 500 }).catch(() => false))) return;
    await box.fill(`🎵 ${text}`.slice(0, 500));
    await box.press('Enter');
  } catch {
    /* chat indisponível: fica só no log */
  }
}

// Ajustes por página que valem enquanto este programa estiver conectado.
async function preparePage(p) {
  try {
    const cdp = await context.newCDPSession(p);
    await cdp.send('Network.enable');
    // senão o service worker do Meet atende os pedidos e escapa do route
    await cdp.send('Network.setBypassServiceWorker', { bypass: true });
    await cdp.send('Page.setBypassCSP', { enabled: true });
  } catch (e) {
    log('aviso: ajustes da página falharam:', e.message.split('\n')[0]);
  }
}

// ------------------------------------------------------------ reprodução ---
// Cada avanço ganha um número (generation). Se outro !skip/!stop/!play
// acontecer enquanto um download ainda está rodando, o avanço antigo é
// abandonado em vez de tocar algo que ninguém pediu mais.
function advance() {
  return playNext().catch((e) => log('erro ao avançar:', e.message));
}

async function playNext() {
  const my = ++generation;
  const item = queue.shift() || null;
  current = item;
  paused = false;
  saveState();
  if (!item) {
    await pageCall('stop');
    return;
  }
  let info;
  try {
    info = await item.ready;
  } catch (e) {
    if (my !== generation) return;
    await say(`Não deu pra tocar "${item.query}": ${e.message}`);
    if (my === generation) return playNext();
    return;
  }
  if (my !== generation) return; // pulado/parado enquanto baixava
  item.info = info;
  const toUrl = (f) => (f ? ROUTE_PREFIX + encodeURIComponent(path.basename(f)) : null);
  await pageCall('play', {
    audioUrl: toUrl(info.audio),
    videoUrl: toUrl(info.video),
    title: info.title,
    token: item.token,
  });
  saveState();
  await say(`${info.video ? 'Passando (vídeo)' : 'Tocando'}: ${info.title} [${fmtTime(info.duration)}]`);
}

function enqueue(query, by, withVideo) {
  const item = makeItem({ token: ++tokenSeq, query, by, withVideo });
  queue.push(item);
  saveState();
  if (!current) {
    say(`Buscando "${query}"...`);
    advance();
  } else {
    say(`Baixando "${query}" para a fila...`);
    // só avisa se o item ainda está na fila (não foi limpo por !stop)
    item.ready.then(
      (info) => queue.includes(item) && say(`Na fila (#${queue.indexOf(item) + 1}): ${info.title}`),
      (e) => queue.includes(item) && say(`Falhou "${query}": ${e.message}`)
    );
  }
}

// Eventos guardados pela página (música acabou / erro), inclusive os que
// aconteceram enquanto este programa estava fechado.
async function handlePageEvents() {
  const evs = (await pageCall('drainEvents')) || [];
  for (const ev of evs) {
    if (!current || ev.token !== current.token) continue;
    if (ev.type === 'ended') await advance();
    if (ev.type === 'error') {
      await say(`Erro tocando ${current.info?.title ?? current.query}: ${ev.detail}`);
      await advance();
    }
  }
}

// -------------------------------------------------------------- comandos ---
const HELP =
  'Comandos: !play <nome ou link> (vídeo na câmera + som) | !audio <nome ou link> (só som) | !skip | !pause | !resume | !stop | !fila | !tocando | !vol <0-100> | !ajuda';

async function handleCommand(cmd, rest, by) {
  switch (cmd) {
    case 'play':
    case 'p':
    case 'tocar':
    case 'video':
    case 'audio':
    case 'som':
    case 'musica':
    case 'música':
      if (!rest) {
        if (paused) return handleCommand('resume', '', by);
        return say('Use: !play <nome ou link do YouTube>');
      }
      return enqueue(rest, by, !['audio', 'som', 'musica', 'música'].includes(cmd));
    case 'skip':
    case 's':
    case 'pular':
    case 'next':
      if (!current) return say('Nada tocando.');
      await pageCall('stop');
      say(queue.length ? 'Pulando...' : 'Pulei. A fila acabou.');
      return advance();
    case 'pause':
    case 'pausar':
      if (!current) return say('Nada tocando.');
      paused = true;
      saveState();
      await pageCall('pause');
      return say('Pausado.');
    case 'resume':
    case 'continuar':
      if (!current) return say('Nada tocando.');
      paused = false;
      saveState();
      await pageCall('resume');
      return say('Continuando.');
    case 'stop':
    case 'parar':
      queue.length = 0;
      current = null;
      generation++; // cancela download pendente
      saveState();
      await pageCall('stop');
      return say('Parei e limpei a fila.');
    case 'fila':
    case 'queue':
    case 'q': {
      if (!current && !queue.length) return say('Fila vazia.');
      const now = current ? `Agora: ${current.info?.title ?? current.query}` : '';
      const next = queue
        .map((it, i) => `${i + 1}. ${it.info?.title ?? it.query}`)
        .slice(0, 10)
        .join(' | ');
      return say([now, next && `Próximas: ${next}`].filter(Boolean).join(' — '));
    }
    case 'tocando':
    case 'np': {
      if (!current?.info) return say('Nada tocando.');
      const st = await pageCall('status');
      return say(`${current.info.title} [${fmtTime(st?.time)} / ${fmtTime(current.info.duration)}]${paused ? ' (pausado)' : ''}`);
    }
    case 'vol':
    case 'volume': {
      const v = Number(rest);
      if (!rest || Number.isNaN(v)) return say(`Volume: ${volume}`);
      volume = Math.min(100, Math.max(0, Math.round(v)));
      saveState();
      await pageCall('setVolume', volume / 100);
      return say(`Volume: ${volume}`);
    }
    case 'ajuda':
    case 'help':
    case 'comandos':
      return say(HELP);
    default:
      return; // ignora comandos desconhecidos
  }
}

function parseCommandLine(text, by) {
  // pega a primeira linha da mensagem que começa com "!"
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.startsWith('!'));
  if (!line) return;
  const m = line.match(/^!(\S+)\s*(.*)$/);
  if (!m) return;
  log(`<< [${by}] ${line}`);
  return handleCommand(m[1].toLowerCase(), m[2].trim(), by).catch((e) => log('erro no comando:', e.message));
}

// ------------------------------------------------------------- Meet / UI ---
async function clickIfVisible(locator) {
  try {
    if (await locator.first().isVisible({ timeout: 300 })) {
      await locator.first().click({ timeout: 2000 });
      return true;
    }
  } catch {}
  return false;
}

const leaveButton = () => page.getByRole('button', { name: /sair da chamada|leave call/i }).first();
const camOnButton = () => page.getByRole('button', { name: /^(ativar (a )?câmera|turn on camera)/i });

async function inCall() {
  return leaveButton()
    .isVisible({ timeout: 1000 })
    .catch(() => false);
}

async function joinMeet(url) {
  log('Abrindo', url);
  await page.goto(url, { waitUntil: 'domcontentloaded' });

  const nameBox = page.getByRole('textbox', { name: /nome|name/i });
  const joinBtn = page.getByRole('button', {
    name: /^(participar agora|join now|pedir para participar|ask to join|solicitar participação|participar)$/i,
  });

  const deadline = Date.now() + 90_000;
  let joined = false;
  while (Date.now() < deadline) {
    await clickIfVisible(page.getByRole('button', { name: /^(entendi|got it|dispensar|dismiss)$/i }));
    await clickIfVisible(camOnButton());
    if (await nameBox.first().isVisible({ timeout: 300 }).catch(() => false)) {
      const val = await nameBox.first().inputValue().catch(() => '');
      if (!val) await nameBox.first().fill(BOT_NAME);
    }
    if (await clickIfVisible(joinBtn)) {
      joined = true;
      break;
    }
    await page.waitForTimeout(1000);
  }
  if (!joined) throw new Error('Não achei o botão de entrar na chamada (veja a janela do Chrome).');

  log('Pedi para entrar. Aguardando ser admitido na chamada (até 10 min)...');
  await leaveButton().waitFor({ state: 'visible', timeout: 10 * 60_000 });
  log('Dentro da chamada!');
  await clickIfVisible(camOnButton()); // se a câmera ficou desligada, liga
}

async function openChat() {
  for (let i = 0; i < 10; i++) {
    if (await page.locator('textarea[aria-label]').last().isVisible({ timeout: 300 }).catch(() => false)) return;
    await clickIfVisible(page.getByRole('button', { name: /chat com todos|chat with everyone|^chat$/i }));
    await page.waitForTimeout(1000);
  }
}

async function readChat(markOnly) {
  let msgs = [];
  try {
    msgs = await page.evaluate(() =>
      [...document.querySelectorAll('[data-message-id]')].map((el) => ({
        id: el.getAttribute('data-message-id'),
        text: el.innerText || '',
      }))
    );
  } catch {}
  let changed = false;
  for (const m of msgs) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    changed = true;
    if (!markOnly) await parseCommandLine(m.text, 'chat');
  }
  if (changed) saveState();
}

async function loop() {
  for (;;) {
    if (page.isClosed()) return;
    await readChat(false);
    await handlePageEvents();
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

// ----------------------------------------------------------------- main ---
const reconnecting = await chromeAlive();
if (reconnecting) {
  log('Chrome do bot já está aberto — reconectando.');
} else {
  log('Abrindo o Chrome do bot...');
  await startChrome({ profileDir: PROFILE_DIR, listen: LISTEN, headless: HEADLESS });
}
browser = await connectChrome();
context = browser.contexts()[0];
browser.on('disconnected', () => {
  log('O Chrome do bot foi fechado. Saindo.');
  process.exit(0);
});

await context.grantPermissions(['microphone', 'camera'], { origin: 'https://meet.google.com' }).catch(() => {});
// Serve os arquivos baixados "de dentro" de meet.google.com (mesma origem,
// então Web Audio e canvas leem o conteúdo sem bloqueio de CORS).
await context.route(ROUTE_PREFIX + '**', (route) => serveCached(route, CACHE_DIR));
if (FAKE_MEET && MEET_URL) {
  await context.route(MEET_URL, (route) => route.fulfill({ path: FAKE_MEET, contentType: 'text/html; charset=utf-8' }));
}
await context.addInitScript(pageAudioShim);

const pages = context.pages();
page = pages.find((p) => meetCode(p.url())) || pages[0] || (await context.newPage());
await preparePage(page);

const wanted = meetCode(MEET_URL);
const here = meetCode(page.url());
const alreadyIn = reconnecting && here && (!wanted || wanted === here) && (await inCall());

if (alreadyIn) {
  const shimVersion = await page.evaluate(() => window.__musicBot?.version ?? 0).catch(() => 0);
  if (shimVersion < 2) {
    log('AVISO: esta página foi aberta por uma versão antiga do bot; a música pode não funcionar.');
    log('Digite "reentrar" aqui para recarregar a chamada com a versão nova.');
  }
  restored = loadState(here);
  log(restored ? `Já estou na chamada ${here}. Fila e estado recuperados.` : `Já estou na chamada ${here}.`);
} else {
  if (!MEET_URL) {
    console.error('Uso: npm start -- https://meet.google.com/xxx-xxxx-xxx [--nome="Bot"] [--volume=50] [--ouvir]');
    process.exit(1);
  }
  try {
    await joinMeet(MEET_URL);
  } catch (e) {
    log('ERRO:', e.message);
    log('Você pode terminar de entrar manualmente na janela; os comandos do terminal continuam funcionando.');
  }
}

if (START_VOLUME !== undefined) volume = Math.min(100, Math.max(0, Number(START_VOLUME) || 0));
await pageCall('setVolume', volume / 100);
await pageCall('setName', BOT_NAME);
await openChat();

if (restored) {
  // músicas que acabaram enquanto o programa estava fechado
  await handlePageEvents();
  // se a "atual" nem chegou a tocar (estava baixando quando o programa
  // fechou), toca ela agora
  const st = await pageCall('status');
  if (current && st?.token !== current.token) {
    queue.unshift(current);
    current = null;
    await advance();
  } else if (current) {
    log(`Tocando agora: ${current.info?.title ?? current.query}; ${queue.length} na fila.`);
  }
  await readChat(false); // comandos enviados enquanto o programa estava fechado
} else {
  await readChat(true); // ignora mensagens antigas
  saveState();
  if (!alreadyIn) await say(`Oi! Sou o ${BOT_NAME}. ${HELP}`);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (l) => {
  l = l.trim();
  if (!l) return;
  if (l === 'sair') {
    log('Saindo da chamada e fechando o Chrome do bot...');
    await closeChrome();
    process.exit(0);
  }
  if (l === 'reentrar') {
    queue.length = 0;
    current = null;
    generation++;
    await joinMeet(MEET_URL || page.url()).catch((e) => log('ERRO:', e.message));
    await pageCall('setVolume', volume / 100);
    await pageCall('setName', BOT_NAME);
    await openChat();
    await readChat(true);
    return;
  }
  parseCommandLine(l.startsWith('!') ? l : `!${l}`, 'terminal');
});
process.on('SIGINT', () => {
  log('Programa encerrado. O bot CONTINUA na chamada; rode "npm start" de novo para retomar o controle,');
  log('ou "npm run parar" para tirá-lo da chamada.');
  process.exit(0);
});

log('Comandos também pelo terminal (ex.: play never gonna give you up). "sair" tira o bot da chamada.');
loop();
