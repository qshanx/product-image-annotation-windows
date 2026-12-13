import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import sharp from 'sharp';
import { applyLocalEdit, isWholeImage, maxEditPixels, prepareLocalEdit, readAnnotations, saveEditInputs } from './local-edit.mjs';

const resourceUri = 'ui://product-image-annotation/canvas.html';
const uiType = 'text/html;profile=mcp-app';
const maxBytes = 8 * 1024 * 1024;
const maxReferencePixels = 40_000_000;
const jobs = path.join(process.env.PRODUCT_IMAGE_DATA, 'annotation-prototype');
const jobPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const title = '商品图标注';
const outputName = '修改终稿.png';
const { version } = JSON.parse(await readFile(new URL('./plugin.json', import.meta.url), 'utf8'));

const string = { type: 'string' };
const input = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const choice = (...values) => ({ type: 'string', enum: values });
const jobInput = input({ id: string }, ['id']);
const appOnly = { ui: { visibility: ['app'] } };
const readOnly = { readOnlyHint: true, openWorldHint: false };
const assets = { source: 'source.png', reference: 'reference.png', result: outputName };
const tools = [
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
    name: 'prepare_product_image_edit',
    description: '保存原图、选区、批注和可选参考图。',
    inputSchema: input({
      id: string, source: string, mask: string, annotations: string, name: string, instruction: string,
      forceNew: { type: 'boolean' },
      reference: string, referenceName: string,
      from: input({ id: string, asset: choice('source', 'result') }, ['id', 'asset']),
      referenceFrom: string,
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
      id: string, asset: choice('source', 'result', 'reference'), mode: choice('preview', 'download'),
    }, ['id', 'asset', 'mode']),
    annotations: readOnly,
    _meta: appOnly,
  },
  {
    name: 'set_product_image_edit_status',
    description: '画布确认已发到对话时标记 submitted。确定本单无法生成或合成终稿时，标记 failed 并给出可以据此重试的原因。',
    inputSchema: input({ id: string, status: choice('submitted', 'failed'), reason: string }, ['id', 'status']),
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
  const [annotations, result, failure, processing, submitted] = await Promise.all([
    readJson(path.join(dir, 'annotations.json')),
    optional(stat(path.join(dir, outputName))),
    optional(readJson(path.join(dir, 'failed.json'))),
    optional(stat(path.join(dir, 'processing'))),
    optional(stat(path.join(dir, 'submitted'))),
  ]);
  const dimensions = saved ?? await raster(path.join(dir, 'source.png')).metadata();
  return {
    dir, saved, result, id, annotations, width: dimensions.width, height: dimensions.height,
    name: saved?.name ?? '商品图',
    referenceName: saved?.referenceName,
    createdAt: saved?.createdAt ?? (await stat(dir)).birthtimeMs,
    status: result ? 'complete' : failure ? 'failed' : processing ? 'processing' : submitted || !saved ? 'submitted' : 'prepared',
    reason: failure?.reason,
  };
}

