import sharp from 'sharp';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {readFile, writeFile, rm} from 'node:fs/promises';
import {vectorize} from './vector.mjs';
const run=promisify(execFile);
const curl=process.platform==='win32'?path.join(process.env.SystemRoot||'C:\\Windows','System32','curl.exe'):'/usr/bin/curl';
const catalogs=new Map();
const need=(ok,msg)=>{if(!ok)throw Error(msg)};
const number=x=>Number.isFinite(x)&&x>0&&x<=10000;
async function fetchPublic(url,n){
  try {
    // No shell, curlrc, cookies, arbitrary redirects or client-defined hosts.
    const {stdout}=await run(curl,['-q','-fsS','--proto','=https','--retry','2','--retry-delay','1','--retry-max-time','20','--connect-timeout','7','--max-time','14','--max-filesize',String(n),'--compressed',url],
      {encoding:'buffer',windowsHide:true,timeout:36500,maxBuffer:n});
    return stdout;
  }catch(e){
    const label=url.includes('alicdn.com/')?'款式图片':'商品页';
    const reason=e.killed||e.code===28?'连接超时':e.code===22?'服务器拒绝访问':e.code==='ENOENT'?'未找到系统 curl':'网络连接失败';
    throw Error(label+reason+'。请重新读取或重选该款，尚未提交生图。');
  }
}
function field(doc,key){
  const i=doc.indexOf('"'+key+'":');
  if(i<0)return;
  const start=i+key.length+3;
  const scalar=doc.slice(start,start+36).match(/^\s*(\d+)(?=\s*[,}])/);
  if(scalar)return scalar[1];
  let depth=0,quoted=false;
  for(let n=start;n<doc.length;n++){
    const c=doc[n];
    if(quoted&&c==='\\'){n++;continue}
    if(c==='"')quoted=!quoted;
    if(quoted)continue;
    if(c==='['||c==='{')depth++;
    if(c===']'||c==='}')depth--;
    if(!depth&&(c===']'||c==='}'||c==='"')){
      try{return JSON.parse(doc.slice(start,n+1))}catch{return}
    }
  }
}
// Only remove an identifiable colour. Unrecognised options must not share one set of dimensions.
const colourWord=/(?:奶茶杏|月光银|曜石灰|樱花粉|卡其|咖啡|香槟金|玫瑰金|藏青|透明|(?:浅|深|亮|乳|纯|象牙|米|天|宝|酒|墨|军|草|雾霾|湖|海|炭|碳|本|原|藏|水|暗|大|玫|粉|橄榄)?[黑白灰红粉橙黄绿蓝紫棕咖褐青金银杏米茶驼橘彩])色?|(?:black|white|gr[ea]y|red|green|blue|pink|yellow|purple|orange|brown|khaki|beige|navy|silver|gold)\b/i;
// Read an edge, not the first matching character inside a material or part such as 金属 or 茶隔.
const colourEnd=new RegExp('(?:'+colourWord.source+')$','i');
const colourStart=new RegExp('^(?:'+colourWord.source+')','i');
function splitColour(label){
  const text=label.trim().replace(/款$/,'').trim();
  const suffix=text.match(colourEnd);
  const prefix=text.match(colourStart);
  const colour=suffix||(prefix&&(/色$|^[a-z]+$/i.test(prefix[0])||/^[\s\d-]/.test(text.slice(prefix[0].length)))?prefix:null);
  if(!colour)return {color:text,detail:text};
  const detail=(text.slice(0,colour.index)+' '+text.slice(colour.index+colour[0].length)).trim()
    .replace(/^[-·：: /]+|[-·：: /]+$/g,'');
  return {color:colour[0],detail};
}
// Unit may follow each axis (30cm×35cm) or the whole measurement (宽30高35厘米).
const axis=String.raw`(\d+(?:\.\d+)?)\s*(厘米|毫米|英寸|英尺|公分|inch(?:es)?|cm|mm|in\b|["″]|米(?!色)|m\b)?`;
const dimensions=new RegExp(String.raw`(?:宽(?:度)?\s*[:：]?\s*)?`+axis+
  String.raw`\s*(?:[*x×]\s*(?:高度?)?|高度?)\s*[:：]?\s*`+axis+
  String.raw`(?:\s*[*x×]\s*`+axis+')?','i');
