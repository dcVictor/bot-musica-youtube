// Chrome do bot como processo SEPARADO do Node, com porta de depuração local.
// Assim o programa do bot pode ser fechado/atualizado/reiniciado e se
// reconectar ao mesmo Chrome — que continua na chamada tocando.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

export const DEBUG_PORT = Number(process.env.MUSICBOT_PORT) || 9333;
const ENDPOINT = `http://127.0.0.1:${DEBUG_PORT}`;

export async function chromeAlive() {
  try {
    const r = await fetch(`${ENDPOINT}/json/version`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch {
    return false;
  }
}

export function findChrome() {
  const env = process.env;
  const candidates = [
    env.CHROME_PATH,
    env.ProgramFiles && path.join(env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
    env['ProgramFiles(x86)'] && path.join(env['ProgramFiles(x86)'], 'Google/Chrome/Application/chrome.exe'),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
  ].filter(Boolean);
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error('Não achei o Google Chrome. Defina CHROME_PATH com o caminho do chrome.exe.');
  return found;
}

export async function startChrome({ profileDir, listen = false, headless = false }) {
  const args = [
    `--remote-debugging-port=${DEBUG_PORT}`,
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required',
    '--use-fake-device-for-media-stream', // garante que existe "microfone/câmera"
    '--use-fake-ui-for-media-stream', // aceita permissão de mídia sozinho
    '--disable-blink-features=AutomationControlled',
    // continua desenhando a câmera mesmo com a janela atrás de outras
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
  ];
  if (!listen) args.push('--mute-audio');
  if (headless) args.push('--headless=new');
  args.push('about:blank');

  const child = spawn(findChrome(), args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (await chromeAlive()) return;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(
    'O Chrome do bot não abriu a porta de controle. Se uma versão ANTIGA do bot ainda está rodando ' +
      'com o mesmo perfil, feche-a (Ctrl+C no terminal dela) e tente de novo.'
  );
}

export function connectChrome() {
  return chromium.connectOverCDP(ENDPOINT);
}

export async function closeChrome() {
  if (!(await chromeAlive())) return false;
  const browser = await connectChrome();
  const s = await browser.newBrowserCDPSession();
  await s.send('Browser.close').catch(() => {});
  return true;
}
