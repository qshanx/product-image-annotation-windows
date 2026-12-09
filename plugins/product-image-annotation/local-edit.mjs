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
  if (!Array.isArray(items) || !items.length || items.length > 8 || items.some(item =>
    !item || typeof item.text !== 'string' || (!item.text.trim() && !instruction) || item.text.length > 500 ||
    !['rectangle', 'brush', 'arrow', 'point'].includes(item.tool) ||
    !Array.isArray(item.points) || !item.points.length || item.points.length > 1500 ||
    item.points.some(point => !Array.isArray(point) || point.length !== 2 || !point.every(unit)) ||
    (item.tool === 'point' && item.points.length !== 1) ||
    (['rectangle', 'arrow'].includes(item.tool) && item.points.length !== 2) ||
    (item.tool !== 'rectangle' && (!unit(item.diameter) || item.diameter === 0)) ||
    (item.tool === 'arrow' && item.points[0].every((value, index) => value === item.points[1][index]))
  )) throw error();
  return items;
}

export function isWholeImage(item) {
  if (item.tool !== 'rectangle') return false;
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

export async function prepareLocalEdit(reference, mask) {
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
  if (!mask) return { original, crop: { left: 0, top: 0, width, height }, whole: true };
  if (width !== maskRaster.info.width || height !== maskRaster.info.height) {
    throw new Error('选区和图片尺寸不一致，请重新框选。');
  }
  if (maskRaster.info.channels !== 4) throw new Error('选区缺少透明通道，请重新框选。');
  const alpha = Buffer.alloc(width * height);
  const stride = maskRaster.info.channels;
  const bounds = { left: width, top: height, right: -1, bottom: -1 };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const pixel = y * width + x;
      const opacity = maskRaster.data[pixel * stride + stride - 1];
      if (!opacity) continue;
      alpha[pixel] = opacity;
      bounds.left = Math.min(bounds.left, x);
      bounds.top = Math.min(bounds.top, y);
      bounds.right = Math.max(bounds.right, x);
      bounds.bottom = Math.max(bounds.bottom, y);
    }
  }
  if (bounds.right === -1) throw new Error('请先在图上标出要修改的地方。');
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
    const markers = annotations.map(({ points, tool }, index) => {
      const point = tool === 'rectangle'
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

export async function applyLocalEdit(candidate, { original, alpha, crop, whole }) {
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
      const candidateWeight = weight * pixels[source + 3];
      const outAlpha = originalWeight + candidateWeight;
      for (let channel = 0; channel < 3; channel++) {
        const value = outAlpha ? Math.round(
          (result[target + channel] * originalWeight + pixels[source + channel] * candidateWeight) / outAlpha,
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
