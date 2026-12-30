import {chatTool,prepareChat,deliverChat} from './trade-chat.mjs';
import {readProduct} from './skills/read-1688-product/scripts/offer.mjs';
import {tradeRequest,tradeStage,normalizeWhite,composeTrade} from './trade.mjs';
import { inspectionSchema, inspectParts, inspectionSheet, partChecks, protectScene } from './product-detail.mjs';
import { checkForUpdate, updateStatus, installedCanvas } from './auto-update.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, link, open, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import sharp from 'sharp';
import { prompts } from './prompts.mjs';
import { vectorize } from './vector.mjs';
import { designReference } from './design-reference.mjs';
import { exportSet, exportFinal, exportVector, openVector } from './export.mjs';
import { detailPoints, assessResult, applyLocalEdit, restoreRoundPrint, isWholeImage, maxEditPixels, prepareLocalEdit, readAnnotations, saveEditInputs } from './local-edit.mjs';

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
const scenePrefix = /^智能场景｜([^\n]{1,32})(?:\n|$)/u;
const refIndex = { type: 'integer', minimum: 0, maximum: maxReferences - 1 };
const refFile = index => index ? 'reference-' + (index + 1) + '.png' : assets.reference;
// An acknowledged canvas is shared by new panels of this service. Existing panels opt in individually.
let active = { version, html: canvasHtml };
const staged = new Map();
async function canvasUpdate(args, thread) {
  if (!thread) throw Error('无法核实当前对话。');
  if (args.action === 'commit') {
    const entry = staged.get(thread);
    if (!entry || entry.token !== args.token || entry.expires < Date.now()) throw Error('请重新检查更新。');
    staged.delete(thread);
    if (entry.version.localeCompare(active.version, 'en', { numeric: true }) > 0) active = {version:entry.version, html:entry.html};
    return success('画布已切换', {version:active.version});
  }
  if (args.action !== 'load' || typeof args.target !== 'string') throw Error('更新请求无效。');
  let ui;
  try { ui = await installedCanvas(args.target, version); }
  catch { throw Error('尚未核实新版来源和完整性，原画布已保留。请稍后重试。'); }
  if (!ui) throw Error('新版包含后台变更。草稿已保留，请重启 Codex 后使用。');
  for (const [key, entry] of staged) if (entry.expires < Date.now()) staged.delete(key);
  const token = randomUUID();
  const html = ui.template.replace('<script src="./annotation.js" defer></script>', () => '<script>' + ui.script + '</script>');
  staged.set(thread, {version:ui.version, html, token, expires:Date.now() + 60000});
  return success('已校验新版画布', {...ui, token});
}