function publicJob(job) {
  const { id, annotations, width, height, name, referenceName, createdAt, status, reason } = job;
  return { id, annotations, instruction: job.saved?.instruction, width, height, name, referenceName, createdAt,
    status, reason, downloadInPanel: Boolean(job.result?.size <= maxBytes) };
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

async function prepare({ id = randomUUID(), source, mask, annotations, name, reference, referenceName, from, referenceFrom,
  instruction = '', forceNew = false }, thread) {
  const dir = directory(id);
  if (typeof instruction !== 'string' || instruction.length > 500) throw new Error('修改要求限 500 字。');
  instruction = instruction.trim();
  const points = readAnnotations(annotations, instruction);
  const parts = [source, mask, annotations, name, reference, referenceName, from, referenceFrom];
  if (instruction) {
    // Older mixed requests could be completed without the shared instruction.
    parts.push(instruction);
    if (points.some(item => item.text.trim())) parts.push('combined-instructions-v2');
  }
  const fingerprint = createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  const repeat = async () => {
    if (!await optional(stat(dir))) return undefined;
    const previous = await optional(loadJob(id, thread));
    if (!previous) return undefined;
    if (previous.saved?.fingerprint !== fingerprint) throw new Error('这条标注单已保存为另一份草稿。');
    return success('已保存标注单', { id, status: previous.status });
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
  if (from) {
    if (!['source', 'result'].includes(from.asset)) throw new Error('请选择原图或成图。');
    const parent = await loadJob(from.id, thread);
    original = await readFile(path.join(parent.dir, assets[from.asset]));
  }
  const edit = await prepareLocalEdit(original, selection);
  let extra;
  if (reference && referenceFrom) throw new Error('一次可附一张参考图。');
  if (referenceFrom) {
    const prior = await loadJob(referenceFrom, thread);
    extra = await readFile(path.join(prior.dir, assets.reference));
    referenceName = prior.referenceName;
  } else if (reference) {
    const image = sharp(decode(reference), { limitInputPixels: maxReferencePixels });
    const info = await image.metadata();
    if (!['png', 'jpeg', 'webp'].includes(info.format)) throw new Error('参考图须为 PNG、JPG 或 WebP。');
    extra = await image.autoOrient().png().toBuffer();
  }

  await mkdir(jobs, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(path.join(jobs, '.prepare-'));
  try {
    const { width, height } = edit.original.info;
    const job = {
      id, thread, fingerprint, width, height, name: cleanLabel(name), createdAt: Date.now(),
      instruction, whole, crop: edit.crop,
      previousId: from?.id,
      referenceName: extra ? cleanLabel(referenceName, '参考图') : undefined,
    };
    const files = { 'annotations.json': JSON.stringify(points), 'job.json': JSON.stringify(job) };
    if (!whole) files['mask.png'] = selection;
    if (extra) files[assets.reference] = extra;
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
  return success('已保存标注单', { id, status: 'prepared' });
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

async function asset({ id, asset, mode }, thread) {
  if (!Object.hasOwn(assets, asset)) throw new Error('找不到该图。');
  const job = await loadJob(id, thread);
  const filename = path.join(job.dir, assets[asset]);
  if (mode === 'preview') {
    const cached = path.join(job.dir, 'preview-' + asset + '.webp');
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
  if (job.referenceName) files['reference.png'] = path.join(job.dir, assets.reference);
  if (job.result) files[outputName] = path.join(job.dir, outputName);
  const instruction = job.saved?.instruction;
  const notes = [
    ...(instruction ? [(whole ? '整图要求：' : '共用要求：') + instruction] : []),
    ...job.annotations.map(({ text }, index) => (index + 1) + '. ' + (text.trim() || '按共用要求修改')),
  ].join('\n');
  const crop = job.saved?.crop;
  await writeStatus(job, 'processing');
  return success([
    '标注单 ' + id, notes, JSON.stringify(files),
    job.result
      ? '已有终稿，请直接展示并提供文件下载链接。'
      : whole ? '整图任务。直接使用原图，保持原画幅及商品身份。'
        : '局部任务。先看编号指引，生成以无标记裁片为原图。仅在需要了解构图或材质时查看全图。绿色区域是回贴范围。',
    !job.result && crop && '候选图保持裁片构图与比例 ' + crop.width + ' × ' + crop.height + '。锁定未要求修改的商品轮廓、色号、字形、材质、光线和遮挡关系。',
    !job.result && !whole && '将选区内外相接的边缘逐条对齐，延续原来的宽度、纹理、高光和阴影。编号、箭头与绿色仅用于定位，不得出现在候选图。共用要求适用于所有选区，逐处核对后再交付。',
    job.referenceName && '参考图用于对照说明中的颜色、样式或原商标。换标时按 product-logo-replace Skill 核对原稿字形、透视、材质和遮挡。',
    !job.result && '将本单要求合并成一次内置 ImageGen 请求，目标为一张候选图。核对指定修改与保留项后调用 finish_product_image_edit。只有定位到具体缺陷时才定向重试；无法完成时调用 set_product_image_edit_status 标记 failed 并注明原因。',
  ].filter(Boolean).join('\n'), { id, notes, files });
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
  const image = await applyLocalEdit(edited, await prepareLocalEdit(source, mask));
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
      const [html, script] = await Promise.all(['./画布预览.html', './annotation.js'].map(file => readFile(new URL(file, import.meta.url), 'utf8')));
      const text = html.replace('<script src="./annotation.js" defer></script>', () => '<script>' + script + '</script>');
      return { contents: [{ uri: resourceUri, mimeType: uiType, text }] };
    }
    case 'tools/call': {
      const args = params.arguments ?? {};
      const thread = threadId(params._meta);
      switch (params.name) {
        case 'open_product_image_annotation': {
          if (args.id) await loadJob(args.id, thread);
          return success('已打开商品图标注。', { ...(args.id && { id: args.id }) });
        }
        case 'prepare_product_image_edit': return prepare(args, thread);
        case 'get_product_image_edit': return getJob(args, thread);
        case 'get_product_image_edit_asset': return asset(args, thread);
        case 'set_product_image_edit_status': {
          if (!['submitted', 'failed'].includes(args.status)) throw new Error('标注单状态无效。');
          const job = await loadJob(args.id, thread);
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
