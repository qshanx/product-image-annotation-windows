import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const dir = path.join(process.env.PRODUCT_IMAGE_DATA, 'prompts');
const validId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
async function read(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

// Each saved phrase belongs to the local plugin profile, independently of any order.
export async function prompts({action, id, name, text, revision}) {
  await mkdir(dir, {recursive: true, mode: 0o700});
  if (action === 'list') {
    const files = (await readdir(dir)).filter(f => f.endsWith('.json') && validId.test(f.slice(0, -5)));
    const items = await Promise.all(files.map(f => read(path.join(dir, f))));
    return {items: items.sort((a, b) => b.updated - a.updated)};
  }
  if (!['create', 'update', 'remove'].includes(action)) throw new Error('请选择提示词操作。');
  if (action === 'create') id = randomUUID();
  if (typeof id !== 'string' || !validId.test(id)) throw new Error('请选择常用提示词。');
  const file = path.join(dir, id + '.json');
  const temp = file + '.tmp';
  if (action !== 'remove' && (typeof name !== 'string' || !name.trim() || name.length > 40 ||
      typeof text !== 'string' || !text.trim() || text.length > 500)) {
    throw new Error('请填写标题（40 字内）和常用要求（500 字内）。');
  }
  const item = action === 'remove' ? {} : {id, name: name.trim(), text: text.trim(), updated: Date.now(), revision:randomUUID()};
  try {
    await writeFile(temp, JSON.stringify(item), {flag:'wx', mode:0o600});
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('此提示词正在保存，请稍后再试。');
    throw error;
  }
  try {
    if (action !== 'create') {
      const current = await read(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
      if (!current || current.revision !== revision) throw new Error('常用提示词已变化，请重新打开后再试。');
    }
    if (action === 'remove') await rm(file);
    else await rename(temp, file);
    return {id};
  } finally {
    await rm(temp, {force:true});
  }
}
