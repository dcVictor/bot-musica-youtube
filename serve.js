// Atende pedidos do navegador para https://meet.google.com/__musicbot/<arquivo>
// com os arquivos do cache, em pedaços (HTTP 206), como um servidor de mídia.
import { existsSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';

const CHUNK = Number(process.env.MUSICBOT_CHUNK) || 4 * 1024 * 1024;
const MIME = { '.webm': 'video/webm', '.mp4': 'video/mp4', '.m4a': 'audio/mp4', '.opus': 'audio/ogg' };

export async function serveCached(route, cacheDir) {
  const name = path.basename(decodeURIComponent(new URL(route.request().url()).pathname));
  const file = path.join(cacheDir, name);
  if (!existsSync(file)) return route.fulfill({ status: 404, body: 'not found' });
  const size = statSync(file).size;
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const m = /bytes=(\d*)-(\d*)/.exec(route.request().headers()['range'] || '');
  let start = 0;
  let end = size - 1;
  if (m && m[1]) {
    start = Number(m[1]);
    if (m[2]) end = Math.min(Number(m[2]), size - 1);
  } else if (m && m[2]) {
    start = Math.max(0, size - Number(m[2])); // bytes=-N (sufixo)
  }
  if (start >= size) {
    return route.fulfill({ status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  }
  end = Math.min(end, start + CHUNK - 1);
  const fh = await open(file, 'r');
  try {
    const body = Buffer.alloc(end - start + 1);
    await fh.read(body, 0, body.length, start);
    return route.fulfill({
      status: 206,
      body,
      headers: {
        'Content-Type': type,
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
      },
    });
  } finally {
    await fh.close();
  }
}
