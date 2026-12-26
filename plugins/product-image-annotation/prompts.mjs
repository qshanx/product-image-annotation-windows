import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const dir = path.join(process.env.PRODUCT_IMAGE_DATA, 'prompts');
const validId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const presetIds = new Set(['split-colors', 'clarity', 'cutout', 'watermark']);
async function read(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

// Each saved phrase belongs to the local plugin profile, independently of any order.
export async function prompts({action, id, name, text, revision}) {
  await mkdir(dir, {recursive: true, mode: 0o700});
  if (action === 'list') {
    const files = (await readdir(dir)).filter(f => f.endsWith('.json') &&
      (validId.test(f.slice(0, -5)) || presetIds.has(f.slice(0, -5))));
    const saved = await Promise.all(files.map(f => read(path.join(dir, f))));
    const items = saved.filter(item => !presetIds.has(item.id)).sort((a, b) => b.updated - a.updated);
    return {items, overrides:saved.filter(item => presetIds.has(item.id))};
  }
  if (!['create', 'update', 'remove'].includes(action)) throw new Error('请选择提示词操作。');
  if (action === 'create') id = randomUUID();
  if (typeof id !== 'string' || (!validId.test(id) && !presetIds.has(id))) throw new Error('请选择常用提示词。');
  const file = path.join(dir, id + '.json');
  const temp = file + '.tmp';
  if (action !== 'remove' && (typeof name !== 'string' || !name.trim() || name.length > 40 ||
      typeof text !== 'string' || !text.trim() || text.length > 1000)) {
    throw new Error('请填写标题（40 字内）和常用要求（1000 字内）。');
  }
  const item = action === 'remove' ? {} : {id, name: name.trim(), text: text.trim(), updated: Date.now(), revision:randomUUID()};
  try {
    await writeFile(temp, JSON.stringify(item), {flag:'wx', mode:0o600});
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('此提示词正在保存，请稍后再试。');
    throw error;
  }
  let moved = false;
  try {
    if (action !== 'create') {
      const current = await read(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
      const firstOverride = !current && presetIds.has(id) && action === 'update' && revision === undefined;
      if (!firstOverride && (!current || current.revision !== revision)) throw new Error('常用提示词已变化，请重新打开后再试。');
    }
    if (action === 'remove') await rm(file);
    else {
      await rename(temp, file);
      moved = true;
    }
    return {id};
  } finally {
    if (!moved) await rm(temp, {force:true});
  }
}
