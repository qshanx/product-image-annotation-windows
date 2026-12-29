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
    !item || typeof item.text !== 'string' || (item.role !== 'protect' && !item.text.trim() && !instruction) || item.text.length > 1000 ||
    (item.role !== undefined && (item.role !== 'protect' || item.tool !== 'rectangle')) ||
    !['rectangle', 'brush', 'arrow', 'point'].includes(item.tool) ||
    !validLine(item.points) ||
    (item.strokes !== undefined && (item.tool !== 'brush' || !Array.isArray(item.strokes) ||
      item.strokes.some(stroke => !stroke || typeof stroke.erase !== 'boolean' ||
        !unit(stroke.diameter) || !stroke.diameter || !validLine(stroke.points)))) ||
    (item.scanHeight !== undefined && (!Number.isInteger(item.scanHeight) || item.scanHeight<8 || item.scanHeight>512)) ||
    (item.scanRows !== undefined && (item.tool!=='brush' || !Number.isInteger(item.scanRows) ||
      item.scanRows<1 || item.scanRows>1+(item.strokes?.length??0) || item.points.length!==2 ||
      item.strokes?.slice(0,item.scanRows-1).some(line=>line.points.length!==2 || line.erase))) ||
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
  const span = Math.max(regionWidth, regionHeight);
  // Make small details legible without losing the surrounding seams and highlights.
  const side = Math.ceil(Math.max(128, Math.min(320, span * 4), span * 1.5));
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

