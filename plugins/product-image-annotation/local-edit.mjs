import sharp from 'sharp';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

export const maxEditPixels = 16_000_000;
const decode = bytes => sharp(bytes, { limitInputPixels: maxEditPixels });
const blendRadius = 3;

export function readAnnotations(value, instruction = '') {
  const error = () => new Error('批注无法读取，请检查每个选区及修改说明。');
  if (typeof value !== 'string' || value.length > 450_000) throw error();
  let items;
  try { items = JSON.parse(value); } catch { throw error(); }
  const unit = number => Number.isFinite(number) && number >= 0 && number <= 1;
  const validLine = points => Array.isArray(points) && points.length > 0 && points.length <= 1500 &&
    points.every(point => Array.isArray(point) && point.length === 2 && point.every(unit));
  if (!Array.isArray(items) || !items.length || items.length > 8 || items.some(item =>
    !item || typeof item.text !== 'string' || (item.role !== 'protect' && !item.text.trim() && !instruction) || item.text.length > 500 ||
    (item.role !== undefined && (item.role !== 'protect' || item.tool !== 'rectangle')) ||
    !['rectangle', 'brush', 'arrow', 'point'].includes(item.tool) ||
    !validLine(item.points) ||
    (item.strokes !== undefined && (item.tool !== 'brush' || !Array.isArray(item.strokes) ||
      item.strokes.some(stroke => !stroke || typeof stroke.erase !== 'boolean' ||
        !unit(stroke.diameter) || !stroke.diameter || !validLine(stroke.points)))) ||
    (item.tool === 'point' && item.points.length !== 1) ||
    (['rectangle', 'arrow'].includes(item.tool) && item.points.length !== 2) ||
    (item.angle !== undefined && (item.tool !== 'rectangle' || !Number.isInteger(item.angle) || Math.abs(item.angle) > 180)) ||
    (item.tool !== 'rectangle' && (!unit(item.diameter) || item.diameter === 0)) ||
    (item.tool === 'arrow' && item.points[0].every((value, index) => value === item.points[1][index]))
  )) throw error();
  return items;
}

export function isWholeImage(item) {
  if (item.tool !== 'rectangle' || item.angle) return false;
  const [[x, y], [u, v]] = item.points;
  return Math.min(x, u) === 0 && Math.max(x, u) === 1 && Math.min(y, v) === 0 && Math.max(y, v) === 1;
}

function cropAround(bounds, width, height) {
  const regionWidth = bounds.right - bounds.left + 1;
  const regionHeight = bounds.bottom - bounds.top + 1;
  const side = Math.ceil(Math.max(320, regionWidth * 1.5, regionHeight * 1.5));
  const cropWidth = Math.min(side, width);
  const cropHeight = Math.min(side, height);
  return {
    left: Math.max(0, Math.min(width - cropWidth, Math.floor((bounds.left + bounds.right - cropWidth + 1) / 2))),
    top: Math.max(0, Math.min(height - cropHeight, Math.floor((bounds.top + bounds.bottom - cropHeight + 1) / 2))),
    width: cropWidth,
    height: cropHeight,
  };
}

// A protected pixel must not be blended even when only its corner touches a
// rotated box. Test the unit pixel square against both sets of separating axes.
function excludeProtected(alpha, width, height, items) {
  for (const { role, points, angle = 0 } of items) {
    if (role !== 'protect') continue;
    const [[x,y],[u,v]] = points;
    const cx = (x + u) * width / 2, cy = (y + v) * height / 2;
    const c = Math.cos(angle * Math.PI / 180), s = Math.sin(angle * Math.PI / 180);
    const dx = (u - x) * width / 2, dy = (v - y) * height / 2;
    const w = Math.abs(dx * c + dy * s), h = Math.abs(dy * c - dx * s);
    if (w < 1e-6 || h < 1e-6) throw new Error('保护框太小，请重新框选。');
    const rx = w * Math.abs(c) + h * Math.abs(s), ry = w * Math.abs(s) + h * Math.abs(c);
    const pad = (Math.abs(c) + Math.abs(s)) / 2 + 1e-7;
    const right = Math.min(width, Math.ceil(cx + rx)), bottom = Math.min(height, Math.ceil(cy + ry));
    for (let j = Math.max(0, Math.floor(cy - ry)); j < bottom; j++) {
      for (let i = Math.max(0, Math.floor(cx - rx)); i < right; i++) {
        const a = i + .5 - cx, b = j + .5 - cy;
        if (Math.abs(a*c + b*s) <= w + pad && Math.abs(b*c - a*s) <= h + pad) alpha[j * width + i] = 0;
      }
    }
  }
}

