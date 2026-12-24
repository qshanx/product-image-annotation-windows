import sharp from 'sharp';
import { createHash } from 'node:crypto';

export const inspectionSchema={
  type:'array', minItems:1, maxItems:6,
  description:'根据图 1 实际可见内容填写。x、y 为干净底图（局修用裁片）从左、从上 0–1 坐标。分别记录数量、连接、颜色来源和文字等具体依据。',
  items:{type:'object',additionalProperties:false,required:['label','fact','intent','x','y'],properties:{
    basis:{type:'integer',minimum:1,maximum:5,description:'依据的图片序号，1 为底图，2 起对应顺序参考图。位置一律在底图定位。'},
    label:{type:'string',maxLength:20},fact:{type:'string',maxLength:96},
    intent:{type:'string',enum:['保留','修改','待辨']},
    x:{type:'number',minimum:0,maximum:1},y:{type:'number',minimum:0,maximum:1},
  }},
};

export function inspectParts(parts, keepProduct, job, scene) {
  if (!Array.isArray(parts) || !parts.length || parts.length>6) throw Error('每单核对 1 至 6 个部位。');
  const clean=(t,n)=>{
    if (typeof t!=='string' || !t.trim() || t.length>n || /[\p{Cc}]/u.test(t)) throw Error('请用简短的一行写下部件及依据。');
    return t.trim();
  };
  const {width,height,crop}=job.saved;
  const list=parts.map(p=>{
    if (!p || !['保留','修改','待辨'].includes(p.intent) ||
        ![p.x,p.y].every(v=>Number.isFinite(v)&&v>=0&&v<=1)) throw Error('请核对部件用途和 0 至 1 范围内的位置。');
    const basis=p.basis===undefined ? 1 : p.basis;
    if(!Number.isInteger(basis) || basis<1 || basis>job.references.length+1)
      throw Error('部件依据须为本单底图或实际添加的参考图。');
    return {basis,label:clean(p.label,20),fact:clean(p.fact,96),intent:p.intent,u:p.x,v:p.y,
      x:(crop.left+p.x*crop.width)/width,y:(crop.top+p.y*crop.height)/height};
  });
  // Keep free-form edits untouched. Scene presets can carry a short,
  // explicit preservation request but must not override a request to edit.
  const [preset,...notes]=(job.saved.instruction??'').trim().split('\n');
  const preserve=notes.join('').replace(/[，。、,.！!\s]/gu,'');
  const joint=job.saved.mode==='scene-local';
  const [box]=job.annotations;
  // Only an explicit, bounded edit may share a scene with original-product restoration.
  const bounded=joint && job.annotations.length===1 && box.tool==='rectangle' &&
    box.role!=='protect' && !box.angle && box.points.length===2 && box.text.trim() &&
    list.some(p=>p.intent==='保留') && list.some(p=>p.intent==='修改') &&
    list.every(p=>{
      const [[x,y],[u,v]]=box.points;
      const inside=(p.x-x)*(p.x-u)<=0 && (p.y-y)*(p.y-v)<=0;
      return Math.abs((x-u)*(y-v))<=.16 && p.intent===(inside?'修改':'保留');
    });
  const enabled=Boolean(scene && keepProduct===true &&
    /^智能场景｜(自动匹配|办公桌面|户外露营|城市通勤|居家日常)$/u.test(preset) &&
    /^(?:只换(?:背景|环境|场景))?(?:(?:商品|主体|产品|实物|其他|其余)(?:保持原样|不动|不变|保持不变))?$/u.test(preserve) &&
    (joint ? bounded && !preserve : list.every(p=>p.intent==='保留') && !job.annotations.some(a=>a.text.trim())) &&
    !job.references.length);
  // Never narrow a multi-action request or a neutral/metallic recolour.
  const [change,...keep]=bounded ? box.text.trim().replace(/[。.]$/,'').split(/[，,]/).map(s=>s.trim()) : [];
  const trimColor=enabled && joint && list.filter(p=>p.intent==='修改').length===1 &&
    /^(?:请)?(?:只|仅)(?:把|将)?(?:[\p{Script=Han}]{1,5}的)?[深浅亮暗酒天宝墨湖玫]?[红橙黄绿青蓝紫粉]色(?:斜向?|侧边|前袋)?(?:拉链|织带|滚边|镶边|饰条|缝线|包边|肩带|绳带|提手)(?:改为|改成|换成|变成)[深浅亮暗酒天宝墨湖玫]?[红橙黄绿青蓝紫粉]{1,2}色$/u.test(change) &&
    keep.every(clause=>clause.replace(/^(?:保留|保持)/,'').replace(/(?:不变|不动)$/,'').split(/[和与及、]/).every(
      term=>/^(?:[上下左右]方)?[黑白灰银金]?色?(?:面料|织纹|纹理|拉链|织带|拉头|五金|材质|金属|配件)$/.test(term)));
  const id=createHash('sha256').update(JSON.stringify([job.id,list,enabled,...(trimColor?['trim']:[])])).digest('hex').slice(0,20);
  return {id,parts:list,enabled,...(trimColor && {trimColor})};
}