async function localVersions() {
  const folder = fileURLToPath(new URL('.', import.meta.url));
  const parent = path.dirname(folder);
  const current = { running: active.version, update: updateStatus() };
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
  chatTool,
  {
    name:'read_1688_product',
    description:'在普通聊天只读查询一个 1688 商品链接或编号的主图、款式、颜色、尺码和图片地址。不同属性分组独立。filter 用空格分隔同一选项内的关键词。有 nextOffset 则可翻页。需要浏览器时只核对同一商品的可见信息。不会打开画布或生图。',
    inputSchema:input({url:{type:'string',maxLength:4096},filter:{type:'string',maxLength:100},
      offset:{type:'integer',minimum:0,maximum:5000},limit:{type:'integer',minimum:1,maximum:50},refresh:{type:'boolean'}},['url']),
    annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:true},
  },
  {name:'trade_product_set',description:'读取公开 1688 商品或已保存页面的款式、预览同规格商品或创建外贸套图。',
    inputSchema:input({action:choice('lookup','saved','preview','make'),url:string,page:string,token:string,group:{type:'integer'},indices:{type:'array',items:{type:'integer'}},process:string,position:string,angle:{type:'number'},length:{type:'number'},width:{type:'number'},height:{type:'number'},depth:{type:'number'},ink:string,logo:string,common:string,target:{type:'integer'}},['action']),_meta:appOnly},
  {name:'compose_trade_set',description:'外贸套图专用。白底款和场景完成后传入第一条单号，按实物合成丝印、尺寸和 1000 像素首图，返回独立 PNG 路径。placement 是首张白底图上实物的可印区域，左上角 x,y 和宽高 w,h 均为整张图的比例。proof 先预览，不交付。',inputSchema:input({id:string,proof:{type:'boolean'},placement:input({x:{type:'number'},y:{type:'number'},w:{type:'number'},h:{type:'number'}},['x','y','w','h'])},['id'])},
  {
    name: 'open_product_vector',
    description: '打开本对话刚保存的矢量文件，或在所在文件夹中选中它。',
    inputSchema: input({token:string,action:choice('open','reveal')},['token','action']),
    _meta: appOnly,
  },
  {
    name: 'product_design_reference',
    description: '仅在本机读取设计稿，按页渲染参考图。关闭后释放原稿。',
    inputSchema: input({action:choice('append','render','close'),token:string,kind:choice('svg','pdf','ai','psd'),
      data:string,offset:{type:'integer',minimum:0},page:{type:'integer',minimum:1}}, ['action']),
    _meta: appOnly,
  },
  {
    name: 'vectorize_product_logo',
    description: '用原图在本机描摹平面标志。仅显式选择导出格式时保存文件。',
    inputSchema: input({source:string, from:input({id:string,asset:choice('source','result')},['id','asset']), name:string, inks:{type:'array',items:string,maxItems:12},
      digest:string,format:choice('svg','pdf','eps')}),
    _meta: appOnly,
  },
  {
    name: 'product_image_canvas_update',
    description: '切换到本机已安装且通过校验的兼容画布。',
    inputSchema: input({action: choice('load','commit'), target:string, token:string}, ['action']),
    _meta: appOnly,
  },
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
    inputSchema: input({id:string, action:choice('save','saveAs','open','reveal','source','saveSet')}, ['id','action']),
    _meta: appOnly,
  },
  {
    name: 'open_product_image_annotation',
    title,
    description: '在当前 Codex 对话打开商品图标注画布。提供标注单编号可打开指定历史单。交付单张或整套终稿时，传任一对应单号 id 和 view=gallery，一次展示同批图片和逐图修改按钮。',
    inputSchema: input({ id: string, view: choice('gallery') }),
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
      id: string, asset: choice('source', 'result', 'reference'), mode: choice('preview', 'download', 'detail', 'thumbnail'), index: refIndex, offset: { type:'integer',minimum:0 },
    }, ['id', 'asset', 'mode']),
    annotations: readOnly,
    _meta: appOnly,
  },
  {
    name: 'claim_product_image_edit_send',
    description: '仅允许一个画布首次投递这张已保存的标注单。不会代发聊天消息。',
    inputSchema: input({id:string,retry:{type:'boolean'}},['id']),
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
    description: '读取本单原图和细节近景。首次传 id，按实图识别后用 id 和 parts 再读一次，核对部件近景并取得本单生成要求。不要重复生成。',
    inputSchema: input({id:string, parts:inspectionSchema, keepProduct:{type:'boolean',description:'仅确认原角度、不透明、单个实物、只换环境或同时仅修改单个矩形框内时为 true。透明、反光、换视角、改款或无法确定时为 false。'}},['id']),
  },
  {
    name: 'finish_product_image_edit',
    description: '保存 Codex ImageGen 终稿并同步给原画布。仅 composeCover 单直接传 id 合成，其他单须传 candidatePath。局修按选区回贴，场景与批注联合单保留完整成图，仅恢复明确的保护框。',
    inputSchema: input({ id: string, candidatePath: string, inspectionId:string,
      partResults:{type:'array',maxItems:6,items:choice('符合','异常','看不清'),description:'按本单部件清单顺序逐一对照候选图。未核对请省略，不得推测。'},
      detailReview: { type:'string', maxLength:240, description:'按实图写下品类、场景及核对过的可见配件、文字和纹理，有不确定处明确写出。' } }, ['id']),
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
  let quality = result && await optional(readJson(path.join(dir, 'quality.json')));
  const mode = saved?.mode ?? (saved?.whole ? 'whole' : 'local');
  if (result && mode !== 'local' && !quality) {
    // The PNG may become visible before its optional quality report.
    const { width, height } = await raster(path.join(dir, outputName)).metadata();
    if (width !== saved.width || height !== saved.height) {
      quality = { width, height, sourceWidth: saved.width, sourceHeight: saved.height, outside: null };
    }
  }
  return {
    quality, mode,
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
  // Preserve the exact public shape of pre-mode records during marketplace upgrades.
  const dispatchPending = process.platform === 'win32' && !job.saved?.mode && status !== 'prepared' ? undefined : job.dispatchPending;
  return { id, mode: job.saved?.mode, annotations, previousId: job.saved?.previousId, instruction: job.saved?.instruction, width, height, name, referenceName, createdAt,
    ...(job.references.length && { references: job.references }),
    ...(job.quality && { quality:job.quality }), status, reason, dispatchPending, downloadInPanel: Boolean(job.result?.size <= maxBytes) };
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
async function claimSend(id, thread, retry) {
  const job = await loadJob(id, thread);
  if (retry && thread && job.saved?.thread === thread && job.status === 'failed' && suite(job)) {
    // Only one panel can move this specific failure into a new attempt.
    try { await rename(path.join(job.dir,'failed.json'),path.join(job.dir,'.retried-'+randomUUID())); }
    catch(e){if(e.code!=='ENOENT')throw e;return success('已在重试',{...publicJob(await loadJob(id,thread)),send:false});}
    await writeFile(path.join(job.dir,'submitted'),'',{mode:0o600});
    const current=await loadJob(id,thread);
    return success('已认领这张重试',{...publicJob(current),send:!current.result});
  }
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
    if (typeof text !== 'string' || text.length > 1000 || typeof target !== 'string' || !/^[0-7]?$/.test(target)) throw new Error('续修要求无效。');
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
  if (!next?.photo || typeof next.instruction !== 'string' || next.instruction.length > 1000 ||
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

// A second action in a keep clause must not silently suppress part of the edit.
function preservesDetails(part) {
  const match = /^(?:保留|保持|不改变)(.+?)(?:不变)?[。.]?$/.exec(part);
  if (!match) return false;
  const detail = /^(?:原有|原本|原来|自然)?(?:[黑白灰银金红橙黄绿青蓝紫粉]色)?(?:拉链|织带|包身|杯身|杯盖|面料|金属)?(?:的)?(?:齿纹|织纹|纹路|纹理|光影|光泽|反光|高光|阴影|颜色|原色|底色|字形|描边|轮廓|线条|图案|细节|结构|质感|材质|五金|拉头|配件|背景|拉链|织带|杯盖|包身|杯身|吸管)$/;
  return match[1].split(/、|和|与|及|并保留|并保持/).every(term => detail.test(term.trim()));
}

function printOnly(request) {
  const clauses = request.split(/[，,]/).map(part => part.trim()).filter(Boolean);
  const print = part => /^(?:请)?(?:只|仅)?(?:(?:给|在)(?:[黑白灰银金红橙黄绿青蓝紫粉]色)?(?:杯身|杯面|包身|正面|背面|选区|框内)(?:正中|中央|中间|上)?)?(?:印上?|加上|添加|丝印)(?:[黑白灰银金红橙黄绿青蓝紫粉]色|参考图的)?\s*(?:logo|标志|图案|商标|印花|图标)[。.]?$/i.test(part);
  return clauses.filter(print).length === 1 && clauses.every(part =>
    print(part) || preservesDetails(part) ||
    /^(?:(?:沿|贴合)(?:杯身|杯面|曲面)(?:透视|弧度)?|按原稿|用参考图(?:的[\w -]{0,48}原稿)?)[。.]?$/.test(part));
}

// Only opt into neutral-pixel protection for explicitly named hue-to-hue
// changes with a preservation clause. Leave gray products and compound edits alone.
function colorOnly(request) {
  const [change, ...keep] = request.split(/[，,]/).map(part => part.trim());
  return keep.length > 0 && keep.every(preservesDetails) &&
    !/[；;\n]|同时|另外|以及|并且|再把|再将|再加|渐变|换背景|改背景|涂|去掉|删除|移除|擦除/.test(change) &&
    /^(?:请)?(?:只|仅)?(?:把|将)?[深浅亮暗酒天宝墨湖玫]?[红橙黄绿青蓝紫粉]色[^，。；、和与色]{0,18}(?:改为|改成|换成|变成)[深浅亮暗酒天宝墨湖玫]{0,2}[红橙黄绿青蓝紫粉]色$/.test(change);
}

async function prepare({ id = randomUUID(), source, mask, annotations, name, reference, referenceName, from, referenceFrom, references = [],
  instruction = '', forceNew = false, continuation = false }, thread) {
  if (typeof instruction !== 'string' || instruction.length > 1000) throw new Error('修改要求限 1000 字。');
  instruction = instruction.trim();
  const points = readAnnotations(annotations, instruction);
  if (points.length > 1 && points.some(isWholeImage)) throw new Error('整图和局部选区请分开提交。');
  const whole = mask === undefined && points.length === 1 && isWholeImage(points[0]);
  if (points[0].setPlan && !continuation && !suite({annotations:points,id,saved:{whole}})) throw Error('套图信息不完整，请重新选择。');
  const scene = scenePrefix.exec(instruction)?.[1];
  if (instruction.startsWith('智能场景｜') && !scene?.trim()) throw new Error('请重新选择智能场景。');
  if (instruction === '智能场景｜自定义') throw new Error('请写下自定义场景。');
  const mode = whole ? 'whole' : scene ? 'scene-local' : 'local';
  const edits = points.filter(item => item.role !== 'protect');
  if (!edits.length && mode !== 'scene-local') throw new Error('请先框出要修改的位置。');
  if (mode === 'scene-local' && edits.some(item => !item.text.trim())) throw new Error('请逐处写下局部修改要求，保护区无需填写。');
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
    if (suite(parent)) {
      delete points[0].setPlan;
      delete points[0].batchIds;
    }
    id = [key.slice(0,8),key.slice(8,12),key.slice(12,16),key.slice(16,20),key.slice(20,32)].join('-');
  }
  const dir = directory(id);
  const repeat = async () => {
    if (!await optional(stat(dir))) return undefined;
    const previous = await optional(loadJob(id, thread));
    if (!previous) return undefined;
    if (previous.saved?.fingerprint !== fingerprint) throw new Error('这条标注单已保存为另一份草稿。');
    return success('已保存标注单', { id, mode: previous.mode, status: previous.status, references: previous.references });
  };
  const existing = await repeat();
  if (existing) return existing;
  if (Boolean(from) === Boolean(source)) throw new Error('请选择一张原图。');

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
  }
  const batchRoot = previous && whole && from.asset === 'source' && thread &&
    previous.saved?.thread === thread && (splitOrder(previous) || (suite(previous) &&
      JSON.stringify(points[0].setPlan)===JSON.stringify(previous.annotations[0].setPlan))) &&
    points[0].batchIds?.[0] === previous.id && points[0].batchIds.includes(id) &&
    JSON.stringify(points[0].batchIds) === JSON.stringify(previous.annotations[0].batchIds) &&
    JSON.stringify(points[0].batchLabels) === JSON.stringify(previous.annotations[0].batchLabels);
  if (from && !batchRoot) original = await readFile(path.join(previous.dir, assets[from.asset]));
  const edit = batchRoot ? null : await prepareLocalEdit(original, selection, points, mode);
  const request = (edits[0]?.text.trim() || instruction).trim();
  const singleEdit = mode === 'local' && edits.length === 1 && !(instruction && edits[0].text.trim());
  const isolateColor = singleEdit && !edits[0].scanRows && colorOnly(request);
  let printBase;
  if (singleEdit && !isolateColor &&
      !/换色|改色|底色|背景|改成|改为|换成|调整颜色|材质|纹理|渐变|重绘|去掉|替换|[；;\n]/i.test(request)) {
    if (printOnly(request)) {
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
    const { width, height } = batchRoot ? previous : edit.original.info;
    const job = {
      id, thread, fingerprint, width, height, name: cleanLabel(name), createdAt: Date.now(),
      instruction, mode, whole, crop: batchRoot ? previous.saved.crop : edit.crop,
      previousId: batchRoot ? previous.saved.previousId : from?.id, printBase,
      ...(isolateColor && { isolateColor }),
      details: batchRoot ? previous.saved.details : detailPoints(edit, points),
      referenceName: metadata[0]?.name,
      references: metadata,
    };
    if (whole && from?.asset === 'source' && thread && previous.saved?.thread === thread &&
        !points[0].batchIds && splitOrder(previous) && instruction.includes('统一正方形白底')) {
      job.splitRetry = true;
    }
    const files = { 'annotations.json': JSON.stringify(points), 'job.json': JSON.stringify(job) };
    if (!whole) files['mask.png'] = mode === 'local' && points.some(item => item.role === 'protect')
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
    // Each colour keeps its own file but uses the exact normalized first input.
    if (batchRoot) await copyFile(path.join(previous.dir, assets.source), path.join(staging, assets.source));
    else await saveEditInputs(staging, edit, points);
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
  return success('已保存标注单', { id, mode, status: 'prepared', references: metadata });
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

async function asset({ id, asset, mode, index = 0, offset }, thread) {
  if (!Object.hasOwn(assets, asset)) throw new Error('找不到该图。');
  const job = await loadJob(id, thread);
  if (asset === 'reference' && (!Number.isInteger(index) || !job.references[index])) throw new Error('找不到这张参考图。');
  const filename = path.join(job.dir, asset === 'reference' ? refFile(index) : assets[asset]);
  if (mode === 'detail') {
    // Whole base64 triples let the client concatenate chunks without padding.
    const chunk = 3 * 1024 * 1024;
    if (asset === 'reference' || (asset === 'result' && !job.result) ||
        !Number.isSafeInteger(offset) || offset < 0 || offset % chunk) throw Error('无法读取该单的细节。');
    const handle = await open(filename, 'r');
    try {
      const {size}=await handle.stat();
      if (offset >= size || size > 72 * 1024 * 1024) throw Error('细节文件大小异常。');
      const bytes=Buffer.alloc(Math.min(chunk, size-offset));
      const {bytesRead}=await handle.read(bytes, 0, bytes.length, offset);
      if (bytesRead!==bytes.length) throw Error('细节文件读取不完整。');
      return success('已读取原尺寸细节', {offset, next:offset+bytesRead, size, data:bytes.toString('base64')});
    } finally { await handle.close(); }
  }
  if (mode === 'thumbnail') {
    if (!thread || job.saved?.thread !== thread || asset !== 'result' || !job.result)
      throw Error('当前对话没有这张终稿。');
    const thumb = await sharp(filename, {limitInputPixels:maxEditPixels})
      .resize(640,640,{fit:'inside',withoutEnlargement:true}).webp({quality:88}).toBuffer();
    return {content:[{type:'image',mimeType:'image/webp',data:thumb.toString('base64')}]};
  }
  if (mode === 'preview') {
    // Use the identical final file for preview and download when it fits the panel.
    if ((asset === 'result' && job.result?.size <= maxBytes) ||
        (asset === 'source' && (await stat(filename)).size <= maxBytes)) {
      return { content: [{ type: 'image', mimeType: 'image/png', data: (await readFile(filename)).toString('base64') }] };
    }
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

function regionHint(item, job) {
  const crop = job.saved?.crop;
  if (!crop || job.saved.whole) return '';
  const pos = ([x,y]) => {
    const u = (x * job.width - crop.left) / crop.width;
    const v = (y * job.height - crop.top) / crop.height;
    if (u < 0 || u > 1 || v < 0 || v > 1) return '位于裁片外';
    return (u * 100).toFixed(1) + '%，' + (v * 100).toFixed(1) + '%';
  };
  const [a,b] = item.points;
  if (item.tool === 'arrow' || item.tool === 'point') {
    const tip = item.tool === 'arrow';
    const size = Math.max(1, Math.round(item.diameter * job.width));
    return (tip ? '箭头尖端（' : '点中心（') + pos(tip ? b : a) + '），直径约 ' + size + ' px';
  }
  if (item.tool === 'brush') {
    if (job.mode === 'scene-local') {
      const strokes = [item, ...(item.strokes ?? [])];
      const bounds = lines => {
        let left = 1, top = 1, right = 0, bottom = 0;
        for (const { points, diameter } of lines) {
          const dx = diameter / 2, dy = dx * job.width / job.height;
          for (const [x, y] of points) {
            left = Math.min(left, x - dx); top = Math.min(top, y - dy);
            right = Math.max(right, x + dx); bottom = Math.max(bottom, y + dy);
          }
        }
        return '（' + pos([Math.max(0,left), Math.max(0,top)]) + '）至（' +
          pos([Math.min(1,right), Math.min(1,bottom)]) + '）';
      };
      const erased = strokes.filter(s => s.erase);
      // Keep prompt size bounded even for hundreds of smart-selection scan lines.
      const sample = (items, count) => items.length <= count ? items :
        Array.from({ length: count }, (_, i) => items[Math.round(i * (items.length - 1) / (count - 1))]);
      const paths = sample(strokes, 8);
      if (erased.length && !paths.some(s => s.erase)) paths.push(erased[0]);
      paths.sort((a,b) => strokes.indexOf(a) - strokes.indexOf(b));
      const geometry = paths.map(s => (s.erase ? '擦除' : '涂选') +
        Math.max(1, Math.round(s.diameter * job.width)) + 'px ' +
        sample(s.points, 8).map(p => '(' + pos(p) + ')').join('→')).join('；');
      return (item.scanRows ? '智能选区' : '涂选') + '外接范围' + bounds(strokes.filter(s => !s.erase)) +
        (erased.length ? '，扣除擦除笔迹，擦除范围' + bounds(erased) : '') +
        '。按笔迹定位，不填满外接框。轨迹采样（笔宽与中心线）' + geometry;
    }
    if (item.scanRows) return '智能选区';
    if (item.strokes?.some(stroke => stroke.erase)) return '涂选范围（已扣除擦除部分）';
    const end = item.points.at(-1);
    return '涂选起点（' + pos(a) + '）' + (end === a ? '' : '，到（' + pos(end) + '）') +
      '，笔宽约 ' + Math.max(1, Math.round(item.diameter * job.width)) + ' px' +
      (item.strokes?.length ? '，包括后续补涂范围' : '');
  }
  const radians = (item.angle || 0) * Math.PI / 180;
  const dx = (b[0] - a[0]) * job.width, dy = (b[1] - a[1]) * job.height;
  const w = Math.abs(dx * Math.cos(radians) + dy * Math.sin(radians));
  const h = Math.abs(dy * Math.cos(radians) - dx * Math.sin(radians));
  return '框中心（' + pos([(a[0]+b[0])/2, (a[1]+b[1])/2]) + '），范围约 ' +
    Math.max(1, Math.round(w)) + ' × ' + Math.max(1, Math.round(h)) + ' px' +
    (item.angle ? '，顺时针角度 ' + item.angle + '°' : '');
}

function suite(job) {
  const {batchIds:ids,setPlan:plan,batchLabels}=job.annotations[0]??{};
  return job.saved?.whole && !batchLabels && Array.isArray(ids) && ids.length>=2 && ids.length<=(plan?.trade?20:9) &&
    ids.includes(job.id) && new Set(ids).size===ids.length && ids.every(id=>typeof id==='string'&&jobPattern.test(id)) &&
    Array.isArray(plan?.labels) && plan.labels.length===ids.length &&
    plan.labels.every(label=>typeof label==='string' && (plan.trade ? /^(?:[一-龥]{2,18}|UV 印刷效果)$/ : /^[一-龥]{2,8}$/).test(label)) &&
    (!plan.labels.includes('组合首图') || (plan.labels.indexOf('组合首图')===ids.length-1 &&
      ['白底主图','使用场景'].every(label=>plan.labels.includes(label)))) &&
    Number.isInteger(plan.returnIndex) && plan.returnIndex>=0 && plan.returnIndex<ids.length;
}

function suiteKind(job) {
  if (!suite(job)) return;
  const {batchIds,setPlan}=job.annotations[0];
  return setPlan.labels[batchIds.indexOf(job.id)];
}

// Restore only a confirmed, original-colour round imprint. Leave requests for
// recolouring or special treatments to the model and the normal detail review.
function originalImprint(job) {
  if (suiteKind(job)!=='标志丝印' || job.references.length!==1 || job.references[0].purpose!=='LOGO' ||
      !/-矢量\.svg$/i.test(job.references[0].name)) return false;
  const extra=job.annotations[0].text.split('本张要求优先：')[1]?.trim();
  const changes=/换色|改色|改为|改成|换成|单色|黑白|反色|镭雕|浮雕|烫金|压印|刺绣|渐变|透明|旋转|翻转|镜像/;
  if (extra) return /^(?:请)?(?:使用|保持|保留|按|用)?原色/.test(extra) && !changes.test(extra);
  const brief=job.saved?.instruction?.trim();
  if (!brief) return true;
  // A blank colour and process entry leaves the template's original-ink default in force.
  return /^\s*LOGO\s*颜色\s*[：:]\s*\[\s*(?:原色)?\s*\]\s*$/im.test(brief) &&
    /^\s*LOGO\s*工艺\s*[：:]\s*\[\s*(?:丝印)?\s*\]\s*$/im.test(brief) &&
    !changes.test(brief);
}

async function suiteMembers(job,thread,cover=false) {
  if (!thread || !suite(job) || job.saved.thread!==thread) throw Error('请从当前对话的套图记录打开。');
  const {batchIds:ids,setPlan:plan}=job.annotations[0];
  const members=await Promise.all((cover?ids.slice(0,-1):ids).map(id=>loadJob(id,thread)));
  if (!members.every(m=>m.saved?.thread===thread && suite(m) && m.result &&
      JSON.stringify(m.annotations[0].batchIds)===JSON.stringify(ids) &&
      JSON.stringify(m.annotations[0].setPlan)===JSON.stringify(plan)))
    throw Error('本套文件尚未齐全，请查看各张状态。');
  return members;
}

async function saveSuite(job,thread) {
  return exportSet(await suiteMembers(job,thread),job.annotations[0].setPlan.labels);
}

// Use only the completed files from this set. Never ask a model to redraw
// the supplied mark, retype a label or invent another colour for the cover.
async function composeCover(job,thread) {
  const members=await suiteMembers(job,thread,true);
  const pick=kind=>members.filter(m=>suiteKind(m)===kind);
  const main=pick('白底主图'),scene=pick('使用场景')[0],printed=pick('标志丝印')[0];
  const overlays=[];
  async function place(m,x,y,w,h,trim) {
    const src=sharp(path.join(m.dir,outputName),{limitInputPixels:maxEditPixels});
    if(trim)src.trim({background:'#fff',threshold:12});
    const {data,info}=await src.resize(w,h,{fit:'inside'}).png().toBuffer({resolveWithObject:true});
    overlays.push({input:data,left:x+Math.floor((w-info.width)/2),top:y+Math.floor((h-info.height)/2)});
  }
  const hero=printed||main[0];
  const variants=main.filter(m=>m!==hero);
  await place(hero,32,42,468,916,true);
  await place(scene,514,46,454,variants.length?454:908,false);
  if(variants.length) {
    const cols=Math.min(variants.length,3),rows=Math.ceil(variants.length/cols);
    const w=Math.floor(460/cols),h=Math.floor(410/rows);
    for(const [i,m] of variants.entries())await place(m,510+i%cols*w,543+Math.floor(i/cols)*h,w-12,h-10,true);
  }
  return sharp({create:{width:1000,height:1000,channels:3,background:'#fff'}}).composite(overlays).png().toBuffer();
}

// A numbered shot list describes the entire order. Isolate this shot while
// keeping the unmodified brief in the draft and each saved job.
function shotBrief(text,kind) {
  if(!text || !kind)return text;
  const sections=[...text.matchAll(/^\s*\d+[.、．]\s*([^\n]+)\n/gm)];
  const title={'白底主图':/单品图|白底主图/,'使用场景':/场景图/,'标志丝印':/丝印|印标/,'尺寸示意':/尺寸/,'组合首图':/展示首图|组合首图/};
  if(!title[kind] || sections.length<3 || !sections.some(m=>title['组合首图'].test(m[1])))return text;
  const i=sections.findIndex(m=>title[kind].test(m[1]));
  if(i<0)return text;
  const header=text.slice(0,sections[0].index).trim().replace(/[^。\n]*以下文件[：:]$/,'').trim();
  const closing=text.slice(sections.at(-1).index).match(/\n\s*\n((?:每个文件|所有文件|所有图片|每张图片|逐张检查)[\s\S]+)$/)?.[1];
  return [header,text.slice(sections[i].index,sections[i+1]?.index).trim(),closing].filter(Boolean).join('\n');
}

function splitOrder(job) {
  if (job.saved?.whole && job.saved.splitRetry) return true;
  const first=job.annotations?.[0];
  return job.saved?.whole && Array.isArray(first?.batchIds) && first.batchIds.includes(job.id) &&
    Array.isArray(first.batchLabels) && first.batchLabels.length===first.batchIds.length;
}

async function describe({id, parts, keepProduct}, thread) {
  const job = await loadJob(id, thread);
  const whole = job.mode === 'whole';
  const joint = job.mode === 'scene-local';
  const names = whole || joint ? ['source.png'] : ['crop.png', 'selection-guide.png', 'source.png'];
  const files = Object.fromEntries(names.map(name => [name, path.join(job.dir, name)]));
  if (whole) files['crop.png'] = files['source.png'];
  const jointBrush = joint && job.annotations.some(item => item.tool === 'brush');
  if (jointBrush) {
    files['annotations.json'] = path.join(job.dir, 'annotations.json');
    files['mask.png'] = path.join(job.dir, 'mask.png');
  }
  const references = job.references.map((ref, index) => {
    const name = refFile(index);
    files[name] = path.join(job.dir, name);
    return { ...ref, path: files[name] };
  });
  const inputImage = joint ? files['source.png'] : files['crop.png'];
  const referenced_image_paths = [inputImage, ...references.map(ref => ref.path)];
  if (!job.result) {
    for (const [index, ref] of references.entries()) {
      if (!(await optional(stat(ref.path)))?.isFile()) throw new Error('参考图 ' + (index + 1) + ' 缺失，请恢复原批注重新添加。');
    }
  }
  if (job.result) files[outputName] = path.join(job.dir, outputName);
  const kind=suiteKind(job);
  if(!job.result && kind==='组合首图'){
    return success('本单是 1000 × 1000 组合首图。先完成本套前面的各张，再用当前 id 直接调用 finish_product_image_edit，无需候选图。',{id,composeCover:true,dependsOn:job.annotations[0].batchIds.slice(0,-1)});
  }
  const instruction = shotBrief(job.saved?.instruction,kind);
  const notes = [
    ...(instruction ? [(joint ? '场景要求：' : whole ? '整图要求：' : '共用要求：') + instruction] : []),
    ...job.annotations.map((item, index) => {
      const hint = regionHint(item, job);
      return (index + 1) + '. ' + (hint ? hint + ' · ' : '') + (item.role === 'protect'
        ? '保护区，保持原像素不变' : item.text.trim() || '按共用要求修改');
    }),
  ].join('\n');
  const crop = job.saved?.crop;
  const split = splitOrder(job);
  const scene = (whole || joint) && !split && !suite(job) && scenePrefix.exec(instruction)?.[1];
  const planFile=path.join(job.dir,'inspection.json');
  let plan;
  if (!job.result && job.saved?.crop) {
    if (parts!==undefined) {
      plan=inspectParts(parts,keepProduct,job,scene);
      await writeCache(planFile,JSON.stringify(plan));
      if ((await optional(readJson(planFile)))?.id!==plan.id) throw Error('部件清单未保存，请重读该单。');
    } else plan=await optional(readJson(planFile));
  }
  const spots=plan?.parts??job.saved?.details??[];
  const detailHint = spots.map(p =>
    Math.round(p.u*100)+'% × '+Math.round(p.v*100)+'%').join('、');
  const imagePrompt = job.result ? undefined : [
    kind && '本单只生成一张「'+kind+'」。按本张要求和指定参考图执行，不要在这张图内拼图、加编号或臆造数据。',
    kind==='标志丝印' && '先查看标志参考图，保持字形和方向。已有矢量转出的标志不再重新描摹。',
    suite(job) && job.annotations[0].setPlan.labels[job.annotations[0].batchIds.indexOf(id)]==='局部细节' && '只放大原图里真实存在的局部。构图外的部件留在画幅外，不要把它们挪到特写中。原有部件位置关系、间距和数量不变。',
    scene && (scene === '自动匹配'
      ? '先看图 1 的实物，按品类选一个真实使用场景。杯壶可用户外茶歇，箱包可用城市通勤，文具可用办公桌，其他商品按用途匹配。只使用一个合适场景。'
      : '为图 1 布置与商品用途相符的场景：' + scene + '。'),
    scene && (joint ? '在同一张图中设置场景并逐项落实下列批注。商品完整入镜，光线与场景自然融合，补足接触阴影。'
      : '只换环境，商品完整入镜。背景有自然景深，光线与产品一致，补足接触阴影。不得遮挡、复制或重新设计商品。用户补充的场景要求优先。'),
    '成片使用最高可用原生分辨率，主体对焦清晰，细小文字、拉链齿、缝线与纹理保持可辨。浅景深只用于背景，勿磨皮、涂抹、过度锐化或模拟低清压缩。用户明确的风格要求优先。',
    '先辨认原图的部件和材质，除用户指定的改动外，逐项保留可见配件、印字、针脚、扣件、开孔和连接关系。不得凭空添加看不清的文字。',
    split ? '从图 1 拆出下面指定的一件实物，正方形白底，按要求统一角度、方向和占比。不要拼图或混用相邻款的配色。'
      : joint ? '图 1 是干净全图（' + job.width + ' × ' + job.height + ' px）。坐标从整图左上角起，先横后纵。保持原画幅、商品位置、占比和视角。局部要求按编号对应，箭头只看尖端，保护区优先原位保留。'
      : whole ? '编辑图 1 的原图。除明确要求外，保持原画幅、商品位置、占比和视角。'
      : '仅局部修改图 1。坐标以图 1 左上角为原点，先横后纵。保持原构图' +
        (crop ? '和比例（' + crop.width + ' × ' + crop.height + ' px）' : '') +
        '，禁止移动、缩放或重裁底图。范围是可修改的上限，不必填满。',
    notes,
    ...(plan?.parts??[]).map(p=>'图 1 左 '+Math.round(p.u*100)+'% 上 '+Math.round(p.v*100)+'% · '+p.label+
      (p.intent==='待辨'?'看不清，沿用原状，不推断隐藏结构':('（'+p.intent+'）'+(p.basis>1?'依据图 '+p.basis+' · ':'')+p.fact))),
    plan?.enabled && (joint ? '只换背景并完成框内指定修改。框外实物不得改变，印花或颜色不得超出框。' : '只换背景。') +
      '以图 1 原位编辑，保持实物轮廓、角度、朝向、大小和未指定的颜色。主体前后均清晰，按原位置保留每条接缝、细小连接件和材质颗粒，不允许遮挡商品或新增同款。',
    ...references.map((ref, index) => '图 ' + (index + 2) + '（参考图 ' + (index + 1) + '）用途：' +
      (ref.purpose || '按本单要求对照细节')),
    references.length && '以图 1 为底图。参考图只提供指定内容，除明确要求外不移植其他物件、背景或版式。',
    job.saved?.printBase && '只改印花。字形、负空间与细线按原稿，沿表面透视，保留底材纹理和受光。除指定内容和原稿已有细节外，不另加底板、色块或描边。',
    !whole && '与原图接合的边缘、接缝和高光必须连续。禁止画出定位用的选框、箭头、涂选痕迹或编号。',
    '保留未指定变动的轮廓、原色、配件数量、遮挡关系、材质纹理和光影。原有文字和标志不得擅自重写或添字。',
  ].filter(Boolean).join('\n');
  await writeStatus(job, 'processing');
  const reply=success([
    '标注单 ' + id, job.result && notes, JSON.stringify(files),
    job.result
      ? '已有终稿，只展示并提供本单修改终稿.png 的下载链接，不要再次生成或使用候选图。'
      : 'ImageGen 编辑要求（imagePrompt）：\n' + imagePrompt,
    !job.result && detailHint && '近景从左到右、从上到下，对应图 1 的位置（从左、从上）'+detailHint+'。近景只看细节，禁止作为生成参考图。',
    !job.result && !plan && '先看图 1 全图与近景，再按同一 id 带 parts 调用 read_product_image_edit，记录 1–6 项实物证据（名称、数量或连接方式、位置、保留或修改或待辨）。参考图提供依据时用 basis 指明图号。再独立检查易遗漏的孔、拉头、接缝及文字。不要让用户填表。' +
      (joint ? '仅确认原角度、不透明非镜面单品、预设换景和单个普通矩形内修改时传 keepProduct=true。框内记录修改目标，框外逐一记录保留部件。' : '只在确认是原角度、不透明且只换环境时传 keepProduct=true。'),
    plan && '本单 inspectionId='+plan.id+'。逐项查看近景，必要时先修正清单。对照候选后在 finish_product_image_edit 传此 inspectionId 及同序 partResults。',
    !job.result && '看原图识别商品及关键部件，把实际可见的保留项写进本次 ImageGen 指令。对照候选逐项检查，发现漏件、错字或断线时针对性修正。调用 finish_product_image_edit 时在 detailReview 简述实图核对结果。',
    !job.result && jointBrush && '先按 annotations.json 中的完整逐笔轨迹、笔宽和擦除顺序核对 mask.png 与原图，在生成指令里补充实际选中的部件和形状。蒙版只作定位，不加入生成参考图。',
    !job.result && joint && '场景与批注联合生成。按干净全图的坐标识别每个目标，无法确认修改范围时 keepProduct=false，生成时只用 referenced_image_paths 中的干净全图和全部参考图。' +
      (references.length ? '' : '\nreferenced_image_paths=' + JSON.stringify(referenced_image_paths)),
    !job.result && job.mode === 'local' && '先对照编号指引和干净裁片，把每处位置落实到可见部件。绿色是扣除保护范围后的允许区域，箭头只看尖端。指引图不得作为模型输入。',
    !job.result && references.length > 0 && '先逐张查看，再将下列列表完整传入同一次 ImageGen 调用。首张为干净底图，后续按顺序为全部参考图。不能仅用文字转述、拼图、漏图或将指引图混入；若无法完整传入，明确报错并标记失败。换标时按 product-logo-replace 核对字形、透视、材质和遮挡。\nreferenced_image_paths=' + JSON.stringify(referenced_image_paths),
    !job.result && plan && '用 imagePrompt 和已核实的部件位置发起一次内置 ImageGen 请求，生成一张候选图。放大逐项检查修改、文字、细线和保留项。只有定位到具体缺陷时才定向重试。通过后调用 finish_product_image_edit，查看返回的 output，仅展示并链接这份终稿。无法完成时调用 set_product_image_edit_status 标记 failed 并注明原因。',
  ].filter(Boolean).join('\n'), { id, mode: job.mode, notes, files, references, referenced_image_paths,
    ...(job.result ? { output: files[outputName] } : { imagePrompt, detailHint, scene,
      ...(plan && {inspectionId:plan.id,parts:plan.parts,keepProduct:plan.enabled}) }) });
  if (!job.result && job.saved?.crop && spots.length) {
    reply.content.push(await inspectionSheet(inputImage,job.saved.crop,spots));
  }
  return reply;
}

async function finish({ id, candidatePath, detailReview, inspectionId, partResults }, thread, localComposition=false) {
  const job = await loadJob(id, thread);
  const output = path.join(job.dir, outputName);
  const done = async () => {
    const report = job.quality ?? await optional(readJson(path.join(job.dir, 'quality.json')));
    const weak = report?.landmarks?.filter(p=>p.weaker).length;
    const reply=success((weak ? '有 '+weak+' 处细线对比度下降，请放大复核。' : '')+(report?.imprint?.applied?'已按印面轮廓还原徽章原稿。':'')+'已合成终稿。请查看 output 复核实际回贴效果。回复中的图片和下载链接都使用同一份终稿，不使用候选图或预览图。文件路径为 ' + output, { id, output, quality:report });
    if (report?.parts?.length) {
      reply.content.push(asText('以下是回贴后的终稿局部，顺序为 '+report.parts.map(p=>p.label).join('、')+'。和原图逐一对照。候选核对不能替代终稿复核。'+
        (report.protection?.applied?'主体内部已使用原图，边缘、阴影和细小配件仍需核对。':(report.protection?.reason??''))));
      const sheet=await inspectionSheet(output,report,report.parts.map(p=>({u:p.x,v:p.y}))).catch(()=>null);
      if(sheet) reply.content.push(sheet);
    }
    return reply;
  };
  if (job.result) return done();
  if (suiteKind(job)==='组合首图') {
    const image=await composeCover(job,thread);
    const quality={width:1000,height:1000,sourceWidth:job.width,sourceHeight:job.height,outside:null,composed:true,review:'使用本套成图合成首图'};
    await storeResult(job,output,image,quality);
    return done();
  }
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
  const edit = await prepareLocalEdit(source, mask, job.annotations, job.mode);
  // Older pending jobs must use the exact crop that was sent to the generator.
  if (job.saved?.crop) edit.crop = job.saved.crop;
  let base;
  if (job.saved?.printBase === 'source') base = edit.original.data;
  else if (job.saved?.printBase) {
    const parent = await loadJob(job.saved.printBase, thread);
    if (parent.width === job.width && parent.height === job.height) {
      base = await sharp(path.join(parent.dir, assets.source)).ensureAlpha().raw().toBuffer();
    }
  }
  if (job.saved?.isolateColor) edit.isolateColor = true;
  if (splitOrder(job)) edit.squareOutput=true;
  const trade=suite(job)&&job.annotations[0].setPlan.trade===true ? await tradeStage(job,loadJob) : null;
  if(trade){
    // Only the internal compositor can finish the derived jobs. A verified
    // product set can be reframed as a square even if its SKU photo is not.
    const {index,plan}=trade;
    if((index>plan.n)!==localComposition)throw Error('请用本套首单合成丝印、尺寸和展示首图。');
    const meta=await raster(edited).metadata();
    if(meta.width===meta.height)edit.squareOutput=true;
  }
  const plan=await optional(readJson(path.join(job.dir,'inspection.json')));
  const parts=partChecks(plan,inspectionId,partResults);
  let rendered=await applyLocalEdit(edited,edit,base);
  if(trade)rendered=await normalizeWhite(rendered,trade);
  let imprint;
  if (originalImprint(job)) {
    const restored=await restoreRoundPrint(rendered,path.join(job.dir,refFile(0)));
    if(restored) rendered=restored;
    imprint={applied:Boolean(restored)};
  }
  const joint=job.mode==='scene-local' && plan?.enabled && edit.annotationAlpha && !edit.unlocked;
  const scene=(job.saved?.whole || joint) && job.saved.instruction?.startsWith('智能场景｜');
  const {image,protection}=scene ? await protectScene(edit.original,rendered,
    plan?.enabled && (plan.id===inspectionId && parts.every(p=>p.status==='符合') ? true : 'review'), joint ? edit.annotationAlpha : undefined, plan?.trimColor) : {image:rendered};
  // Reframed cutouts and composed layouts don't share the source photo's coordinates.
  const quality=await assessResult(image,edit,job.annotations,trade?[]:job.saved?.details,trade?undefined:parts);
  if(trade){
    const label=trade.plan.labels[trade.index];
    quality.trade=({'展示首图':'整套合成 · 核对版式','英文尺寸':'英寸换算 · 核对尺寸',
      '丝印效果':'矢量印花 · 核对位置','使用场景':'场景 · 核对使用方式'})[label]||(label.endsWith('效果')?'印刷效果 · 核对位置':'白底单品 · 核对实拍');
  }
  if (job.mode === 'scene-local') quality.mode = job.mode;
  if (protection) quality.protection=protection;
  if (imprint) quality.imprint=imprint;
  if (parts) quality.parts=parts;
  if (typeof detailReview === 'string' && detailReview.trim()) quality.review=detailReview.trim().slice(0,240);
  await storeResult(job,output,image,quality);
  return done();
}

async function storeResult(job,output,image,quality) {
  const temporary = path.join(job.dir, randomUUID() + '.png');
  try {
    await writeFile(temporary, image, { mode: 0o600, flag: 'wx' });
    try {
      await link(temporary, output);
      await writeCache(path.join(job.dir,'quality.json'),JSON.stringify(quality));
    } catch(error) {
      if (error.code !== 'EEXIST') throw error;
    }
  } finally {
    await rm(temporary, { force: true });
  }
  const entry = completedEntry(job.saved?.thread, job.saved?.fingerprint);
  if (entry) {
    // The output is already durable. A failed index update can only cause a cache miss.
    await mkdir(path.dirname(entry), { recursive: true, mode: 0o700 }).then(() =>
      writeCache(entry, job.id)).catch(() => {});
  }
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
      return { contents: [{ uri: resourceUri, mimeType: uiType, text: active.html }] };
    }
    case 'tools/call': {
      const args = params.arguments ?? {};
      const thread = threadId(params._meta);
      switch (params.name) {
        case 'prepare_1688_trade_set': {
          const result=await prepareChat(args,thread,{prepare,directory,claimSend,root:jobs});
          return success(JSON.stringify(result),result);
        }
        case 'read_1688_product': {
          const info=await readProduct(args,thread);
          return success(JSON.stringify(info),info);
        }
        case 'trade_product_set':return success('外贸套图',await tradeRequest(args,thread,{prepare,directory,claimSend}));
        case 'compose_trade_set':{
          const pack=await composeTrade(args.id,thread,{loadJob,finish,outputName},args.placement,args.proof);
          if(pack.proof)return success('请放大检查以下预览，再按相同位置合成。\n'+pack.files.join('\n'),pack);
          Object.assign(pack,await deliverChat(pack,directory(args.id)));
          return success('外贸套图已生成。请接着调用 open_product_image_annotation，传本次合成的 id 和 view=gallery 一次展示本套逐图修改入口。保留回传图和下载链接。\n'+JSON.stringify(pack),pack);
        }
        case 'open_product_vector':
          await openVector(thread,args.token,args.action);
          return success('已请求系统打开');
        case 'product_design_reference': {
          const {data,...info} = await designReference(args,thread);
          const reply = success(data ? '参考图已渲染' : '已处理',info);
          if (data) reply.content.push({type:'image',mimeType:'image/png',data});
          return reply;
        }
        case 'vectorize_product_logo': {
          if (!thread) throw Error('请在当前对话打开画布。');
          let bytes;
          if (args.from) {
            const job=await loadJob(args.from.id, thread);
            if (!['source','result'].includes(args.from.asset)) throw Error('请选择原图或终稿。');
            bytes=await readFile(path.join(job.dir,assets[args.from.asset]));
          } else bytes=decode(args.source);
          const result=await vectorize(bytes,args.inks,args.format);
          if (args.from && !args.format) result.originalUrl='data:image/png;base64,'+bytes.toString('base64');
          if (!args.format) return success('已生成路径预览',result);
          if (result.digest !== args.digest) throw Error('当前预览已变化，请重新转换。');
          const saved = await exportVector(cleanLabel(args.name), result.bytes, args.format, thread);
          return success('矢量文件已保存', {...saved, digest:result.digest});
        }
        case 'product_image_canvas_update': return canvasUpdate(args, thread);
        case 'check_product_image_update':
          checkForUpdate(active.version, args.manual === true);
          return success('检查更新', await localVersions());
        case 'product_image_local_versions':
          return success('本机版本', await localVersions());
        case 'product_image_prompts':
          return success('常用提示词', await prompts(args));
        case 'export_product_image_final': {
          if (!thread) throw new Error('无法核实当前对话，请回到原对话保存。');
          const job = await loadJob(args.id, thread);
          if (!job.result) throw new Error('这单还没有终稿。');
          if(args.action==='saveSet')return success('套图文件',await saveSuite(job,thread));
          return success('终稿文件', await exportFinal(job, args.action));
        }
        case 'open_product_image_annotation': {
          checkForUpdate(active.version);
          if (args.view === 'gallery') {
            if (!thread || !args.id) throw Error('请在生成这些图片的对话中提供单号。');
            const job = await loadJob(args.id, thread);
            if (job.saved?.thread !== thread) throw Error('无法核对图片所属的对话。');
            return success('已打开成图。可直接点击各图下方的「修改这张」。',{id:job.id,view:'gallery'});
          }
          if (args.id) await loadJob(args.id, thread);
          return success('已打开商品图标注。', { ...(args.id && { id: args.id }) });
        }
        case 'prepare_product_image_edit': return prepare(args, thread);
        case 'product_image_draft': return draft(args, thread);
        case 'product_image_reference': return referenceAsset(args, thread);
        case 'get_product_image_edit': return getJob(args, thread);
        case 'get_product_image_edit_asset': return asset(args, thread);
        case 'claim_product_image_edit_send': return claimSend(args.id, thread, args.retry);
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
        case 'read_product_image_edit': return describe(args, thread);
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