export async function prepareLocalEdit(reference, mask, items = []) {
  let original, maskRaster;
  try {
    [original, maskRaster] = await Promise.all([
      decode(reference).autoOrient().toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
      mask && decode(mask).toColourspace('srgb').raw().toBuffer({ resolveWithObject: true }),
    ]);
  } catch {
    throw new Error('无法读取图片或选区。请选择不超过 1600 万像素的商品图。');
  }
  const { width, height } = original.info;
  const protectedArea = items.some(item => item.role === 'protect');
  if (protectedArea && (!mask || items.every(item => item.role === 'protect'))) throw new Error('请先框选需要修改的区域，保护框不会发起整图修改。');
  if (!mask) return { original, crop: { left: 0, top: 0, width, height }, whole: true };
  if (width !== maskRaster.info.width || height !== maskRaster.info.height) {
    throw new Error('选区和图片尺寸不一致，请重新框选。');
  }
  if (maskRaster.info.channels !== 4) throw new Error('选区缺少透明通道，请重新框选。');
  const alpha = Buffer.alloc(width * height);
  const stride = maskRaster.info.channels;
  for (let i = 0; i < alpha.length; i++) alpha[i] = maskRaster.data[i * stride + stride - 1];
  if (protectedArea) excludeProtected(alpha, width, height, items);
  const bounds = { left: width, top: height, right: -1, bottom: -1 };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const pixel = y * width + x;
      if (!alpha[pixel]) continue;
      bounds.left = Math.min(bounds.left, x);
      bounds.top = Math.min(bounds.top, y);
      bounds.right = Math.max(bounds.right, x);
      bounds.bottom = Math.max(bounds.bottom, y);
    }
  }
  if (bounds.right === -1) throw new Error(protectedArea ? '修改范围已全部被保护，请调整选框。' : '请先在图上标出要修改的地方。');
  return { original, alpha, crop: cropAround(bounds, width, height) };
}

function arrowPath(points, width, height, { left, top }, radius) {
  const [[x, y], [tipX, tipY]] = points.map(([u, v]) => [u * width - left, v * height - top]);
  const angle = Math.atan2(tipY - y, tipX - x);
  const head = Math.min(Math.hypot(tipX - x, tipY - y) / 2, radius * 1.4);
  const heads = [-.48, .48].map(flank => ' M ' + tipX + ' ' + tipY + ' L ' +
    (tipX - head * Math.cos(angle + flank)) + ' ' + (tipY - head * Math.sin(angle + flank)));
  const data = 'M ' + x + ' ' + y + ' L ' + tipX + ' ' + tipY + heads.join('');
  return '<g fill="none" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="' + data + '" stroke="white" stroke-width="' + radius * .52 + '"/>' +
    '<path d="' + data + '" stroke="#1859cf" stroke-width="' + radius * .28 + '"/></g>';
}