export async function prepareLocalEdit(reference, mask, items = [], mode) {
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
  const joint = mode === 'scene-local';
  const protectOnly = protectedArea && items.every(item => item.role === 'protect');
  if (protectedArea && (!mask || (!joint && protectOnly))) throw new Error('请先框选需要修改的区域，保护框不会发起整图修改。');
  const full = { original, crop: { left: 0, top: 0, width, height }, whole: true };
  if (!mask) return full;
  if (width !== maskRaster.info.width || height !== maskRaster.info.height) {
    throw new Error('选区和图片尺寸不一致，请重新框选。');
  }
  if (maskRaster.info.channels !== 4) throw new Error('选区缺少透明通道，请重新框选。');
  const alpha = Buffer.alloc(width * height);
  const stride = maskRaster.info.channels;
  for (let i = 0; i < alpha.length; i++) alpha[i] = maskRaster.data[i * stride + stride - 1];
  if (joint) {
    // Annotations locate the requested edits. Only explicit protection limits the scene.
    if (protectedArea) {
      full.unlocked = Buffer.alloc(width * height, 255);
      excludeProtected(full.unlocked, width, height, items);
      if (!full.unlocked.includes(255)) throw Error('保护范围已覆盖整图，请缩小保护框。');
      for (let i = 0; i < alpha.length; i++) if (!full.unlocked[i]) alpha[i] = 0;
    }
    if (!protectOnly) {
      if (!alpha.some(value => value)) throw Error('修改范围为空或已全部被保护，请调整选区。');
      full.annotationAlpha = alpha;
    }
    return full;
  }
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
  return { original, alpha, crop: cropAround(bounds, width, height), smart: items.some(item => item.scanRows) };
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
      const i = (y + crop.top) * width + x + crop.left;
      const inside = x && y && x + 1 < crop.width && y + 1 < crop.height &&
        alpha[i - 1] && alpha[i + 1] && alpha[i - width] && alpha[i + width];
      guide[index + 3] = Math.round(alpha[i] * (inside ? 0.21 : 0.64));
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
    const placed = [];
    const markers = annotations.map(({ points, tool, angle, role }, index) => {
      if (role === 'protect') return '';
      const point = tool === 'rectangle' && !angle
        ? [Math.min(points[0][0], points[1][0]), Math.min(points[0][1], points[1][1])]
        : tool === 'arrow' ? points[1].map((value, axis) => value + (points[0][axis] - value) * .3) : points[0];
      // Keep labels clear of small targets, including adjacent numbered details.
      const anchorX = point[0] * width - crop.left, anchorY = point[1] * height - crop.top;
      const choices = [[-1,-1],[1,-1],[-1,1],[1,1],[0,-2],[0,2],[-2,0],[2,0]].map(([dx,dy]) => [
        Math.max(radius, Math.min(crop.width - radius, anchorX + dx * radius * 1.5)),
        Math.max(radius, Math.min(crop.height - radius, anchorY + dy * radius * 1.5)),
      ]);
      const clear = ([x,y]) => placed.every(([a,b]) => Math.hypot(a-x,b-y) > 2 * radius + 1);
      const [x,y] = choices.find(([x,y]) => clear([x,y]) &&
        Math.hypot(x-anchorX,y-anchorY) > radius + 1 &&
        !alpha[(crop.top + Math.floor(y)) * width + crop.left + Math.floor(x)]) ||
        choices.find(clear) || choices[0];
      placed.push([x,y]);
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

// Limit the inward feather only where opposite edges meet. A crop edge
// is not a mask edge. Keep the existing falloff for wide selections.
function featherDepth(alpha, i, step, at, length) {
  let span = 1;
  while (span <= 2 * blendRadius && span <= at && alpha[i - span * step]) span++;
  if (span > at || span > 2 * blendRadius) return blendRadius + 1;
  for (let n = 1; span <= 2 * blendRadius && at + n < length; n++) {
    if (!alpha[i + n * step]) return Math.ceil(span / 2);
    span++;
  }
  return blendRadius + 1;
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

// Compare the same source landmarks on a normalized grid. A weaker edge is a
// review cue, not proof that a letter, a seam or a component has disappeared.
function detailGrid(data, width, height, crop) {
  const cols = Math.min(448, crop.width), rows = Math.min(448, crop.height);
  const gray = new Uint8Array(cols * rows);
  for (let y=0; y<rows; y++) {
    const row = Math.min(height-1, crop.top + Math.floor((y+.5)*crop.height/rows));
    for (let x=0; x<cols; x++) {
      const col = Math.min(width-1, crop.left + Math.floor((x+.5)*crop.width/cols));
      const at = (row*width+col)*4;
      const v = (data[at]*3+data[at+1]*6+data[at+2])/10;
      gray[y*cols+x] = 255 - (255-v)*data[at+3]/255;
    }
  }
  const grid = new Uint32Array(12*12);
  for (let y=1; y<rows-1; y++) {
    for (let x=1; x<cols-1; x++) {
      const i = y*cols+x;
      const strength = Math.abs(4*gray[i]-gray[i-1]-gray[i+1]-gray[i-cols]-gray[i+cols]);
      if (strength>28) grid[Math.floor(y*12/rows)*12+Math.floor(x*12/cols)] += Math.min(96,strength);
    }
  }
  return grid;
}

// Anchor the first checks inside the effective selection. Reserve an edge
// check for single edits and keep the original contrast checks as context.
function editAnchors({original, crop, alpha, annotationAlpha}, items) {
  alpha ??= annotationAlpha;
  if (!alpha) return [];
  const {width,height}=original.info;
  const cells=new Map();
  for(let y=0;y<crop.height;y++){
    const row=12*Math.floor(12*y/crop.height);
    let idx=(y+crop.top)*width+crop.left;
    for(let x=0;x<crop.width;x++,idx++){
      if (!alpha[idx]) continue;
      const cell=row+Math.floor(12*x/crop.width);
      let t=cells.get(cell);
      if (!t) cells.set(cell,t={cell,count:0,x:0,y:0});
      t.count++; t.x+=x; t.y+=y;
    }
  }
  const all=[...cells.values()];
  for (const c of all) {
    c.x/=c.count; c.y/=c.count;
    c.fill=Math.min(1,144*c.count/(crop.width*crop.height));
  }
  const anchors=[];
  const edits=items.filter(a=>a.role!=='protect');
  const add=(c,label)=>{
    if (!c || anchors.some(p=>p.cell===c.cell)) return;
    // A cell's centroid can be inside a cutout or an erased stroke.
    const col=c.cell%12,row=Math.floor(c.cell/12);
    let best=Infinity,u,v;
    for (let y=Math.ceil(row*crop.height/12);y<Math.ceil((row+1)*crop.height/12);y++)
      for(let x=Math.ceil(col*crop.width/12);x<Math.ceil((col+1)*crop.width/12);x++){
        const dist=(x-c.x)**2+(y-c.y)**2;
        if(dist<best && alpha[(y+crop.top)*width+x+crop.left]){
          best=dist;u=(x+.5)/crop.width;v=(y+.5)/crop.height;
        }
      }
    if (best<Infinity) anchors.push({cell:c.cell,u,v,label});
  };
  for (const item of edits.length?edits:[null]) {
    const [p,q]=item?.points??[];
    const target=item?.tool==='rectangle'?[(p[0]+q[0])/2,(p[1]+q[1])/2]:
      item?.tool==='arrow'?q:item?.scanRows?null:p;
    const x=target?target[0]*width-crop.left:crop.width/2;
    const y=target?target[1]*height-crop.top:crop.height/2;
    const cost=t=>Math.hypot((t.x-x)/crop.width,(t.y-y)/crop.height)-.12*t.fill;
    add(all.reduce((a,c)=>!a||cost(c)<cost(a)?c:a,null),'修改位置');
    if (anchors.length>=4) break;
  }
  if (anchors.length===1) {
    const a=anchors[0];
    const score=c=>Math.min(c.fill,1-c.fill)*(1+Math.hypot(c.x/crop.width-a.u,c.y/crop.height-a.v));
    add(all.filter(t=>a.cell!==t.cell).sort((x,y)=>score(y)-score(x))[0],'选区边缘');
  }
  return anchors;
}

export function detailPoints(edit, items=[]) {
  const {original, crop, alpha}=edit;
  const {width,height} = original.info;
  if (!alpha && Math.min(crop.width,crop.height)<48) return [];
  const scores = detailGrid(original.data, width, height, crop);
  const points = editAnchors(edit,items);
  for (const cell of Array.from(scores.keys()).sort((a,b)=>scores[b]-scores[a])) {
    if (scores[cell]<900 || points.length>=4) break;
    const u=(cell%12+.5)/12, v=(Math.floor(cell/12)+.5)/12;
    if (points.some(p=>p.cell===cell||Math.hypot(p.u-u,p.v-v)<.2)) continue;
    points.push({cell,u,v});
  }
  return points.map(p=>({...p,strength:scores[p.cell],x:(crop.left+p.u*crop.width)/width,y:(crop.top+p.v*crop.height)/height}));
}

export async function assessResult(image, edit, items, details = [], parts = []) {
  const raw=await decode(image).ensureAlpha().raw().toBuffer({resolveWithObject:true});
  const {width,height}=raw.info;
  const {width:sourceWidth,height:sourceHeight,channels}=edit.original.info;
  const resized = width !== sourceWidth || height !== sourceHeight;
  if (raw.info.channels !== 4 || (resized && (!edit.whole || edit.alpha || items.some(item=>item.role==='protect'))))
    throw Error('质检发现终稿尺寸异常，请核对本单。');
  if(edit.alpha && items.length===1 && items[0].scanRows && !items[0].strokes?.some(s=>s.erase)){
    let before=0,prev=0;
    for(let y=0;y<height;y++){
      let filled=0;
      for(let x=0;x<width;x++) if(edit.alpha[y*width+x])filled++;
      if(!prev && Math.min(before,filled)>5) throw Error('智能选区出现断行，请重新选择主体。');
      before=prev;prev=filled;
    }
  }
  const locked=items.some(item=>item.role==='protect')?Buffer.alloc(width*height,255):null;
  if(locked) excludeProtected(locked,width,height,items);
  // When a whole-image result has a different size, compare on its grid.
  // Resample only the baseline for analysis, never the delivered file.
  const original=resized ? await sharp(edit.original.data, {
    raw: { width:sourceWidth, height:sourceHeight, channels },
  }).resize(width,height,{fit:'fill'}).raw().toBuffer() : edit.original.data;
  let changed=0, visible=0, outside=0, protectedChanges=0, protectedPixels=0;
  for(let i=0;i<width*height;i++){
    if(locked && !locked[i]) protectedPixels++;
    const k=4*i;
    let delta=0;
    for(let j=k;j<k+4;j++) delta=Math.max(delta,Math.abs(original[j]-raw.data[j]));
    if(!delta)continue;
    changed++;
    if(delta>=16)visible++;
    if(edit.alpha && !edit.alpha[i]) outside++;
    if(locked && !locked[i]) protectedChanges++;
  }
  if(outside || protectedChanges)throw Error('质检发现选区外或保护区被修改，已拦截这张终稿。');
  if(!changed)throw Error('质检发现成图没有变化，请核对修改要求。');
  let landmarks;
  if (details.length) {
    const grid = detailGrid(raw.data,width,height,edit.whole ? {left:0,top:0,width,height} : edit.crop);
    landmarks = details.map(({cell, strength, x, y}) => ({x, y, weaker:strength>=900 && grid[cell]<strength*.38}));
  }
  // Compare only retained details on the same pixel grid. This is an
  // advisory for the reviewer, not a verdict about the generated image.
  const radius=Math.max(8,Math.min(64,Math.round(Math.min(width,height)*.034)));
  for(const part of parts ?? []){
    if(part.intent!=='保留' || part.basis!==1) continue;
    const cx=Math.round(part.x*width), cy=Math.round(part.y*height);
    const energy=data=>{
      let sum=0,count=0;
      for(let y=Math.max(1,cy-radius);y<Math.min(height-1,cy+radius);y++){
        for(let x=Math.max(1,cx-radius);x<Math.min(width-1,cx+radius);x++){
          const i=4*(y*width+x);
          if(data[i+3]!==255) continue;
          for(let k=i;k<i+3;k++) sum+=Math.min(96,Math.abs(4*data[k]-data[k-4]-data[k+4]-data[k-4*width]-data[k+4*width]));
          count++;
        }
      }
      return count ? sum/(3*count) : 0;
    };
    const before=energy(original);
    if(before>=6 && energy(raw.data)<before*.45) part.weaker=true;
  }
  return {width,height,...(resized && {sourceWidth,sourceHeight}),changed,visible,landmarks,
    outside:edit.whole?null:outside,protectedPixels,protectedChanges};
}

function chroma(data, i) {
  return Math.max(data[i], data[i + 1], data[i + 2]) - Math.min(data[i], data[i + 1], data[i + 2]);
}

// Require evidence of a saturated colour change before protecting neutrals.
// A pale target can be almost gray. In ambiguous cases use normal blending.
function hasColorChange(base, pixels, alpha, crop, width) {
  let selected = 0, changed = 0;
  const stride = Math.max(1, Math.ceil(crop.width * crop.height / 65536));
  for (let i = 0; i < crop.width * crop.height; i += stride) {
    const j = (crop.top + Math.floor(i / crop.width)) * width + crop.left + i % crop.width;
    if (alpha[j] < 128) continue;
    selected++;
    if (chroma(base, 4*j) < 40 || chroma(pixels, 4*i) < 40) continue;
    if (Math.max(Math.abs(base[4*j] - pixels[4*i]), Math.abs(base[4*j+1] - pixels[4*i+1]),
      Math.abs(base[4*j+2] - pixels[4*i+2])) >= 40) changed++;
  }
  return changed >= 8 && changed >= selected / 10;
}

export async function applyLocalEdit(candidate, { original, alpha, crop, whole, unlocked, squareOutput, smart, isolateColor }, printBase) {
  const image = decode(candidate).autoOrient().toColourspace('srgb').ensureAlpha();
  const { width, height } = original.info;
  const dimensions = await image.metadata();
  const candidateSize = dimensions.autoOrient ?? dimensions;
  if (whole && squareOutput) {
    if (candidateSize.width !== candidateSize.height) throw Error('分色单品需要正方形成图，请保持白底和一致留白。');
    return image.png().toBuffer();
  }
  const aspect = (candidateSize.width * crop.height) / (candidateSize.height * crop.width);
  if (aspect < 0.82 || aspect > 1.22) {
    throw new Error('候选图比例与选区不匹配，无法对齐。请调整选区后重试。');
  }
  if (unlocked) {
    if (Math.abs(aspect - 1) > .01) throw Error('场景图与原图比例不同，无法精确保留保护区。');
    const pixels = await image.resize(width, height, { fit: 'fill' }).raw().toBuffer();
    for (let i = 0; i < unlocked.length; i++) {
      if (unlocked[i]) continue;
      const k = 4 * i;
      for (let c = k; c < k + 4; c++) pixels[c] = original.data[c];
    }
    return sharp(pixels, { raw: { width, height, channels: 4 } }).png().toBuffer();
  }
  if (whole) return image.png().toBuffer();
  const pixels = await image.resize(crop.width, crop.height, { fit: 'fill' }).raw().toBuffer();
  const result = Buffer.from(original.data);
  const keepNeutrals = isolateColor && hasColorChange(original.data, pixels, alpha, crop, width);
  const coverage = printBase && inkCoverage(pixels, printBase, width, alpha, crop);
  const distances = edgeDistances(alpha, width, crop);
  let changed = false;
  for (let y = 0; y < crop.height; y++) {
    for (let x = 0; x < crop.width; x++) {
      const index = (y + crop.top) * width + x + crop.left;
      const localIndex = y * crop.width + x;
      const distance = distances[localIndex];
      if (!distance) continue;
      const depth = !smart && distance <= blendRadius ? Math.min(
        featherDepth(alpha, index, 1, x + crop.left, width),
        featherDepth(alpha, index, width, y + crop.top, height),
      ) : blendRadius + 1;
      const target = index * 4;
      let weight = alpha[index] / 255 * Math.min(1, distance / depth);
      if (keepNeutrals) {
        const spread = chroma(result, target);
        if (spread <= 12) continue;
        weight *= Math.min(1, (spread - 12) / 20);
      }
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

// When the model has already printed an upright, round mark, register its rim
// to the original artwork. Keep the model's silhouette and surface lighting.
// A missing rim, occlusion, different ink or unmatched interior leaves it alone.
export async function restoreRoundPrint(image, artwork) {
  const ref=await sharp(artwork,{limitInputPixels:40_000_000}).flatten({background:'#fff'}).toColourspace('srgb')
    .resize(1536,1536,{fit:'inside',withoutEnlargement:true}).raw().toBuffer({resolveWithObject:true});
  const bounds=(bitmap,inside)=>{
    const {width:w,height:h,channels:c}=bitmap.info, data=bitmap.data;
    let l=w,r=-1,t=h,b=-1;
    for(let y=0,k=0;y<h;y++)for(let x=0;x<w;x++,k+=c) {
      if(!inside(data[k],data[k+1],data[k+2])) continue;
      if(x<l)l=x;if(x>r)r=x;if(y<t)t=y;if(y>b)b=y;
    }
    const rx=(r-l+1)/2,ry=(b-t+1)/2;
    if(Math.min(rx,ry)<52 || rx/ry<.72 || rx/ry>1.25 || l<1 || t<1 || r>=w-1 || b>=h-1)return;
    const x=(r+l)/2,y=(t+b)/2;
    const at=(u,v)=>c*(Math.round(y+v*ry)*w+Math.round(x+u*rx));
    return {l,r,t,b,x,y,rx,ry,at};
  };
  const src=bounds(ref,(r,g,b)=>Math.min(r,g,b)<180);
  if(!src || Math.abs(src.rx/src.ry-1)>.035) return;
  const offset=src.at(0,-.973),ink=ref.data.subarray(offset,offset+3);
  if(Math.max(...ink)-Math.min(...ink)<85)return;
  const rim=(r,g,b)=>Math.abs(ink[0]-r)<60 && Math.abs(ink[1]-g)<60 && Math.abs(ink[2]-b)<60;
  const out=await decode(image).toColourspace('srgb').ensureAlpha().raw().toBuffer({resolveWithObject:true});
  const dst=bounds(out,rim);
  if(!dst || dst.rx>src.rx || dst.ry>src.ry)return;
  const points=240,radii=[],turn=2*Math.PI/points;
  for(let n=0;n<points;n++) {
    const x=Math.cos(n*turn),y=Math.sin(n*turn);
    const j=src.at(x*.973,y*.973);
    if(!rim(ref.data[j],ref.data[j+1],ref.data[j+2]))return;
    let d=1.13;
    for(;d>.86;d-=.0025){
      if(Math.abs(d*x)>1 || Math.abs(d*y)>1)continue;
      const k=dst.at(d*x,d*y);
      if(rim(out.data[k],out.data[k+1],out.data[k+2]))break;
    }
    if(d<=.86)return;
    radii.push(d);
  }
  const smooth=radii.map((v,i)=>(2*v+radii[(i+1)%points]+radii[(i+points-1)%points])/4);
  const inside=(x,y)=>{
    const u=(x-dst.x)/dst.rx,v=(y-dst.y)/dst.ry;
    const pos=(Math.atan2(v,u)/turn+points)%points,i=Math.floor(pos);
    const radius=smooth[i]+(smooth[(i+1)%points]-smooth[i])*(pos-i);
    return [u/radius,v/radius];
  };
  let matches=0,total=0;
  for(let y=dst.t;y<=dst.b;y+=4)for(let x=dst.l;x<=dst.r;x+=4) {
    const [u,v]=inside(x,y);
    if(u*u+v*v>.81)continue;
    const a=src.at(u,v),b=4*(y*out.info.width+x);
    if([0,1,2].every(c=>Math.abs(ref.data[a+c]-out.data[b+c])<65))matches++;
    total++;
  }
  if(!total || matches/total<.65)return;
  // Downsample the supplied artwork before subpixel warping to avoid
  // aliasing type and fine strokes. Leave the outer antialiased edge intact.
  const size=Math.ceil(2.4*Math.max(dst.rx,dst.ry));
  const raster=await sharp(ref.data,{raw:ref.info}).extract({left:src.l,top:src.t,width:src.rx*2,height:src.ry*2})
    .resize(size,size,{fit:'fill'}).raw().toBuffer();
  for(let y=dst.t;y<=dst.b;y++)for(let x=dst.l;x<=dst.r;x++){
    const [u,v]=inside(x,y),d=Math.hypot(u,v);
    if(d>=.995)continue;
    const sx=(u+1)*(size-1)/2,sy=(v+1)*(size-1)/2,ix=Math.floor(sx),iy=Math.floor(sy);
    const fx=sx-ix,fy=sy-iy,k=4*(y*out.info.width+x),mix=Math.min(1,(.995-d)*55);
    for(let c=0;c<3;c++){
      const p=(iy*size+ix)*3+c,q=p+size*3;
      const value=(raster[p]*(1-fx)+raster[p+3]*fx)*(1-fy)+(raster[q]*(1-fx)+raster[q+3]*fx)*fy;
      const light=Math.max(.88,Math.min(1.03,(out.data[k+c]+35)/(value+35)));
      out.data[k+c]=Math.min(255,Math.round(value*(.77+.23*light)*mix+out.data[k+c]*(1-mix)));
    }
  }
  return sharp(out.data,{raw:out.info}).png().toBuffer();
}