// Crops are inspection evidence only. No graphic or pointer enters the model's input list.
export async function inspectionSheet(input, crop, spots) {
  if (!spots.length) return;
  const gap=4, cols=Math.min(spots.length,3,Math.ceil(Math.sqrt(spots.length)));
  const side=Math.min(crop.width,crop.height,Math.max(64,Math.min(420,Math.round(Math.max(crop.width,crop.height)*.24))));
  const tile=Math.max(256,side);
  const raw=await sharp(input,{limitInputPixels:16_000_000}).toColourspace('srgb').ensureAlpha().raw().toBuffer({resolveWithObject:true});
  const layers=[];
  for (const [i,p] of spots.entries()){
    const pos=(v,extent)=>Math.max(0,Math.min(extent-side,Math.round(extent*v-side/2)));
    const patch=await sharp(raw.data,{raw:raw.info})
      .extract({left:pos(p.u,crop.width),top:pos(p.v,crop.height),width:side,height:side})
      .resize(tile,tile).png().toBuffer();
    layers.push({input:patch,left:i%cols*(tile+gap),top:Math.floor(i/cols)*(tile+gap)});
  }
  const data=await sharp({create:{width:cols*(tile+gap)-gap,height:Math.ceil(spots.length/cols)*(tile+gap)-gap,
    channels:3,background:'#e4ede9'}}).composite(layers).png().toBuffer();
  return {type:'image',mimeType:'image/png',data:data.toString('base64')};
}

export function partChecks(plan, inspectionId, results) {
  if ((inspectionId!=null||results!=null) && (!plan || plan.id!==inspectionId)) throw Error('部件清单已变化，请重新读取本单再核对。');
  if (!plan) return;
  if (results!==undefined && (!Array.isArray(results) || results.length!==plan.parts.length ||
      results.some(v=>!['符合','异常','看不清'].includes(v)))) throw Error('请按清单顺序逐项填写符合、异常或看不清。');
  if (results?.some((r,i)=>r==='符合' && plan.parts[i].intent==='待辨'))
    throw Error('待辨部件不能直接确认符合，请用看不清或先按证据更新清单。');
  return plan.parts.map(({label,fact,intent,x,y,basis},i)=>({label,fact,intent,x,y,basis,
    status:results?.[i]??'未核对'}));
}