function readSize(name){
  const match=name.match(dimensions);
  if(!match)return {sizes:[],unit:''};
  const sizes=[match[1],match[3],match[5]].map(x=>Number(x)||null);
  const units=[match[2],match[4],match[6]].map(x=>(x||'').toLowerCase().replace(/^(厘米|公分)$/,'cm').replace(/^毫米$/,'mm'));
  const explicit=[...new Set(units.filter(Boolean))];
  const mixed=explicit.length>1;
  return {match,sizes,unit:mixed?'mixed':explicit[0]||'',mixed};
}
export function parseOffer(doc,offer){
  const id=field(doc,'offerId');
  need(id,'1688 未返回公开款式，可能需要登录或验证。没有提交生图。');
  need(String(id)===offer,'商品编号与链接不一致，请选择同一商品的详情页。');
  const props=field(doc,'skuProps');
  const groups=new Map();
  need(Array.isArray(props),'该页面未提供公开款式数据，请补充商品图。');
  const pictureProp=props.find(p=>Array.isArray(p?.value)&&p.value.some(v=>v?.imageUrl));
  for(const v of (pictureProp?.value||[]).slice(0,350)){
    const url=String(v?.imageUrl||'').replace(/^\/\//,'https://');
    if(url.length>1500||url.includes('/../'))continue;
    if(!/^https:\/\/[a-z0-9-]+\.alicdn\.com\/img\/[\w./@%+!-]+\.(?:jpe?g|png|webp)$/i.test(url))continue;
    const name=String(v.name||'').split(';')[0].trim().slice(0,95);
    // Keep unbracketed dimensions out of the colour, and never mix unlike units.
    const {match:size,sizes,unit,mixed}=readSize(name);
    const prefix=name.split(/[【（(［\[]/)[0];
    const inline=size&&size.index<prefix.length;
    const before=inline?prefix.slice(0,size.index).trim():prefix.trim();
    const after=inline?prefix.slice(size.index+size[0].length).trim():'';
    const variant=name.slice(prefix.length).replace(/[【】]/g,' ').replace(/\*/g,' × ').trim();
    const style=name.match(/^(.+款|(?:【[^】]+】)+)\s*[-·：:]?\s*([一-龥]{1,8})$/);
    const styled=style&&!splitColour(style[2]).detail?style:null;
    const suffixColour=!before&&after&&!splitColour(after).detail;
    const label=splitColour(suffixColour?after:before);
    const color=styled?.[2]||label.color||name;
    const depth=after.match(/^厚(?:度)?\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(?:cm|厘米|公分)$/i);
    const useDepth=depth&&!sizes[2]&&unit==='cm'&&number(Number(depth[1]));
    if(useDepth)sizes[2]=Number(depth[1]);
    const dims=/^(cm)?$/.test(unit)?sizes:[];
    const measure=mixed?size[0].trim():sizes.filter(Boolean).join(' × ')+(unit?' '+unit:'');
    const extra=suffixColour||useDepth?'':after;
    const spec=styled?.[1]||[label.detail,inline&&measure,extra,variant].filter(Boolean).join(' · ')||'按商品图选款';
    const key=JSON.stringify([spec,sizes,unit]);
    if(!groups.has(key))groups.set(key,{spec,dims,items:[]});
    const g=groups.get(key);
    if(!g.items.some(x=>x.name===name&&x.url===url))g.items.push({name,color,url});
  }
  need(groups.size,'没有带独立原图的商品规格，无法自动套图。');
  return {title:String(field(doc,'offerTitle')||'1688 商品').slice(0,90),offer,groups:[...groups.values()]};
}
async function getAsset(item){
  if(!item.bytes){
    const bytes=await fetchPublic(item.url,8*1024*1024);
    const raw=sharp(bytes,{limitInputPixels:20000000});
    const meta=await raw.metadata();
    need(['jpeg','png','webp'].includes(meta.format)&&meta.width>=180&&meta.height>=180,'商品图不完整，请更换款式。');
    item.bytes=await raw.autoOrient().resize({width:2400,height:2400,fit:'inside',withoutEnlargement:true}).jpeg({quality:98,chromaSubsampling:'4:4:4'}).toBuffer();
    if(meta.format==='jpeg'&&(!meta.orientation||meta.orientation===1)&&Math.max(meta.width,meta.height)<=2400)item.bytes=bytes;
  }
  return item.bytes;
}
export async function tradeRequest(a,thread,api){
  need(thread,'请在当前对话打开商品图标注。');
  const now=Date.now();
  for(const [key,c] of catalogs)if(c.expires<now)catalogs.delete(key);
  if(a.action==='lookup'||a.action==='saved'){
    const m=String(a.url).trim().match(/^https:\/\/detail\.1688\.com\/offer\/(\d{6,18})\.html(?:[?#][^\s]*)?$/i);
    need(m,'请粘贴完整的 https://detail.1688.com/offer/数字.html 商品链接。');
    let doc;
    if(a.action==='saved'){
      need(typeof a.page==='string' && a.page.length<=1024*1024,'商品款式信息过大，请重新保存商品页。');
      doc=a.page;
    }else{
      const bytes=await fetchPublic('https://detail.1688.com/offer/'+m[1]+'.html',5*1024*1024);
      const utf=new TextDecoder('utf8').decode(bytes);
      doc=/<meta[^>]*charset=["' ]*gb(2312|k|18030)/i.test(utf.slice(0,4000))?new TextDecoder("gb18030").decode(bytes):utf;
    }
    const info=parseOffer(doc,m[1]);
    const token=randomUUID();
    for(const [k,v] of catalogs)if(v.thread===thread)catalogs.delete(k);
    catalogs.set(token,{...info,thread,expires:now+30*60*1000});
    return {token,offer:info.offer,title:info.title,groups:info.groups.map(g=>({...g,items:g.items.map(({name,color})=>({name,color}))}))};
  }
  const c=catalogs.get(a.token);
  need(c&&c.thread===thread,'商品已过期，请重新读取链接。');
  const g=Number.isInteger(a.group)&&c.groups[a.group];
  need(g&&Array.isArray(a.indices)&&a.indices.length>0&&a.indices.length<=16&&new Set(a.indices).size===a.indices.length,'请选择同一规格的 1–16 款。');
  const items=a.indices.map(i=>{need(Number.isInteger(i)&&g.items[i],'商品规格发生变化，请重选。');return g.items[i]});
  if(a.action==='preview'){
    need(items.length===1,'一次预览一个款式。');
    return {thumb:(await sharp(await getAsset(items[0])).resize(400,400,{fit:'inside'}).jpeg({quality:87}).toBuffer()).toString('base64')};
  }
  need(a.action==='make'&&!c.busy&&!c.sent,'此批已提交，请检查修图记录。');
  need(number(a.width)&&number(a.height)&&(a.depth===undefined||a.depth===0||number(a.depth)),'请核实商品宽、高（厘米）。不清楚的厚度请留空。');
  need(typeof a.common==='string'&&a.common.length<=1000&&typeof a.ink==='string'&&/^#[a-f0-9]{6}$/i.test(a.ink),'请核对颜色和整套要求。');
  need(typeof a.logo==='string'&&a.logo.length<4500000,'请上传清晰的单色标志。');
  c.busy=true;
  try{
    const logo=Buffer.from(a.logo,'base64');
    const meta=await sharp(logo,{limitInputPixels:4000000}).metadata();
    need(meta.format==='png'&&meta.hasAlpha,'请上传透明底的单色 LOGO。');
    const {svg}=await vectorize(logo);
    const alpha=await sharp(Buffer.from(svg)).ensureAlpha().extractChannel('alpha').stats();
    need(alpha.channels.at(-1).min<5&&alpha.channels.at(-1).max>120,'LOGO 必须有透明背景和清晰图形。');
    const labels=items.map((v,i)=>{const s=v.color.replace(/[^一-龥]/g,'').slice(0,5);return (s||'款式')+'单品'}).concat(['使用场景','丝印效果','英文尺寸','展示首图']);
    const n=items.length,ids=labels.map(()=>randomUUID());
    const target=a.target??ids.length-1;
    need(Number.isInteger(target)&&target>=0&&target<ids.length,'请选择回传图片。');
    const setPlan={labels,returnIndex:target,trade:true};
    const dims=[a.width,a.height,a.depth].filter(Boolean);
    const model=[];
    for(const item of items)model.push((await getAsset(item)).toString('base64'));
    const prepared=[];
    try{
      for(const [i,id] of ids.entries()){
        const goal=i<n?'从此款实拍中提取一个商品，纯白背景正面平视居中。去掉人物、广告及尺寸标注，保留本款原色、比例、接缝与全部配件。所有颜色采用同一机位和构图。':i===n?'只做第一款商品的独立真实使用场景，保证真实尺寸关系，去掉原图标注和广告，不加字。':'由已核实的成品本地合成，不调用模型。';
        const text=labels[i]+'。'+goal+' 产品主体宽 '+a.width+' cm，高 '+a.height+' cm。';
        const annotations=JSON.stringify([{tool:'rectangle',points:[[0,0],[1,1]],text,batchIds:ids,setPlan}]);
        await api.prepare({id,source:model[i]||model[0],name:'1688-'+c.offer+'-'+labels[i],instruction:a.common,annotations,forceNew:true},thread);
        prepared.push(id);
      }
      await writeFile(path.join(api.directory(ids[0]),'trade.json'),JSON.stringify({offer:c.offer,flat:/帆布袋|手提袋|帆布包/.test(c.title),ids,labels,dims,ink:a.ink,svg,n,thread}),{flag:'wx',mode:0o600});
      for(const id of ids)need((await api.claimSend(id,thread)).structuredContent.send,'此单已提交，请查看修图记录。');
    }catch(e){for(const id of prepared)await writeFile(path.join(api.directory(id),'failed.json'),JSON.stringify({reason:'整套准备未完成，未发送。'}),{flag:'wx'}).catch(()=>{});throw e}
    c.sent=true;
    return {ids,labels,target,count:n+1};
  }finally{c.busy=false}
}

// Estimate the white backdrop from the border. Low-contrast products can be lighter than #f2f2f2.
async function foreground(png){
  const {data,info:{width:w,height:h}}=await sharp(png).flatten({background:'white'}).toColourspace('srgb').removeAlpha().raw().toBuffer({resolveWithObject:true});
  const edge=[];
  for(let x=0;x<w;x++)edge.push(x*3,((h-1)*w+x)*3);
  for(let y=1;y<h-1;y++)edge.push(y*w*3,(y*w+w-1)*3);
  const [r,g,b]=[0,1,2].map(k=>edge.map(i=>data[i+k]).sort((a,b)=>a-b)[Math.floor(edge.length/2)]);
  const contrast=i=>Math.max(Math.abs(data[i]-r),Math.abs(data[i+1]-g),Math.abs(data[i+2]-b));
  const noise=edge.map(contrast).sort((a,b)=>a-b)[Math.floor(edge.length*.9)];
  const weak=Math.min(13,Math.max(2,noise+1));
  const rows=[],cols=new Uint32Array(w);
  let strongWidth=0,width=0;
  for(let y=0;y<h;y++){
    const row={y,left:w,right:-1,count:0,dark:0,a:w,b:-1};
    for(let x=0;x<w;x++){
      const i=(y*w+x)*3;
      if(contrast(i)<=weak)continue;
      cols[x]++;row.count++;row.left=Math.min(row.left,x);row.right=x;
      if(Math.min(data[i],data[i+1],data[i+2])<242){row.dark++;row.a=Math.min(row.a,x);row.b=x}
    }
    width=Math.max(width,row.count);
    strongWidth=Math.max(strongWidth,row.dark);
    rows.push(row);
  }
  // A dark horizontal seam may span the full width of an otherwise pale item.
  const pale=strongWidth<width*.9 || rows.reduce((n,row)=>n+row.dark,0)<rows.reduce((n,row)=>n+row.count,0)*.7;
  return {w,h,rows,cols,width,strongWidth,pale};
}
async function silhouette(png,flat){
  const {w,h,rows,cols,width,strongWidth,pale}=await foreground(png);
  let x,y,right,bottom;
  if(flat){
    // Only flat bags use the broad rows of the bag body, excluding handles and faint shadows.
    const body=rows.filter(row=>pale?row.count>=width*.84:row.dark>=strongWidth*.84);
    const mid=body[Math.floor(body.length*.5)];
    x=pale?mid.left:mid.a;right=pale?mid.right:mid.b;y=body[0].y;bottom=body.at(-1).y;
  }else{
    // Keep curved ends and narrow necks. Ignore isolated specks in the margins.
    const horizontal=row=>row.count>=Math.max(3,w*.004),vertical=n=>n>=Math.max(3,h*.004);
    x=cols.findIndex(vertical);right=cols.findLastIndex(vertical);
    y=rows.findIndex(horizontal);bottom=rows.findLastIndex(horizontal);
  }
  need(x>=0&&y>=0&&right-x>w*.025&&bottom-y>h*.025,'主体轮廓不清晰，请检查白底图后再合成。');
  return {x,y,w:right-x+1,h:bottom-y+1,width:w,height:h,pale};
}
export async function tradeStage(job,loadJob){
  const {batchIds:ids,setPlan}=job.annotations[0];
  const root=await loadJob(ids[0],job.saved.thread);
  const plan=await readTrade(root);
  const index=plan.ids.indexOf(job.id);
  need(index>=0 && plan.thread===job.saved.thread && JSON.stringify(plan.ids)===JSON.stringify(ids) &&
    JSON.stringify(plan.labels)===JSON.stringify(setPlan.labels) && plan.ids.length===plan.n+4,'请检查本套外贸商品的原单。');
  return {index,plan};
}
export async function normalizeWhite(data,{index,plan}){
  if(index>=plan.n||!plan.flat)return data;
  const b=await silhouette(data,plan.flat);
  const ratio=plan.dims[0]/plan.dims[1]/(b.w/b.h);
  need(Math.abs(1-ratio)<.105,'袋身比例偏差超过 10%，请按原始规格重出白底图。');
  const size=Math.max(b.width,b.height);
  const w=Math.round(b.width*ratio);
  // Correct small deviations in flat, straight-on rectangular products only.
  const out=Math.max(size,w);
  return sharp(data).resize(w,b.height,{fit:'fill'}).extend({left:Math.floor((out-w)/2),right:Math.ceil((out-w)/2),
    top:Math.floor((out-b.height)/2),bottom:Math.ceil((out-b.height)/2),background:'white'}).png().toBuffer();
}
async function inkPrint(data,box,svg,ink){
  const {data:plane,info}=await sharp(data).ensureAlpha().raw().toBuffer({resolveWithObject:true});
  const mark=await sharp(Buffer.from(svg),{density:180}).trim({threshold:5}).png().toBuffer();
  const {data:stencil,info:s}=await sharp(mark).resize(Math.round(box.w*.50),Math.round(box.h*.45),{fit:'inside'}).ensureAlpha().raw().toBuffer({resolveWithObject:true});
  const left=Math.round(box.x+(box.w-s.width)/2),top=Math.round(box.y+box.h*.46-s.height/2);
  const colour=Buffer.from(ink.slice(1),'hex');
  for(let y=0;y<s.height;y++)for(let x=0;x<s.width;x++){
    const offset=((top+y)*info.width+left+x)*4;
    const a=.973*stencil[(y*s.width+x)*4+3]/255;
    if(!a)continue;
    const light=.58+.46*(plane[offset]*.299+plane[offset+1]*.587+plane[offset+2]*.114)/255;
    for(let k=0;k<3;k++)plane[offset+k]=Math.min(255,Math.round(plane[offset+k]*(1-a)+a*colour[k]*light));
  }
  return sharp(plane,{raw:info}).png().toBuffer();
}
const inches=cm=>(cm/2.54).toFixed(2)+'"';
async function measurements(data,b,dims){
  const side=1440,scale=1100/Math.max(b.width,b.height),ox=120,oy=76;
  const x=Math.round(ox+scale*b.x),y=Math.round(oy+scale*b.y),r=Math.round(x+scale*b.w),t=Math.round(y+scale*b.h);
  const mid=(x+r)/2,cy=(y+t)/2;
  const vertical=Math.min(1260,Math.max(r+70,Math.round(ox+scale*b.width*.88))),txt=vertical+61;
  const svg=Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1440" height="1440">'+
    '<g stroke="#333f40" stroke-width="2.5" fill="none"><path d="M'+x+' 1222v38m0-19H'+r+'m0-19v38M'+(vertical-20)+' '+y+'h40m-20 0V'+t+'m-20 0h40"/></g>'+
    '<g fill="#243536" font-family="Arial,Helvetica,sans-serif" font-size="40" text-anchor="middle"><text x="'+mid+'" y="1306">Width  '+inches(dims[0])+'</text>'+
    '<text transform="translate('+txt+' '+cy+') rotate(-90)">Height  '+inches(dims[1])+'</text>'+
    (dims.length===3?'<text x="'+mid+'" y="1372">Depth  '+inches(dims[2])+'</text>':'')+'</g></svg>');
  const input=await sharp(data).resize(1100,1100,{fit:'inside'}).png().toBuffer();
  return sharp({create:{width:side,height:side,channels:3,background:'white'}}).composite([{input,left:ox,top:oy},{input:svg}]).png().toBuffer();
}
async function cover(whites,scene,printed,pale){
  const layers=[];
  const place=async(buf,left,top,w,h,trim)=>{
    const image=sharp(buf);
    if(trim)image.trim({background:'#ffffff',threshold:13});
    const {data,info}=await image.resize(w,h,{fit:'inside'}).png().toBuffer({resolveWithObject:true});
    layers.push({input:data,left:Math.round(left+(w-info.width)/2),top:Math.round(top+(h-info.height)/2)});
  };
  // Trimming a near-white product after printing can leave only the dark logo.
  await place(printed,30,38,484,912,!pale);
  await place(scene,535,56,425,425,false);
  const cols=Math.min(4,whites.length),rows=Math.ceil(whites.length/cols),cw=444/cols,ch=391/rows;
  for(const [i,v] of whites.entries()){
    const keepCanvas=i===0?pale:(await foreground(v)).pale;
    await place(v,526+i%cols*cw,516+Math.floor(i/cols)*ch,Math.floor(cw-12),Math.floor(ch-10),!keepCanvas);
  }
  return sharp({create:{width:1000,height:1000,channels:3,background:'white'}}).composite(layers).png().toBuffer();
}
const readTrade=async job=>JSON.parse(await readFile(path.join(job.dir,'trade.json'),'utf8'));
export async function composeTrade(id,thread,api){
  need(thread,'请在本对话合成。');
  const root=await api.loadJob(id,thread);
  need(root.saved?.thread===thread&&root.annotations[0]?.setPlan?.trade&&root.annotations[0]?.batchIds?.[0]===id,'请使用本套外贸商品的第一条单号。');
  const t=await readTrade(root);
  need(t.thread===thread&&t.ids[0]===id,'请核实本套首单编号。');
  const members=await Promise.all(t.ids.map(x=>api.loadJob(x,thread)));
  need(members.every(j=>j.saved.thread===thread&&JSON.stringify(j.annotations[0].batchIds)===JSON.stringify(t.ids)&&JSON.stringify(j.annotations[0].setPlan)===JSON.stringify(root.annotations[0].setPlan)),'本套单据不完整。');
  need(members.slice(0,t.n+1).every(j=>j.result),'请先完成所有单品和场景图。');
  const files=members.map(j=>path.join(j.dir,api.outputName));
  const whites=await Promise.all(files.slice(0,t.n).map(f=>readFile(f)));
  const scene=await readFile(files[t.n]);
  const base=whites[0],box=await silhouette(base,t.flat);
  const printed=await inkPrint(base,box,t.svg,t.ink);
  const results=[printed,await measurements(base,box,t.dims),await cover(whites,scene,printed,box.pale)];
  for(const [i,result] of results.entries()){
    const j=members[t.n+i+1];
    if(j.result)continue;
    const temp=path.join(j.dir,randomUUID()+'.png');
    await writeFile(temp,result,{mode:0o600,flag:'wx'});
    try{await api.finish({id:j.id,candidatePath:temp,detailReview:['以矢量轮廓单色丝印，复核墨色和位置','根据确认的厘米数换算英寸','取本套已完成的成品排版'][i]},thread,true)}
    finally{await rm(temp,{force:true})}
  }
  return {ids:t.ids,labels:t.labels,files,returnIndex:root.annotations[0].setPlan.returnIndex,inches:t.dims.map(inches)};
}