export async function saveEditInputs(dir, { original, alpha, crop, whole }, annotations) {
  const { width, height, channels } = original.info;
  const raster = () => sharp(original.data, { raw: { width, height, channels } });
  if (whole) {
    await raster().png().toFile(path.join(dir, 'source.png'));
    return;
  }
  const guide = Buffer.alloc(crop.width * crop.height * 4);
  for (let y = 0; y < crop.height; y++) {
    for (let x = 0; x < crop.width; x++) {
      const index = (y * crop.width + x) * 4;
      guide[index + 1] = 230;
      guide[index + 2] = 166;
      guide[index + 3] = Math.round(alpha[(y + crop.top) * width + x + crop.left] * 0.56);
    }
  }
  const patch = await raster().extract(crop).png().toBuffer();
  const layers = [{
    input: guide,
    raw: { width: crop.width, height: crop.height, channels: 4 },
  }];
  if (annotations?.length) {
    const radius = Math.max(10, Math.round(Math.max(crop.width, crop.height) / 39));
    const arrows = annotations.filter(item => item.tool === 'arrow').map(({ points }) => arrowPath(points, width, height, crop, radius));
    const markers = annotations.map(({ points, tool, angle, role }, index) => {
      if (role === 'protect') return '';
      const point = tool === 'rectangle' && !angle
        ? [Math.min(points[0][0], points[1][0]), Math.min(points[0][1], points[1][1])]
        : tool === 'arrow' ? points[1].map((value, axis) => value + (points[0][axis] - value) * .3) : points[0];
      const x = Math.max(radius, Math.min(crop.width - radius, point[0] * width - crop.left));
      const y = Math.max(radius, Math.min(crop.height - radius, point[1] * height - crop.top - radius * .45));
      return `<circle cx="${x}" cy="${y}" r="${radius}" fill="#115443" stroke="white" stroke-width="2"/><text x="${x}" y="${y + .34 * radius}" text-anchor="middle" fill="white" font-family="sans-serif" font-weight="bold" font-size="${radius * 1.25}">${index + 1}</text>`;
    });
    layers.push({ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${crop.width}" height="${crop.height}">${arrows.join('')}${markers.join('')}</svg>`) });
  }
  const annotated = await sharp(patch).composite(layers).png().toBuffer();
  const inputs = ['crop.png', 'selection-guide.png'].map(name => path.join(dir, name));
  await Promise.all([
    raster().png().toFile(path.join(dir, 'source.png')),
    writeFile(inputs[0], patch, { flag: 'wx', mode: 0o600 }),
    writeFile(inputs[1], annotated, { flag: 'wx', mode: 0o600 }),
  ]);
  return inputs;
}

function edgeDistances(alpha, width, crop) {
  const distances = new Uint8Array(crop.width * crop.height);
  const stride = crop.width;
  for (let y = 0; y < crop.height; y++) {
    for (let x = 0; x < stride; x++) {
      const index = y * stride + x;
      const source = (y + crop.top) * width + x + crop.left;
      if (!alpha[source]) continue;
      distances[index] = Math.min(
        blendRadius + 1,
        x ? distances[index - 1] + 1 : Infinity,
        y ? distances[index - stride] + 1 : Infinity,
      );
    }
  }
  for (let y = crop.height - 1; y >= 0; y--) {
    for (let x = stride - 1; x >= 0; x--) {
      const index = y * stride + x;
      distances[index] = Math.min(
        distances[index],
        x < stride - 1 ? distances[index + 1] + 1 : Infinity,
        y < crop.height - 1 ? distances[index + stride] + 1 : Infinity,
      );
    }
  }
  return distances;
}

// For an isolated print on a stable surface the generator can shift the entire
// substrate. Estimate the drift from this crop, preserving the ink and its fringe.
// Other edits (including recolouring) must always keep their full mask.
function inkCoverage(pixels, base, width, alpha, crop) {
  const size = crop.width * crop.height;
  const delta = new Uint8Array(size), histogram = new Uint32Array(256);
  let n = 0, strong = 0;
  for (let i = 0; i < size; i++) {
    const j = (crop.top + Math.floor(i / crop.width)) * width + crop.left + i % crop.width;
    if (!alpha[j]) continue;
    if (pixels[i*4+3] !== 255 || base[j*4+3] !== 255) return;
    let d = 0;
    for (let k = 0; k < 3; k++) d = Math.max(d, Math.abs(pixels[i*4+k] - base[j*4+k]));
    delta[i] = d;
    histogram[d]++;
    if (d > 72) strong++;
    n++;
  }
  if (strong < 9 || strong > n * .35) return;
  let median = 0, count = histogram[0];
  while (count < n / 2) count += histogram[++median];
  if (median > 16) return;
  const floor = Math.max(6, median * 3);
  // Preserve the antialiased rim of small type, without replacing the substrate.
  for (let i = 0; i < size; i++) {
    if (delta[i] >= 64) continue;
    const col = i % crop.width;
    let near = false;
    for (let k = i - crop.width; k <= i + crop.width; k += crop.width) {
      if (delta[k] >= 64 || (col && delta[k-1] >= 64) || (col+1 < crop.width && delta[k+1] >= 64)) near = true;
    }
    if (near) delta[i] = 63;
  }
  for (let i = 0; i < size; i++) {
    const t = Math.min(1, Math.max(0, (delta[i] - floor) / (58 - floor)));
    delta[i] = Math.round(255 * t * t * (3 - 2*t));
  }
  return delta;
}

export async function applyLocalEdit(candidate, { original, alpha, crop, whole }, printBase) {
  const image = decode(candidate).autoOrient().toColourspace('srgb').ensureAlpha();
  const { width, height } = original.info;
  const dimensions = await image.metadata();
  const candidateSize = dimensions.autoOrient ?? dimensions;
  const aspect = (candidateSize.width * crop.height) / (candidateSize.height * crop.width);
  if (aspect < 0.82 || aspect > 1.22) {
    throw new Error('候选图比例与选区不匹配，无法对齐。请调整选区后重试。');
  }
  const pixels = await image.resize(crop.width, crop.height, { fit: 'fill' }).raw().toBuffer();
  if (whole) {
    if (pixels.equals(original.data)) throw new Error('候选图与原图相同。');
    return sharp(pixels, { raw: { width, height, channels: 4 } }).png().toBuffer();
  }
  const result = Buffer.from(original.data);
  const coverage = printBase && inkCoverage(pixels, printBase, width, alpha, crop);
  const distances = edgeDistances(alpha, width, crop);
  let changed = false;
  for (let y = 0; y < crop.height; y++) {
    for (let x = 0; x < crop.width; x++) {
      const index = (y + crop.top) * width + x + crop.left;
      const localIndex = y * crop.width + x;
      const weight = alpha[index] / 255 * (distances[localIndex] / (blendRadius + 1));
      if (!weight) continue;
      const target = index * 4;
      const source = localIndex * 4;
      const originalWeight = (1 - weight) * result[target + 3];
      const ink = coverage ? coverage[localIndex] / 255 : 1;
      const candidateWeight = weight * pixels[source + 3];
      const outAlpha = originalWeight + candidateWeight;
      for (let channel = 0; channel < 3; channel++) {
        const colour = ink === 1 ? pixels[source + channel]
          : pixels[source + channel] * ink + printBase[target + channel] * (1 - ink);
        const value = outAlpha ? Math.round(
          (result[target + channel] * originalWeight + colour * candidateWeight) / outAlpha,
        ) : 0;
        if (value !== result[target + channel]) changed = true;
        result[target + channel] = value;
      }
      if (Math.round(outAlpha) !== result[target + 3]) changed = true;
      result[target + 3] = Math.round(outAlpha);
    }
  }
  if (!changed) throw new Error('候选图在选区内没有可见变化，请调整说明后重试。');
  return sharp(result, { raw: { width, height, channels: 4 } }).png().toBuffer();
}