// Restore only the interior of a same-view opaque item on a studio background.
// Keep the generated contour, holes, contact shadow and surroundings.
export async function protectScene(original, image, approved, editMask, trimColor=false) {
  const skip=reason=>({image, protection:{applied:false,reason}});
  if (approved!==true) return skip(approved==='review'?'有部件未通过核对':'未确认同角度不透明单品或另有修改要求');
  const result=await sharp(image).toColourspace('srgb').ensureAlpha().raw().toBuffer({resolveWithObject:true});
  const {width:w,height:h}=result.info, n=w*h;
  const scaled=(w!==original.info.width||h!==original.info.height);
  if (Math.min(w,h,original.info.width,original.info.height)<180 ||
      Math.abs(w*original.info.height/h/original.info.width-1)>.01) return skip('画幅或尺寸不适合原位合成');
  if (editMask && (editMask.length!==original.info.width*original.info.height || !editMask.some(Boolean)))
    return skip('未能确认修改范围');
  const src=scaled ? await sharp(original.data,{raw:original.info}).resize(w,h,{fit:'fill'}).raw().toBuffer() : original.data;
  const dst=result.data;
  const diff=(a,b,i,j)=>Math.max(Math.abs(a[i]-b[j]),Math.abs(a[i+1]-b[j+1]),Math.abs(a[i+2]-b[j+2]));
  const pad=Math.max(3,Math.round(Math.min(w,h)*.004));
  const studioWhite=232;
  const depth=new Uint8Array(n);
  let count=0,border=0,blank=0;
  for (let i=0;i<n;i++) {
    const k=i*4;
    if (src[k+3]!==255 || dst[k+3]!==255) return skip('图片含透明通道区域');
    const white=Math.min(src[k],src[k+1],src[k+2]);
    if (i<w*pad||i>=n-w*pad||i%w<pad||i%w>=w-pad) {
      border++;
      if(white>=studioWhite) blank++;
    } else if (white<176) { depth[i]=255;count++; }
  }
  if (blank<border*.98 || count<n*.045 || count>n*.79) return skip('背景复杂或主体轮廓不清');
  // Keep bright fittings embedded in a darker surface. An opening onto the
  // studio background is mostly flat white and must show the new scene.
  const limit=(pad*12)**2;
  const queue=new Uint32Array(limit);
  for (let i=w*pad;i<n-w*pad;i++) {
    if(depth[i] || i%w<pad || i%w>=w-pad ||
       depth[i-1]!==255 || depth[i-w]!==255) continue;
    let count=1, opaque=0, lit=0, outside=false;
    queue[0]=i;depth[i]=1;
    for (let q=0;q<count && !outside;q++) {
      const j=queue[q], k=4*j;
      if (Math.min(src[k],src[k+1],src[k+2])<studioWhite) opaque++;
      if (Math.min(dst[k],dst[k+1],dst[k+2])>=160) lit++;
      for (const m of [j-1,j+1,j-w,j+w]) {
        if (depth[m]===255) continue;
        if (m%w<pad || m%w>=w-pad || m<w*pad || m>=n-w*pad ||
            depth[m]===2 || count===limit) { outside=true;break; }
        if (!depth[m]) { queue[count++]=m;depth[m]=1; }
      }
    }
    const fill=!outside && opaque>count*.16 && (count<=pad*pad || lit>count*.34);
    for(let t=0;t<count;t++) depth[queue[t]]=fill?255:2;
  }
  for(let i=0;i<n;i++) if (depth[i]===2) depth[i]=0;
  const inset=pad*2+2;
  for(let i=w;i<n-w;i++) if(depth[i]) depth[i]=1+Math.min(inset,depth[i-1],depth[i-w]);
  let matches=0,edges=0,core=0,similar=0;
  for(let i=n-w-1;i>=w;i--) {
    if (!depth[i]) continue;
    depth[i]=Math.min(depth[i],depth[i+1]+1,depth[i+w]+1);
    const k=i*4;
    if(depth[i]>inset) {
      core++;
      if(diff(src,dst,k,k)<62) similar++;
    }
    if(depth[i]!==1) continue;
    const step=!depth[i-1]||!depth[i+1]?1:w;
    if(diff(src,src,k-step*8,k+step*8)<52) continue;
    edges++;
    for(let offset=-pad+1;offset<pad;offset++){
      const at=k+offset*step*4;
      if(diff(dst,dst,at-step*4,at+step*4)>32){matches++;break;}
    }
  }
  if(core<n*.025 || edges<80 || matches<edges*.72 || similar<core*.86)
    return skip('主体位置、颜色或轮廓未能可靠对齐');
  // Skip candidates that did not actually change the background.
  let outside=0,moved=0;
  for(let i=0;i<n;i++) {
    if(depth[i] || i%w<pad || i%w>=w-pad || i<pad*w || i>=n-pad*w) continue;
    outside++;
    if(diff(src,dst,i*4,i*4)>32) moved++;
  }
  if(moved<outside*.08) return skip('背景变化不足，需复核场景');
  let trim=false;
  if (editMask) {
    // Exclude the real mask after matching the silhouette. Do not count the
    // internal boundary as evidence of a correctly aligned product.
    const sx=original.info.width/w, sy=original.info.height/h;
    const sample=i=>editMask[Math.floor((Math.floor(i/w)+.5)*sy)*original.info.width+Math.floor((i%w+.5)*sx)];
    const chroma=(data,k)=>Math.max(data[k],data[k+1],data[k+2])-Math.min(data[k],data[k+1],data[k+2]);
    // Saturated trim on neutral fabric. Require overlapping colour evidence in
    // both files. A weak signal keeps the full original edit range.
    if(trimColor){
      let total=0,oldColor=0,newColor=0,changed=0;
      for(let i=0;i<n;i++){
        if(!sample(i)) continue;
        const k=i*4,a=chroma(src,k)>=42,b=chroma(dst,k)>=42;
        total++;oldColor+=a;newColor+=b;
        if(a && b && diff(src,dst,k,k)>55) changed++;
      }
      trim=changed>=24 && changed>=Math.max(oldColor,newColor)*.3 &&
        Math.max(oldColor,newColor)<total*.3;
    }
    let edited=0;
    for(let i=w;i<n-w;i++){
      if(!depth[i]) continue;
      if(sample(i) && (!trim || chroma(src,4*i)>18 || chroma(dst,4*i)>18)) { depth[i]=0; edited++; }
      else depth[i]=Math.min(depth[i],depth[i-1]+1,depth[i-w]+1);
    }
    if(!edited) return skip('修改范围与商品没有重叠');
    core=0;
    for(let i=n-w-1;i>=w;i--) {
      if(!depth[i]) continue;
      depth[i]=Math.min(depth[i],depth[i+1]+1,depth[i+w]+1);
      if(depth[i]>inset) core++;
    }
    if(core<n*.025) return skip('可保留的商品区域太小');
  }
  for(let i=0;i<n;i++){
    if(depth[i]<=pad) continue;
    const k=i*4;
    const t=Math.min(1,(depth[i]-pad)/(inset+1-pad));
    for(let c=k;c<k+3;c++) dst[c]=Math.round(dst[c]+(src[c]-dst[c])*t);
  }
  const output=await sharp(dst,{raw:result.info}).png().toBuffer();
  return {image:output,protection:{applied:true,scaled,core,...(editMask && {joint:true}),...(trim && {trim}),edgeMatch:matches/edges}};
}
