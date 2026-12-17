import { checkForUpdate, updateStatus } from './auto-update.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import sharp from 'sharp';
import { prompts } from './prompts.mjs';
import { exportFinal } from './export.mjs';
import { applyLocalEdit, isWholeImage, maxEditPixels, prepareLocalEdit, readAnnotations, saveEditInputs } from './local-edit.mjs';

const resourceUri = 'ui://product-image-annotation/canvas.html';
const uiType = 'text/html;profile=mcp-app';
const maxBytes = 8 * 1024 * 1024;
const maxReferencePixels = 40_000_000;
const jobs = path.join(process.env.PRODUCT_IMAGE_DATA, 'annotation-prototype');
const jobPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const title = '商品图标注';
const outputName = '修改终稿.png';
const { version, name: pluginName } = JSON.parse(await readFile(new URL('./plugin.json', import.meta.url), 'utf8'));
// An open session may outlive its versioned plugin directory during a local upgrade.
// Serve the UI that matches this process, including when the panel is reopened.
const [template, script] = await Promise.all(['./画布预览.html', './annotation.js'].map(file => readFile(new URL(file, import.meta.url), 'utf8')));
const canvasHtml = template.replace('<script src="./annotation.js" defer></script>', () => '<script>' + script + '</script>');

const string = { type: 'string' };
const input = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const choice = (...values) => ({ type: 'string', enum: values });
const jobInput = input({ id: string }, ['id']);
const appOnly = { ui: { visibility: ['app'] } };
const readOnly = { readOnlyHint: true, openWorldHint: false };
const assets = { source: 'source.png', reference: 'reference.png', result: outputName };
const maxReferences = 4;
const refIndex = { type: 'integer', minimum: 0, maximum: maxReferences - 1 };
const refFile = index => index ? 'reference-' + (index + 1) + '.png' : assets.reference;
// Never load code from a neighbouring version or cross marketplace boundaries.
async function localVersions() {
  const folder = fileURLToPath(new URL('.', import.meta.url));
  const parent = path.dirname(folder);
  const current = { running: version, update: updateStatus() };
  if (path.basename(folder) !== version || path.basename(parent) !== pluginName) return current;
  const versions = (await readdir(parent, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && /^\d+\.\d+\.\d+$/.test(entry.name))
    .map(entry => entry.name).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  for (const candidate of versions) {
    try {
      const manifest = JSON.parse(await readFile(path.join(parent, candidate, 'plugin.json'), 'utf8'));
      if (manifest.name === pluginName && manifest.version === candidate) return { ...current, cached: candidate };
    } catch { /* A partially downloaded or retired version is not a usable manifest. */ }
  }
  return current;
}

const tools = [
  {
    name: 'check_product_image_update',
    description: '仅核对商品图标注自身来源，已连接官方仓库时通过 Codex 刷新市场。',
    inputSchema: input({ manual: { type: 'boolean' } }),
    _meta: appOnly,
  },
  {
    name: 'product_image_local_versions',
    description: '只读核对当前服务和本机同一插件缓存中的版本号。',
    inputSchema: input({}), annotations: readOnly, _meta: appOnly,
  },
  {
    name: 'product_image_prompts',
    description: '在本机管理常用要求，只保存标题和文字。',
    inputSchema: input({action: choice('list','create','update','remove'), id:string, revision:string, name:string, text:string}, ['action']),
    _meta: appOnly,
  },
  {
    name: 'export_product_image_final',
    description: '仅响应用户在本机画布中对当前终稿的保存、打开和定位操作。',
    inputSchema: input({id:string, action:choice('save','saveAs','open','reveal','source')}, ['id','action']),
    _meta: appOnly,
  },
  {
    name: 'open_product_image_annotation',
    title,
    description: '在当前 Codex 对话打开商品图标注画布。提供标注单编号可打开指定历史单。',
    inputSchema: input({ id: string }),
    annotations: readOnly,
    _meta: {
      ui: { resourceUri },
      'openai/ui': { entrypoints: [{ type: 'thread' }], preferredModelDisplayMode: 'fullscreen' },
    },
  },
  {
    name: 'product_image_draft',
    description: '仅在当前对话保存、恢复或移除未提交的本机草稿，不发起修图。',
    inputSchema: input({
      action: choice('read', 'list', 'save', 'clear'), slot: string, revision: string, state: string, source: string, reference: string, followId: string,
    }, ['action']),
    _meta: appOnly,
  },
  {
    name: 'product_image_reference',
    description: '分张保存或读取当前对话的参考图，避免多张原图塞入同一个请求。',
    inputSchema: input({ action: choice('save', 'read'), image: string, token: string }, ['action']),
    _meta: appOnly,
  },
  {
    name: 'prepare_product_image_edit',
    description: '保存原图、选区、批注和可选参考图。',
    inputSchema: input({
      id: string, source: string, mask: string, annotations: string, name: string, instruction: string,
      forceNew: { type: 'boolean' }, continuation: { type: 'boolean' },
      reference: string, referenceName: string,
      from: input({ id: string, asset: choice('source', 'result') }, ['id', 'asset']),
      referenceFrom: string,
      references: { type: 'array', maxItems: maxReferences, items: input({
        name: string, purpose: string, token: string, from: string, index: refIndex,
      }, ['name']) },
    }, ['annotations']),
    _meta: appOnly,
  },
  {
    name: 'get_product_image_edit',
    description: '查看标注单状态，或找回这条对话的最近标注单。',
    inputSchema: input({ id: string }),
    annotations: readOnly,
    _meta: appOnly,
  },
  {
    name: 'get_product_image_edit_asset',
    description: '读取标注单的预览或终稿文件。',
    inputSchema: input({
      id: string, asset: choice('source', 'result', 'reference'), mode: choice('preview', 'download'), index: refIndex,
    }, ['id', 'asset', 'mode']),
    annotations: readOnly,
    _meta: appOnly,
  },
  {
    name: 'claim_product_image_edit_send',
    description: '仅允许一个画布首次投递这张已保存的标注单。不会代发聊天消息。',
    inputSchema: jobInput,
    _meta: appOnly,
  },
  {
    name: 'set_product_image_edit_status',
    description: '画布确认已发到对话时标记 submitted。确定本单无法生成或合成终稿时，标记 failed 并给出可以据此重试的原因。',
    inputSchema: input({ id: string, status: choice('submitted', 'failed'), reason: string, onlyIfPrepared: { type: 'boolean' } }, ['id', 'status']),
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'read_product_image_edit',
    description: '读取这单原图、局部裁片、选区指引、参考图和批注。使用内置 ImageGen 执行局部修改。',
    inputSchema: jobInput,
  },
  {
    name: 'finish_product_image_edit',
    description: '把 Codex ImageGen 的候选图按该单选区回贴，保存全尺寸终稿，并同步给原画布。',
    inputSchema: input({ id: string, candidatePath: string }, ['id', 'candidatePath']),
  },
];

const asText = text => ({ type: 'text', text });
const success = (text, data) => ({ content: [asText(text)], ...(data && { structuredContent: data }) });
const raster = bytes => sharp(bytes, { limitInputPixels: maxEditPixels });
const optional = promise => promise.catch(error => {
  if (error.code === 'ENOENT') return undefined;
  throw error;
});

function threadId(meta) {
  let turn = meta?.['x-codex-turn-metadata'];
  if (typeof turn === 'string') {
    try { turn = JSON.parse(turn); } catch { turn = undefined; }
  }
  const id = turn?.thread_id ?? turn?.threadId ?? meta?.thread_id ?? meta?.threadId ?? meta?.['openai/threadId'];
  return typeof id === 'string' && jobPattern.test(id) ? id : undefined;
}

function directory(id) {
  if (typeof id !== 'string' || !jobPattern.test(id)) throw new Error('标注单编号无效。');
  return path.join(jobs, id);
}

function decode(value) {
  if (typeof value !== 'string' || !value || value.length > Math.ceil(maxBytes / 3) * 4) {
    throw new Error('请选择不超过 8 MB 的图片。');
  }
  const bytes = Buffer.from(value, 'base64');
  if (!bytes.length || bytes.length > maxBytes) throw new Error('图片数据无效或超过 8 MB。');
  return bytes;
}

const readJson = async file => JSON.parse(await readFile(file, 'utf8'));
const cleanLabel = (value, fallback = '商品图') => {
  const name = typeof value === 'string' ? path.basename(value.trim()).replace(/[\p{Cc}]/gu, '').slice(0, 120) : '';
  return name || fallback;
};

async function loadJob(id, thread) {
  const dir = directory(id);
  const saved = await optional(readJson(path.join(dir, 'job.json')));
  if (saved?.thread && thread && saved.thread !== thread) throw new Error('这张标注单属于另一条对话。');
  const [annotations, result, failure, processing, submitted, dispatch] = await Promise.all([
    readJson(path.join(dir, 'annotations.json')),
    optional(stat(path.join(dir, outputName))),
    optional(readJson(path.join(dir, 'failed.json'))),
    optional(stat(path.join(dir, 'processing'))),
    optional(stat(path.join(dir, 'submitted'))),
    optional(stat(path.join(dir, 'dispatch'))),
  ]);
  const dimensions = saved ?? await raster(path.join(dir, 'source.png')).metadata();
  return {
    dir, saved, result, id, annotations, width: dimensions.width, height: dimensions.height,
    name: saved?.name ?? '商品图',
    referenceName: saved?.referenceName,
    references: saved?.references ?? (saved?.referenceName ? [{ name: saved.referenceName, purpose: '' }] : []),
    createdAt: saved?.createdAt ?? (await stat(dir)).birthtimeMs,
    status: result ? 'complete' : failure ? 'failed' : processing ? 'processing' : submitted || !saved ? 'submitted' : 'prepared',
    dispatchPending: Boolean(dispatch && !submitted && !processing && !failure && !result),
    reason: failure?.reason,
  };
}

function publicJob(job) {
  const { id, annotations, width, height, name, referenceName, createdAt, status, reason } = job;
  return { id, annotations, previousId: job.saved?.previousId, instruction: job.saved?.instruction, width, height, name, referenceName, createdAt,
    ...(job.references.length && { references: job.references }),
    status, reason, dispatchPending: status === 'prepared' ? job.dispatchPending : undefined, downloadInPanel: Boolean(job.result?.size <= maxBytes) };
}

function completedEntry(thread, fingerprint) {
  if (!jobPattern.test(thread ?? '') || !/^[0-9a-f]{64}$/.test(fingerprint ?? '')) return undefined;
  return path.join(jobs, '.completed', thread, fingerprint);
}

async function writeCache(file, value) {
  const temporary = file + '-' + randomUUID();
  try {
    await writeFile(temporary, value, { mode: 0o600, flag: 'wx' });
    await rename(temporary, file);
  } catch {
    // Cache writes do not determine whether a result is available.
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

// The host can deliver a message without returning an acknowledgement. Keep the
// claim across panels and restarts until a receipt, a read or a result arrives.
async function claimSend(id, thread) {
  const job = await loadJob(id, thread);
  let claimed = false;
  if (job.status === 'prepared' && !job.dispatchPending) {
    try {
      await writeFile(path.join(job.dir, 'dispatch'), '', { flag: 'wx', mode: 0o600 });
      claimed = true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  const current = publicJob(await loadJob(id, thread));
  const send = claimed && current.status === 'prepared';
  return success(send ? '可以发送' : '已核对原单，不重复发送', { ...current, send });
}

async function writeStatus(job, status, reason) {
  if (!job.saved || job.status === 'complete' || job.status === status) return;
  if (status === 'submitted' && job.status !== 'prepared') return;
  if (status === 'processing' && job.status === 'failed') return;
  const name = status === 'failed' ? 'failed.json' : status;
  const contents = status === 'failed' ? JSON.stringify({ reason }) : '';
  const temp = path.join(job.dir, '.status-' + randomUUID());
  try {
    await writeFile(temp, contents, { mode: 0o600, flag: 'wx' });
    await link(temp, path.join(job.dir, name)).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
  } finally {
    await rm(temp, { force: true });
  }
}

function stagedReference(thread, token) {
  if (!thread || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw new Error('请重新添加参考图。');
  return path.join(jobs, '.drafts', thread, token + '.ref');
}

async function referenceAsset({ action, image, token }, thread) {
  if (!thread) throw new Error('无法确认参考图所属对话。');
  const bytes = action === 'save' ? decode(image) : await readFile(stagedReference(thread, token));
  const info = await sharp(bytes, { limitInputPixels: maxReferencePixels }).metadata();
  if (!['png', 'jpeg', 'webp'].includes(info.format)) throw new Error('参考图须为 PNG、JPG 或 WebP。');
  if (action === 'read') return { content: [{ type: 'image', mimeType: 'image/' + info.format, data: bytes.toString('base64') }] };
  if (action !== 'save') throw new Error('参考图操作无效。');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const file = stagedReference(thread, digest);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID();
  try {
    await writeFile(tmp, bytes, { flag: 'wx', mode: 0o600 });
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
  return success('已保存参考图', { token: digest });
}

async function referenceFiles(list, thread) {
  if (!Array.isArray(list) || list.length > maxReferences) throw new Error('每单最多添加 4 张参考图。');
  const files = [];
  for (const ref of list) {
    if (!thread || !ref || typeof ref.name !== 'string' || (ref.purpose !== undefined &&
        (typeof ref.purpose !== 'string' || ref.purpose.length > 120)) || Boolean(ref.from) === Boolean(ref.token)) {
      throw new Error('参考图信息不完整，请重新添加。');
    }
    let file;
    if (ref.from) {
      const prior = await loadJob(ref.from, thread);
      if (!Number.isInteger(ref.index) || !prior.references[ref.index]) throw new Error('原单缺少这张参考图。');
      file = path.join(prior.dir, refFile(ref.index));
    } else file = stagedReference(thread, ref.token);
    if (!(await optional(stat(file)))?.isFile()) throw new Error('找不到参考图 ' + (files.length + 1) + '，请重新添加。');
    files.push(file);
  }
  return files;
}

// The original draft.json remains readable. New canvases get separate manifests.
async function draftEntries(dir) {
  const entries = [];
  for (const name of await optional(readdir(dir)) ?? []) {
    const slot = name === 'draft.json' ? '' : name.slice(6, -5);
    if (name !== 'draft.json' && (!jobPattern.test(slot) || name !== 'draft-' + slot + '.json')) continue;
    const data = await optional(readJson(path.join(dir, name)));
    if (data) entries.push({ slot, ...data });
  }
  return entries.sort((a,b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

async function discardUnusedReferences(dir, thread, old, keep = []) {
  let remaining;
  for (const {token} of old?.state?.references ?? []) {
    if (token && !keep.some(ref => ref.token === token)) {
      // Identical reference images share a content-addressed file.
      remaining ??= await draftEntries(dir);
      if (remaining.some(d => d.state.references?.some(ref => ref.token === token))) continue;
      await rm(stagedReference(thread, token), { force: true }).catch(() => {});
    }
  }
}

// Keep image bytes separate. A brush movement only replaces the small state file.
async function draft({ action, slot = '', revision = '', state, source, reference, followId }, thread) {
  if (!thread) throw new Error('无法确认当前对话，草稿未保存。');
  // Keep unfinished follow-ups with their own completed order, never in the
  // shared editor draft. An old panel may only clear its own revision.
  if (followId) {
    const job = await loadJob(followId, thread);
    if (job.status !== 'complete') throw new Error('请等本单终稿完成。');
    const file = path.join(job.dir, 'follow.json');
    const old = await optional(readJson(file));
    if (action === 'read') return success('已读取续修草稿', old ?? {});
    if (revision !== (old?.revision ?? '')) throw new Error('另一画布已更新这份续修草稿。');
    if (action === 'clear') {
      await rm(file, {force:true});
      return success('已清除续修草稿', {});
    }
    if (action !== 'save' || typeof state !== 'string' || state.length > 4000) throw new Error('续修草稿无效。');
    const {text, target} = JSON.parse(state);
    if (typeof text !== 'string' || text.length > 500 || typeof target !== 'string' || !/^[0-7]?$/.test(target)) throw new Error('续修要求无效。');
    const next = {revision:randomUUID(), state:{text, target}};
    const tmp = file + '.' + next.revision;
    await writeFile(tmp,JSON.stringify(next),{flag:'wx',mode:0o600});
    await rename(tmp,file);
    return success('已存续修草稿',{revision:next.revision});
  }
  const dir = path.join(jobs, '.drafts', thread);
  if (action === 'list') {
    const drafts = (await draftEntries(dir)).map(({slot, state, updatedAt}) => ({
      slot, name: state.photo.name, updatedAt,
      summary: (state.annotations.find(a => a.text?.trim())?.text || state.instruction).slice(0, 70),
    }));
    return success('已读取草稿列表', { drafts });
  }
  if (action === 'read' && slot === 'latest') slot = (await draftEntries(dir))[0]?.slot ?? '';
  if (typeof slot !== 'string' || (slot && !jobPattern.test(slot))) throw new Error('草稿编号无效。');
  const manifest = path.join(dir, slot ? 'draft-' + slot + '.json' : 'draft.json');
  const old = await optional(readJson(manifest));
  const file = id => path.join(dir, id + '.image');
  if (action === 'read') {
    if (!old) return success('暂无草稿', {});
    const data = { slot, state: old.state, revision: old.revision };
    for (const key of ['source', 'reference']) {
      if (old[key]) data[key] = await readFile(file(old[key]), 'base64');
    }
    return success('已读取本机草稿', data);
  }
  if (revision !== (old?.revision ?? '')) throw new Error('另一画布已更新草稿。请重开画布，避免覆盖。');
  if (action === 'clear') {
    await rm(manifest, { force: true });
    for (const asset of [old?.source, old?.reference]) if (asset) await rm(file(asset), { force: true });
    await discardUnusedReferences(dir, thread, old);
    return success('已移除草稿', {});
  }
  if (action !== 'save' || typeof state !== 'string' || state.length > 480000) throw new Error('草稿过大，请减少笔画。');
  const next = JSON.parse(state);
  if (!next?.photo || typeof next.instruction !== 'string' || next.instruction.length > 500 ||
      !Array.isArray(next.annotations)) throw new Error('草稿内容不完整。');
  if (next.references !== undefined) {
    if (next.reference) throw new Error('参考图信息冲突。');
    await referenceFiles(next.references, thread);
  }
  if (next.annotations.length) readAnnotations(JSON.stringify(next.annotations), 'draft');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const saved = { revision: randomUUID(), updatedAt: Date.now(), state: next };
  const temp = path.join(dir, saved.revision + '.tmp');
  const created = [];
  try {
    for (const [key, value] of [['source', source], ['reference', reference]]) {
      if (key === 'reference' && !next.reference) continue;
      if (value === undefined) {
        if (!old?.[key]) throw new Error('草稿缺少图片，请重新选择。');
        saved[key] = old[key];
        continue;
      }
      const bytes = decode(value);
      const metadata = await sharp(bytes, { limitInputPixels: key === 'source' ? maxEditPixels : maxReferencePixels }).metadata();
      if (!['jpeg', 'png', 'webp'].includes(metadata.format)) throw new Error('草稿图片格式不支持。');
      saved[key] = randomUUID();
      await writeFile(file(saved[key]), bytes, { flag: 'wx', mode: 0o600 });
      created.push(file(saved[key]));
    }
    await writeFile(temp, JSON.stringify(saved), { flag: 'wx', mode: 0o600 });
    await rename(temp, manifest);
  } catch (error) {
    await Promise.all([temp, ...created].map(name => rm(name, { force: true })));
    throw error;
  }
  for (const key of ['source', 'reference']) {
    if (old?.[key] && saved[key] !== old[key]) await rm(file(old[key]), { force: true }).catch(() => {});
  }
  await discardUnusedReferences(dir, thread, old, next.references);
  return success('草稿已保存', { revision: saved.revision });
}

async function prepare({ id = randomUUID(), source, mask, annotations, name, reference, referenceName, from, referenceFrom, references = [],
  instruction = '', forceNew = false, continuation = false }, thread) {
  if (typeof instruction !== 'string' || instruction.length > 500) throw new Error('修改要求限 500 字。');
  instruction = instruction.trim();
  const points = readAnnotations(annotations, instruction);
  if (points.every(item => item.role === 'protect')) throw new Error('请先框出要修改的位置。');
  if (!Array.isArray(references) || references.length > maxReferences) throw new Error('每单最多添加 4 张参考图。');
  if ((reference && referenceFrom) || (references.length && (reference || referenceFrom))) throw new Error('参考图来源冲突。');
  const parts = [source, mask, annotations, name, reference, referenceName, from, referenceFrom];
  if (references.length) parts.push(references.map(ref => [ref.name, ref.purpose ?? '', ref.token, ref.from, ref.index]));
  if (instruction) {
    // Older mixed requests could be completed without the shared instruction.
    parts.push(instruction);
    if (points.some(item => item.text.trim())) parts.push('combined-instructions-v2');
  }
  const fingerprint = createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  if (continuation) {
    if (!thread || !from || from.asset !== 'result' || source) throw new Error('请选择同一对话内的成图。');
    const parent = await loadJob(from.id,thread);
    const shape = ({text, ...region}) => JSON.stringify(region);
    const locked = items => JSON.stringify(items.filter(p => p.role === 'protect').map(shape));
    const edits = points.filter(p => p.role !== 'protect');
    if (parent.references.length && referenceFrom !== parent.id &&
        (references.length !== parent.references.length || references.some((ref, index) =>
          ref.from !== parent.id || ref.index !== index || ref.purpose !== parent.references[index].purpose))) {
      throw new Error('续修需要保留原单的所有参考图和用途。');
    }
    if (!parent.result || locked(points) !== locked(parent.annotations) || edits.length !== 1 ||
        !parent.annotations.some(a => a.role !== 'protect' && shape(a) === shape(edits[0]))) {
      throw new Error('原修改范围或保护框发生变化，请重新打开这单。');
    }
    // One explicit follow-up per parent, region and request, even across panels.
    const key = createHash('sha256').update(JSON.stringify([thread,from.id,points,instruction])).digest('hex');
    id = [key.slice(0,8),key.slice(8,12),key.slice(12,16),key.slice(16,20),key.slice(20,32)].join('-');
  }
  const dir = directory(id);
  const repeat = async () => {
    if (!await optional(stat(dir))) return undefined;
    const previous = await optional(loadJob(id, thread));
    if (!previous) return undefined;
    if (previous.saved?.fingerprint !== fingerprint) throw new Error('这条标注单已保存为另一份草稿。');
    return success('已保存标注单', { id, status: previous.status, references: previous.references });
  };
  const existing = await repeat();
  if (existing) return existing;
  if (Boolean(from) === Boolean(source)) throw new Error('请选择一张原图。');

  if (points.length > 1 && points.some(isWholeImage)) throw new Error('整图和局部选区请分开提交。');
  const whole = mask === undefined && points.length === 1 && isWholeImage(points[0]);
  const selection = whole ? undefined : decode(mask);
  const entry = !forceNew && completedEntry(thread, fingerprint);
  if (entry) {
    const priorId = await optional(readFile(entry, 'utf8'));
    if (priorId && jobPattern.test(priorId)) {
      const prior = await optional(loadJob(priorId, thread));
      if (prior?.result && prior.saved?.fingerprint === fingerprint) {
        return success('已找到相同请求的终稿', { ...publicJob(prior), reused: true });
      }
    }
  }
  let original = source && decode(source);
  let previous;
  if (from) {
    if (!['source', 'result'].includes(from.asset)) throw new Error('请选择原图或成图。');
    previous = await loadJob(from.id, thread);
    original = await readFile(path.join(previous.dir, assets[from.asset]));
  }
  const edit = await prepareLocalEdit(original, selection, points);
  const edits = points.filter(item => item.role !== 'protect');
  const request = (edits[0].text.trim() || instruction).trim();
  // Only opt into ink isolation for an unambiguous, single print request.
  // A compound request or an explicit substrate change uses regular compositing.
  let printBase;
  if (!whole && edits.length === 1 && !(instruction && edits[0].text.trim()) &&
      !/换色|改色|底色|背景|改成|改为|换成|调整颜色|材质|纹理|渐变|重绘|去掉|替换|[；;\n]/i.test(request)) {
    if (/^(?:[^，,。]*)(?:印上?|加上|添加|丝印)[^，,。]*(?:logo|标志|图案|商标|印花|图标)[。.]?$/i.test(request)) {
      printBase = 'source';
    } else if (from?.asset === 'result' && previous.saved?.printBase &&
        /小一点|大一点|放大|缩小|移动|挪|上移|下移|左移|右移/.test(request)) {
      const prior = previous.annotations.filter(a => a.role !== 'protect');
      const geometry = ({text, ...rest}) => JSON.stringify(rest);
      if (prior.length === 1 && geometry(edits[0]) === geometry(prior[0])) {
        printBase = previous.saved.printBase === 'source' ? previous.id : previous.saved.printBase;
      }
    }
  }
  if (referenceFrom) {
    const prior = await loadJob(referenceFrom, thread);
    if (!prior.references.length) throw new Error('原单缺少参考图。');
    references = prior.references.map((ref, index) => ({ ...ref, from: prior.id, index }));
  }
  const referencePaths = await referenceFiles(references, thread);
  const metadata = references.map(({name, purpose}) => ({
    name: cleanLabel(name, '参考图'), purpose: (purpose ?? '').trim(),
  }));
  if (reference) metadata.push({ name: cleanLabel(referenceName, '参考图'), purpose: '' });

  await mkdir(jobs, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(path.join(jobs, '.prepare-'));
  try {
    const { width, height } = edit.original.info;
    const job = {
      id, thread, fingerprint, width, height, name: cleanLabel(name), createdAt: Date.now(),
      instruction, whole, crop: edit.crop,
      previousId: from?.id, printBase,
      referenceName: metadata[0]?.name,
      references: metadata,
    };
    const files = { 'annotations.json': JSON.stringify(points), 'job.json': JSON.stringify(job) };
    if (!whole) files['mask.png'] = points.some(item => item.role === 'protect')
      ? await sharp({create:{width,height,channels:3,background:'#fff'}}).joinChannel(edit.alpha, {raw:{width,height,channels:1}}).png().toBuffer()
      : selection;
    for (const [index, ref] of metadata.entries()) {
      const output = path.join(staging, refFile(index));
      const bytes = reference ? decode(reference) : await readFile(referencePaths[index]);
      if (references[index]?.from) {
        await writeFile(output, bytes, { mode: 0o600 });
      } else {
        const image = sharp(bytes, { limitInputPixels: maxReferencePixels });
        const info = await image.metadata();
        if (!['png', 'jpeg', 'webp'].includes(info.format)) throw new Error(ref.name + ' 须为 PNG、JPG 或 WebP。');
        await writeFile(output, await image.autoOrient().png().toBuffer(), { mode: 0o600 });
      }
    }
    await saveEditInputs(staging, edit, points);
    // Publish the record and all of its inputs together.
    for (const [filename, contents] of Object.entries(files)) {
      await writeFile(path.join(staging, filename), contents, { mode: 0o600 });
    }
    try {
      await rename(staging, dir);
    } catch (error) {
      if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
      const prepared = await repeat();
      if (!prepared) throw error;
      return prepared;
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return success('已保存标注单', { id, status: 'prepared', references: metadata });
}

async function getJob({ id }, thread) {
  if (id) return success('已找到标注单', publicJob(await loadJob(id, thread)));
  if (!thread) return success('可用标注单编号找回', { jobs: [] });
  const entries = await optional(readdir(jobs, { withFileTypes: true })) ?? [];
  const recent = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !jobPattern.test(entry.name)) continue;
    const record = await optional(readJson(path.join(directory(entry.name), 'job.json')));
    if (record?.thread === thread) recent.push(record);
  }
  recent.sort((a, b) => b.createdAt - a.createdAt);
  const records = await Promise.all(recent.slice(0, 12).map(record => optional(loadJob(record.id, thread))));
  return success('当前对话的标注单', { jobs: records.filter(Boolean).map(publicJob) });
}

async function asset({ id, asset, mode, index = 0 }, thread) {
  if (!Object.hasOwn(assets, asset)) throw new Error('找不到该图。');
  const job = await loadJob(id, thread);
  if (asset === 'reference' && (!Number.isInteger(index) || !job.references[index])) throw new Error('找不到这张参考图。');
  const filename = path.join(job.dir, asset === 'reference' ? refFile(index) : assets[asset]);
  if (mode === 'preview') {
    const cached = path.join(job.dir, 'preview-' + asset + (asset === 'reference' && index ? '-' + (index + 1) : '') + '.webp');
    let preview = await optional(readFile(cached));
    if (!preview) {
      preview = await sharp(filename, { limitInputPixels: asset === 'reference' ? maxReferencePixels : maxEditPixels })
        .resize({ width: 1350, height: 1350, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 88 }).toBuffer();
      await writeCache(cached, preview);
    }
    return { content: [{ type: 'image', mimeType: 'image/webp', data: preview.toString('base64') }] };
  }
  if (mode !== 'download' || asset !== 'result' || !job.result) throw new Error('终稿还未生成。');
  if (job.result.size > maxBytes) throw new Error('终稿超过 8 MB，请从 Codex 回复中的链接下载全尺寸 PNG。');
  const name = job.name.replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]/g, '-') + '-修改图.png';
  return {
    content: [{ type: 'resource', resource: {
      uri: 'product-image-edit://download/' + encodeURIComponent(name), mimeType: 'image/png',
      blob: (await readFile(filename)).toString('base64'),
    } }],
  };
}

async function describe(id, thread) {
  const job = await loadJob(id, thread);
  const whole = Boolean(job.saved?.whole);
  const names = whole ? ['source.png'] : ['crop.png', 'selection-guide.png', 'source.png'];
  const files = Object.fromEntries(names.map(name => [name, path.join(job.dir, name)]));
  if (whole) files['crop.png'] = files['source.png'];
  const references = job.references.map((ref, index) => {
    const name = refFile(index);
    files[name] = path.join(job.dir, name);
    return { ...ref, path: files[name] };
  });
  const referenced_image_paths = [files['crop.png'], ...references.map(ref => ref.path)];
  if (!job.result) {
    for (const [index, ref] of references.entries()) {
      if (!(await optional(stat(ref.path)))?.isFile()) throw new Error('参考图 ' + (index + 1) + ' 缺失，请恢复原批注重新添加。');
    }
  }
  if (job.result) files[outputName] = path.join(job.dir, outputName);
  const instruction = job.saved?.instruction;
  const notes = [
    ...(instruction ? [(whole ? '整图要求：' : '共用要求：') + instruction] : []),
    ...job.annotations.map(({ text, role }, index) => (index + 1) + '. ' + (role === 'protect'
      ? '保护区，保持原像素不变' : text.trim() || '按共用要求修改')),
  ].join('\n');
  const crop = job.saved?.crop;
  await writeStatus(job, 'processing');
  return success([
    '标注单 ' + id, notes, JSON.stringify(files),
    job.result
      ? '已有终稿，请直接展示并提供文件下载链接。'
      : whole ? '整图任务。直接使用原图，保持原画幅及商品身份。'
        : '局部任务。先看编号指引，生成以无标记裁片为原图。仅在需要了解构图或材质时查看全图。绿色区域是回贴范围。',
    job.annotations.some(item => item.role === 'protect') && '保护框优先，已从绿色范围中扣除。仅修改绿色范围，不要改动留空的保护位置。',
    !job.result && crop && '候选图保持裁片构图与比例 ' + crop.width + ' × ' + crop.height + '。锁定未要求修改的商品轮廓、色号、字形、材质、光线和遮挡关系。',
    !job.result && !whole && '将选区内外相接的边缘逐条对齐，延续原来的宽度、纹理、高光和阴影。编号、箭头与绿色仅用于定位，不得出现在候选图。共用要求适用于所有选区，逐处核对后再交付。',
    ...references.map((ref, index) => '参考图 ' + (index + 1) + '（生图输入第 ' + (index + 2) + ' 张）' +
      refFile(index) + ' 用途：' + (ref.purpose || '按本单说明对照商品细节')),
    !job.result && references.length > 0 && '先逐张查看，再将下列列表完整传入同一次 ImageGen 调用。首张为干净底图，后续按顺序为全部参考图。不能仅用文字转述、拼图、漏图或将指引图混入；若无法完整传入，明确报错并标记失败。换标时按 product-logo-replace 核对字形、透视、材质和遮挡。\nreferenced_image_paths=' + JSON.stringify(referenced_image_paths),
    !job.result && '将本单要求合并成一次内置 ImageGen 请求，目标为一张候选图。核对指定修改与保留项后调用 finish_product_image_edit。只有定位到具体缺陷时才定向重试；无法完成时调用 set_product_image_edit_status 标记 failed 并注明原因。',
  ].filter(Boolean).join('\n'), { id, notes, files, references, referenced_image_paths });
}

async function finish({ id, candidatePath }, thread) {
  const job = await loadJob(id, thread);
  const output = path.join(job.dir, outputName);
  const done = () => success('已合成终稿。请在当前回复中展示图片并附下载链接，文件路径为 ' + output, { id, output });
  if (job.result) return done();
  if (typeof candidatePath !== 'string' || !path.isAbsolute(candidatePath)) throw new Error('请提供 Codex 保存的候选图路径。');
  const candidate = await realpath(candidatePath);
  const generated = path.join(process.env.CODEX_HOME || path.join(homedir(), '.codex'), 'generated_images', job.saved?.thread ?? thread ?? '');
  const roots = await Promise.all([job.dir, generated].map(root => optional(realpath(root))));
  if (!roots.some(root => root && candidate.startsWith(root + path.sep))) {
    throw new Error('候选图须来自当前 Codex 对话的生图目录或这次标注单素材目录。');
  }
  const candidateInfo = await stat(candidate);
  if (!candidateInfo.isFile() || candidateInfo.size > 20 * 1024 * 1024) throw new Error('候选图超过 20 MB。');
  const [source, mask, edited] = await Promise.all([
    readFile(path.join(job.dir, assets.source)), job.saved?.whole ? undefined : readFile(path.join(job.dir, 'mask.png')), readFile(candidate),
  ]);
  if (mask && edited.equals((await optional(readFile(path.join(job.dir, 'selection-guide.png')))) ?? Buffer.alloc(0))) {
    throw new Error('选区指引不能作为终稿，请使用无标记的改图结果。');
  }
  const edit = await prepareLocalEdit(source, mask, job.annotations);
  let base;
  if (job.saved?.printBase === 'source') base = edit.original.data;
  else if (job.saved?.printBase) {
    const parent = await loadJob(job.saved.printBase, thread);
    if (parent.width === job.width && parent.height === job.height) {
      base = await sharp(path.join(parent.dir, assets.source)).ensureAlpha().raw().toBuffer();
    }
  }
  const image = await applyLocalEdit(edited, edit, base);
  const temporary = path.join(job.dir, randomUUID() + '.png');
  try {
    await writeFile(temporary, image, { mode: 0o600, flag: 'wx' });
    await link(temporary, output).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
  } finally {
    await rm(temporary, { force: true });
  }
  const entry = completedEntry(job.saved?.thread, job.saved?.fingerprint);
  if (entry) {
    // The output is already durable. A failed index update can only cause a cache miss.
    await mkdir(path.dirname(entry), { recursive: true, mode: 0o700 }).then(() =>
      writeCache(entry, id)).catch(() => {});
  }
  return done();
}

async function respond({ method, params = {} }) {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: params.protocolVersion, capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'product-image-annotation', version },
      };
    case 'tools/list': return { tools };
    case 'resources/list': return { resources: [{ uri: resourceUri, name: title, mimeType: uiType }] };
    case 'resources/templates/list': return { resourceTemplates: [] };
    case 'resources/read': {
      if (params.uri !== resourceUri) throw new Error('找不到该画布资源。');
      return { contents: [{ uri: resourceUri, mimeType: uiType, text: canvasHtml }] };
    }
    case 'tools/call': {
      const args = params.arguments ?? {};
      const thread = threadId(params._meta);
      switch (params.name) {
        case 'check_product_image_update':
          checkForUpdate(version, args.manual === true);
          return success('检查更新', await localVersions());
        case 'product_image_local_versions':
          return success('本机版本', await localVersions());
        case 'product_image_prompts':
          return success('常用提示词', await prompts(args));
        case 'export_product_image_final': {
          if (!thread) throw new Error('无法核实当前对话，请回到原对话保存。');
          const job = await loadJob(args.id, thread);
          if (!job.result) throw new Error('这单还没有终稿。');
          return success('终稿文件', await exportFinal(job, args.action));
        }
        case 'open_product_image_annotation': {
          checkForUpdate(version);
          if (args.id) await loadJob(args.id, thread);
          return success('已打开商品图标注。', { ...(args.id && { id: args.id }) });
        }
        case 'prepare_product_image_edit': return prepare(args, thread);
        case 'product_image_draft': return draft(args, thread);
        case 'product_image_reference': return referenceAsset(args, thread);
        case 'get_product_image_edit': return getJob(args, thread);
        case 'get_product_image_edit_asset': return asset(args, thread);
        case 'claim_product_image_edit_send': return claimSend(args.id, thread);
        case 'set_product_image_edit_status': {
          if (!['submitted', 'failed'].includes(args.status)) throw new Error('标注单状态无效。');
          const job = await loadJob(args.id, thread);
          if (args.onlyIfPrepared && job.status !== 'prepared') return getJob({ id: args.id }, thread);
          const reason = args.status === 'failed'
            ? String(args.reason ?? '').replace(/[\p{Cc}]/gu, ' ').trim().slice(0, 500) || 'Codex 还未交付这次修改。'
            : undefined;
          await writeStatus(job, args.status, reason);
          return getJob({ id: args.id }, thread);
        }
        case 'read_product_image_edit': return describe(args.id, thread);
        case 'finish_product_image_edit': return finish(args, thread);
        default: throw new Error('找不到该工具。');
      }
    }
    default: throw new Error('不支持该 MCP 请求。');
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  let request;
  try { request = JSON.parse(line); } catch { continue; }
  if (request.id === undefined) continue;
  const envelope = { jsonrpc: '2.0', id: request.id };
  try {
    process.stdout.write(JSON.stringify({ ...envelope, result: await respond(request) }) + '\n');
  } catch (error) {
    const message = error.code === 'ENOENT' ? '找不到标注单或图像文件。' : error.message;
    const reply = request.method === 'tools/call'
      ? { result: { content: [asText(message)], isError: true } } : { error: { code: -32603, message } };
    process.stdout.write(JSON.stringify({ ...envelope, ...reply }) + '\n');
  }
}
