// Teste ponta a ponta (offline do Meet; usa só um Meet FALSO local):
//  1. bot abre o Chrome, "entra" na chamada falsa e toca um vídeo do cache
//  2. o programa do bot é morto -> o vídeo tem que continuar na câmera/microfone
//  3. chega um !fila no chat enquanto o programa está fora
//  4. bot reabre -> reconecta SEM entrar de novo, recupera a fila e responde o !fila
//  5. !skip passa para a próxima da fila
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const dir = path.dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(path.join(os.tmpdir(), 'musicbot-teste-'));
const PORT = '9444';
const URL = 'https://meet.google.com/abc-defg-hij';
const VIDEO = 'https://www.youtube.com/watch?v=5xAgp6i9lUQ'; // já está no cache
const env = {
  ...process.env,
  MUSICBOT_PORT: PORT,
  MUSICBOT_PROFILE: path.join(tmp, 'perfil'),
  MUSICBOT_STATE: path.join(tmp, 'estado.json'),
  MUSICBOT_FAKE_MEET: path.join(dir, 'teste', 'fake-meet.html'),
  MUSICBOT_HEADLESS: '1',
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (ok, msg) => {
  console.log(ok ? '  ok  ' : '  FALHOU', msg);
  if (!ok) failures++;
};

function startBot(tag) {
  const child = spawn(process.execPath, [path.join(dir, 'bot.js'), URL], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  child.out = '';
  const onData = (d) => {
    child.out += d;
    for (const l of String(d).split(/\r?\n/).filter(Boolean)) console.log(`   [${tag}] ${l}`);
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  return child;
}
async function waitFor(child, re, ms = 60_000) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    if (re.test(child.out)) return true;
    await sleep(200);
  }
  return false;
}

let bot, driver;
try {
  console.log('1) primeira execução');
  bot = startBot('bot1');
  check(await waitFor(bot, /Dentro da chamada/), 'entrou na chamada falsa');
  check(await waitFor(bot, /Oi! Sou o/), 'mandou a saudação');

  driver = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
  const page = driver.contexts()[0].pages().find((p) => p.url().startsWith(URL));
  await page.evaluate((v) => window.__fakeSend(`!play ${v}`), VIDEO);
  check(await waitFor(bot, /Passando \(vídeo\): Big Buck Bunny/, 90_000), 'começou a passar o vídeo');
  await page.evaluate((v) => window.__fakeSend(`!audio ${v}`), VIDEO);
  check(await waitFor(bot, /Na fila \(#1\)/, 90_000), 'segunda música na fila');

  console.log('2) mata o programa do bot');
  bot.kill();
  await sleep(500);
  const t1 = await page.evaluate(() => window.__musicBot.status().time);
  await sleep(3000);
  const st = await page.evaluate(() => window.__musicBot.status());
  check(st.time > t1 + 2 && !st.paused, `vídeo continuou com o programa fechado (${t1.toFixed(1)}s -> ${st.time.toFixed(1)}s)`);
  check(Math.abs(st.time - st.videoTime) < 0.5, 'vídeo e som continuam sincronizados');

  console.log('3) comando enviado com o programa fechado');
  await page.evaluate(() => window.__fakeSend('!fila'));

  console.log('4) reabre o programa');
  bot = startBot('bot2');
  check(await waitFor(bot, /Já estou na chamada abc-defg-hij\. Fila e estado recuperados/), 'reconectou sem entrar de novo');
  check(!/Pedi para entrar/.test(bot.out), 'não pediu para entrar de novo');
  check(await waitFor(bot, /Agora: Big Buck Bunny Trailer — Próximas: 1\. Big Buck Bunny Trailer/), 'respondeu o !fila enviado durante o reinício');
  const st2 = await page.evaluate(() => window.__musicBot.status());
  check(st2.time > st.time && st2.token === st.token, 'a mesma música seguiu tocando');

  console.log('5) !skip depois de reconectar');
  await page.evaluate(() => window.__fakeSend('!skip'));
  check(await waitFor(bot, /Tocando: Big Buck Bunny Trailer/), 'pulou para a próxima (só áudio)');
  const st3 = await page.evaluate(() => window.__musicBot.status());
  check(st3.token !== st.token && st3.videoTime === null && !st3.paused, 'próxima está tocando sem vídeo');
  const chat = await page.evaluate(() => window.__fakeLog.filter((m) => m.author === 'bot').length);
  check(chat >= 5, `respostas apareceram no chat (${chat})`);
} catch (e) {
  console.error(e);
  failures++;
} finally {
  bot?.kill();
  try {
    const s = await driver?.newBrowserCDPSession();
    await s?.send('Browser.close');
  } catch {}
  await sleep(1000);
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {}
}
console.log(failures ? `\n${failures} verificação(ões) falharam` : '\nTUDO OK');
process.exit(failures ? 1 : 0);
