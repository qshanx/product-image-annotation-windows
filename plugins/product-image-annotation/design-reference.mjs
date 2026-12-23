import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const MiB = 1024 * 1024;
const uploads = new Map();
const renderer = fileURLToPath(new URL('./design-render.mjs', import.meta.url));
let rendering = false;

function remove(token) {
  clearTimeout(uploads.get(token)?.timer);
  uploads.delete(token);
}

function render(entry, page) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, ['--max-old-space-size=384', renderer, entry.kind, String(page)], {
      windowsHide: true, timeout: 25000, maxBuffer: 12 * MiB, encoding:'utf8',
    }, (error, output) => {
      if (!error) {
        try {
          const result = JSON.parse(output);
          if (result.error) return reject(Error(result.error));
          if (result.data) return resolve(result);
        } catch { /* A failed renderer must not take down the canvas. */ }
      }
      reject(Error('设计稿过大或渲染失败，请缩小后重试，或先导出为 PNG。'));
    });
    child.stdin.on('error', () => {}); // execFile reports abnormal exits
    child.stdin.end(Buffer.concat(entry.chunks));
  });
}

// Only the canvas that holds the random handle in this thread can render pages.
// Keep source bytes in memory for the page picker. Never accept a filesystem path.
export async function designReference(args, thread) {
  if (!thread) throw Error('请在当前对话打开画布。');
  const { action, kind, page = 1, offset = 0, data } = args;
  const token = args.token ?? randomUUID();
  let entry = uploads.get(token);
  if (action === 'append' && args.token == null && ['svg','pdf','ai','psd'].includes(kind)) {
    if (uploads.size >= 3) throw Error('正在读取其他设计稿，请稍后重试。');
    entry = { kind, thread, size:0, chunks:[] };
  }
  if (!entry || entry.thread !== thread) throw Error('设计稿已过期，请重新选择。');
  if (action === 'close') { remove(token); return {}; }
  if (action === 'append') {
    if (entry.sealed || offset !== entry.size || typeof data !== 'string' || data.length > 4 * MiB)
      throw Error('文件传输中断，请重新选择。');
    const chunk = Buffer.from(data, 'base64');
    if (!chunk.length || entry.size + chunk.length > 32 * MiB) throw Error('每份设计稿最多 32 MB。');
    entry.chunks.push(chunk);
    entry.size += chunk.length;
    uploads.set(token,entry);
  }
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => remove(token), 5 * 60_000).unref();
  if (action === 'append') return {token, size:entry.size};
  if (action !== 'render' || !Number.isSafeInteger(page) || page < 1) throw Error('请选择有效页码。');
  if (rendering) throw Error('正在渲染其他设计稿，请稍后重试。');
  entry.sealed = rendering = true;
  try { return await render(entry,page); }
  finally { rendering = false; }
}
