// One bounded child per render. Load only the decoder for this file type.
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { crc32, deflateSync } from 'node:zlib';

const require = createRequire(import.meta.url);
const [, , kind, pageArg] = process.argv;
const page = Number(pageArg);
const longEdge = 3072;
const maxPixels = 40_000_000;
const maxBytes = 8 * 1024 * 1024;
const errors = {
  ai:'无法读取 AI，请在 Illustrator 另存时勾选「创建 PDF 兼容文件」，或导出为 PNG。',
  pdf:'无法读取 PDF，请检查文件是否损坏或加密，或先导出为 PNG。',
  svg:'无法读取 SVG，请将文字转曲，移除脚本和外部链接后重试。',
  psd:'无法读取 PSD 合成图，请以 RGB 模式开启「最大兼容性」后保存，或导出透明 PNG。',
};

function raw(data, width, height) {
  return sharp(data, {raw:{width, height, channels:4}, limitInputPixels:maxPixels});
}

async function vector(bytes) {
  // Buffer input gives librsvg no base URI. Do not resolve linked files or entities.
  const xml = bytes.toString('utf8').replace(/<!DOCTYPE\s+svg\s+(?:PUBLIC|SYSTEM)\s+[^<>\[]*>/i, '');
  if (!/<svg[\s>]/i.test(xml) || /<!DOCTYPE|<!ENTITY|<\s*(?:script|foreignObject|image|feImage)\b|\bon[a-z]+\s*=|@import|(?:href|src)\s*=\s*["'](?!#)|url\(\s*["']?(?!["'#\s])/i.test(xml))
    throw Error();
  const input = Buffer.from(xml);
  const {width,height} = await sharp(input, {limitInputPixels:maxPixels}).metadata();
  const density = Math.min(100000, Math.max(1, Math.floor(72 * longEdge / Math.max(width,height))));
  return sharp(input,{density,limitInputPixels:maxPixels});
}

async function composite(bytes) {
  if (bytes.toString('ascii',0,4) !== '8BPS' || bytes.readUInt16BE(4) !== 1 ||
      bytes.readUInt32BE(14) * bytes.readUInt32BE(18) > maxPixels ||
      ![8,16].includes(bytes.readUInt16BE(22)) || ![1,3].includes(bytes.readUInt16BE(24))) throw Error();
  const psd = require('./design-libs/psd.cjs');
  psd.initializeCanvas(() => {throw Error();}, (width,height) =>
    ({width,height,data:new Uint8ClampedArray(width*height*4)}));
  const parsed = psd.readPsd(bytes,{useImageData:true,skipLayerImageData:true,skipThumbnail:true,
    skipLinkedFilesData:true,totalMemoryLimit:320*1024*1024});
  if (!parsed.imageData || parsed.imageResources?.versionInfo?.hasRealMergedData === false) throw Error();
  const {width,height,data} = parsed.imageData;
  if (data.length !== width*height*4) throw Error();
  const image = raw(data.BYTES_PER_ELEMENT === 2 ? Uint8Array.from(data, value => Math.round(value/257)) : data, width, height);
  const icc = parsed.imageResources?.iccProfile;
  if (!icc?.length) return image;
  const profile = Buffer.from(icc);
  if (profile.length < 128 || profile.readUInt32BE(0) !== profile.length ||
      profile.toString('ascii',36,40) !== 'acsp' || profile.toString('ascii',16,20) !== 'RGB ') throw Error();
  // Sharp cannot attach an input ICC profile to raw RGBA. Tag the lossless
  // intermediate before letting libvips convert to sRGB, keeping alpha intact.
  const png = await image.png({compressionLevel:1}).toBuffer();
  const chunk = Buffer.concat([Buffer.alloc(4),Buffer.from('iCCPPSD\0\0'),deflateSync(profile),Buffer.alloc(4)]);
  chunk.writeUInt32BE(chunk.length-12,0);
  chunk.writeUInt32BE(crc32(chunk.subarray(4,-4)),chunk.length-4);
  return sharp(Buffer.concat([png.subarray(0,33),chunk,png.subarray(33)]),{limitInputPixels:maxPixels}).toColourspace('srgb');
}

async function documentPage(bytes) {
  if (!bytes.subarray(0,1024).includes('%PDF-')) throw Error();
  const { PDFiumLibrary } = require('./design-libs/pdfium.cjs');
  const wasmBinary = await readFile(new URL('./design-libs/pdfium.wasm',import.meta.url));
  const lib = await PDFiumLibrary.init({wasmBinary});
  let doc;
  try {
    doc = await lib.loadDocument(bytes);
    const pages = doc.getPageCount();
    if (page > pages) throw Error();
    const sheet = doc.getPage(page-1);
    // Illustrator can write a PDF wrapper whose only page is an incompatibility notice.
    if (kind === 'ai' && /saved without pdf content|resave the file with the .?create pdf compatible/i.test(sheet.getText().replace(/\s+/g,' '))) throw Error();
    const {originalWidth:w,originalHeight:h} = sheet.getOriginalSize();
    if (!(w > 0 && h > 0 && Number.isFinite(w+h))) throw Error();
    const {data,width,height} = await sheet.render({scale:longEdge/Math.max(w,h),transparent:true});
    return {image:raw(Buffer.from(data),width,height),pages};
  } finally { doc?.destroy(); lib.destroy(); }
}

async function decode(bytes) {
  const {image,pages} = kind === 'pdf' || kind === 'ai' ? await documentPage(bytes) :
    {image:kind === 'svg' ? await vector(bytes) : await composite(bytes),pages:1};
  let edge = longEdge;
  for (;;) {
    const {data,info} = await image.clone().resize({width:edge,height:edge,fit:'inside',withoutEnlargement:true})
      .png().toBuffer({resolveWithObject:true});
    if (data.length <= maxBytes) return {width:info.width,height:info.height,page,pages,data:data.toString('base64')};
    edge = Math.floor(edge * .75);
    if (edge < 768) throw Error();
  }
}

try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  process.stdout.write(JSON.stringify(await decode(Buffer.concat(chunks))));
} catch {
  process.stdout.write(JSON.stringify({error:errors[kind]}));
}
