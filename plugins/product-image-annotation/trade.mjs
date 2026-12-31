import sharp from 'sharp';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fetchPublic, imageLink, offerFields, publicPage} from './skills/read-1688-product/scripts/offer.mjs';
import {readFile, writeFile, rm} from 'node:fs/promises';
import {vectorize} from './vector.mjs';
const catalogs=new Map();
const need=(ok,msg)=>{if(!ok)throw Error(msg)};
const number=x=>Number.isFinite(x)&&x>0&&x<=10000;
// Only remove an identifiable colour. Unrecognised options must not share one set of dimensions.
const colourWord=/(?:(?:黑|绿|灰|蓝|沙漠|丛林|数码|城市|荒漠|军绿|黑灰)迷彩|桔色|玫瑰红|橘红|胭脂粉|黄赭色|薄荷绿|米灰色|奶茶杏|月光银|曜石灰|樱花粉|卡其|咖啡|香槟金|玫瑰金|藏青|透明|(?:浅|深|亮|乳|纯|象牙|米|天|宝|酒|墨|军|草|雾霾|湖|海|炭|碳|本|原|藏|水|暗|大|玫|粉|橄榄)?[黑白灰红粉橙黄绿蓝紫棕咖褐青金银杏米茶驼橘彩])色?|(?:black|white|gr[ea]y|red|green|blue|pink|yellow|purple|orange|brown|khaki|beige|navy|silver|gold)\b/i;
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
    .replace(/^[-—·：: /]+|[-—·：: /]+$/g,'');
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
  return tradeGroups(offerFields(doc,offer),offer);
}
export const methods=['单色丝印','激光雕刻','UV 印刷','热转印','刺绣'];
export const positions=['正面居中','上部居中','下部居中','笔杆中部','左胸','右胸'];
export function checkPrint(a){
  need(a.process===undefined||methods.includes(a.process),'请选择支持的印刷工艺，例如单色丝印。');
  need(a.position===undefined||positions.includes(a.position),'请选择印刷位置。');
  need(a.angle===undefined||Number.isFinite(a.angle)&&Math.abs(a.angle)<=360,'印刷方向须在 ±360° 内。');
  if(a.length!==undefined)need(number(a.length)&&!a.width&&!a.height&&!a.depth&&!a.deferSize,'长度请独立填写，不能与宽高或暂缓标注同时使用。');
}
export function tradeGroups({title,props},offer,includeMissing=false){
  need(props.length,'该页面未提供公开款式数据，请补充商品图。');
  const groups=new Map();let conflicts=0;
  const pictureProp=includeMissing?props[0]:props.find(p=>Array.isArray(p?.value)&&p.value.some(v=>imageLink(v?.imageUrl)));
  for(const v of (pictureProp?.value||[]).slice(0,350)){
    const url=imageLink(v?.imageUrl);
    if(!url&&!includeMissing)continue;
    // A combined SKU often stores its construction and size AFTER the semicolon.
    const [base,...rest]=String(v.name||v.value||'').slice(0,300).split(/[;；]/).map(x=>x.trim());
    const option=rest.filter(x=>x&&!/^(?:其他|其它)$/.test(x)).join(' · ');
    if(!base||(/有侧/.test(base)&&/无侧/.test(option))||(/无侧/.test(base)&&/有侧/.test(option))||
       (/有底/.test(base)&&/无底/.test(option))||(/无底/.test(base)&&/有底/.test(option))){conflicts++;continue}
    const name=base.slice(0,95);
    // Keep unbracketed dimensions out of the colour, and never mix unlike units.
    const primary=readSize(name),secondary=readSize(option);
    const {match:size,sizes,unit,mixed}=secondary.match&&!primary.match?secondary:primary;
    const prefix=name.split(/[【（(［\[]/)[0];
    const inline=primary.match&&size.index<prefix.length;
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
    const variantName=styled?.[1]||[label.detail,inline&&measure,extra,variant].filter(Boolean).join(' · ');
    const fullSpec=option&&variantName&&option.startsWith(variantName)?option:
      [variantName,option].filter(Boolean).join(' · ')||'按商品图选款';
    const key=JSON.stringify([fullSpec,sizes,unit]);
    const directional=/宽(?:度)?.*高/.test(fullSpec)||/宽(?:度)?.*高/.test(name)||
      (/竖[版板]/.test(fullSpec)&&dims[0]<dims[1])||(/横[版板]/.test(fullSpec)&&dims[0]>dims[1]);
    const confirmed=unit==='cm'&&directional&&number(dims[0])&&number(dims[1]);
    if(!groups.has(key))groups.set(key,{spec:fullSpec,dims,confirmed,items:[]});
    const g=groups.get(key);
    const fullName=option?name+' · '+option:name;
    if(!g.items.some(x=>x.name===fullName&&x.url===url))g.items.push({name:fullName,color,url});
  }
  need(groups.size,'没有带独立原图的商品规格，无法自动套图。');
  // Colour and trim variations without size differences belong on one sheet.
  const all=[...groups.values()];
  if(all.length>1&&all.every(g=>!g.dims.length&&g.items.every(i=>/色|金色配件|银色配件|透明蓝/.test(i.name)&&!/[0-9]|有底|无底|有侧|无侧|套装|组合|赠品|加厚|大号|小号/.test(i.name)))&&
    all.every(g=>/^(?:半钢|全钢|金属|塑料|透明|磨砂|亮面|配件|款|标准|按商品图选款|[黑白蓝红绿银金酒透明色])+$/.test(g.spec))&&all.reduce((n,g)=>n+g.items.length,0)<=16){
    const items=pictureProp.value.map(v=>all.flatMap(g=>g.items).find(i=>i.name===(v.name||v.value))).filter(Boolean);
    if(new Set(items).size===all.reduce((n,g)=>n+g.items.length,0)){
      groups.clear();groups.set('all',{spec:'全部配色',dims:[],confirmed:false,items:items.map(v=>({...v,color:v.name}))});
    }
  }
  return {title:(title||'1688 商品').slice(0,90),offer,groups:[...groups.values()],conflicts};
}
export async function verifiedPhoto(bytes,extension){
  const raw=sharp(bytes,{limitInputPixels:20000000,failOn:'warning'});
  const meta=await raw.metadata();
  need(['jpeg','png','webp'].includes(meta.format)&&(!extension||meta.format===extension.replace(/^jpg$/,'jpeg'))&&
    !(meta.pages>1)&&meta.width>=180&&meta.height>=180,'请提供可完整解码的同款原图，短边至少 180 像素。');
  const jpeg=await raw.autoOrient().flatten({background:'white'}).resize({width:2400,height:2400,fit:'inside',withoutEnlargement:true})
    .jpeg({quality:98,chromaSubsampling:'4:4:4'}).toBuffer();
  if((!extension||(!meta.exif&&!meta.xmp&&!meta.iptc&&!meta.comments?.length))&&meta.format==='jpeg'&&(!meta.orientation||meta.orientation===1)&&Math.max(meta.width,meta.height)<=2400)return bytes;
  return jpeg;
}
export async function getAsset(item){
  if(item.bytes)return item.bytes;
  need(item.url,'缺少这一款的商品图。');
  item.bytes=await verifiedPhoto(await fetchPublic(item.url,8*1024*1024));
  return item.bytes;
}
export async function tradeRequest(a,thread,api,chat){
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
      doc=await publicPage(m[1]);
    }
    const info=parseOffer(doc,m[1]);
    const token=randomUUID();
    for(const [k,v] of catalogs)if(v.thread===thread)catalogs.delete(k);
    catalogs.set(token,{...info,thread,expires:now+30*60*1000});
    return {token,offer:info.offer,title:info.title,groups:info.groups.map(g=>({...g,items:g.items.map(({name,color})=>({name,color}))}))};
  }
  const c=chat||catalogs.get(a.token);
  need(c&&c.thread===thread,'商品已过期，请重新读取链接。');
  const g=Number.isInteger(a.group)&&c.groups[a.group];
  need(g&&Array.isArray(a.indices)&&a.indices.length>0&&a.indices.length<=16&&new Set(a.indices).size===a.indices.length,'请选择同一规格的 1–16 款。');
  const items=a.indices.map(i=>{need(Number.isInteger(i)&&g.items[i],'商品规格发生变化，请重选。');return g.items[i]});
  if(a.action==='preview'){
    need(items.length===1,'一次预览一个款式。');
    return {thumb:(await sharp(await getAsset(items[0])).resize(400,400,{fit:'inside'}).jpeg({quality:87}).toBuffer()).toString('base64')};
  }
  need(a.action==='make'&&!c.busy&&!c.sent,'此批已提交，请检查修图记录。');
  const deferred=!!chat&&a.deferSize===true;
  checkPrint(a);
  need(deferred||number(a.length)||number(a.width)&&number(a.height)&&(a.depth===undefined||a.depth===0||number(a.depth)),'请核实商品宽、高（厘米）。不清楚的厚度请留空。');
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
    const labels=items.map((v,i)=>{const s=v.color.replace(/[^一-龥]/g,'').slice(0,16);return (s||'款式')+'单品'}).concat(['使用场景',a.process&&a.process!=='单色丝印'?a.process+'效果':'丝印效果',...(deferred?[]:['英文尺寸']),'展示首图']);
    const n=items.length,ids=labels.map(()=>randomUUID());
    const target=a.target??ids.length-1;
    need(Number.isInteger(target)&&target>=0&&target<ids.length,'请选择回传图片。');
    const setPlan={labels,returnIndex:target,trade:true};
    const dims=deferred?[]:a.length?[a.length]:[a.width,a.height,a.depth].filter(Boolean);
    const model=[];
    for(const item of items)model.push((await getAsset(item)).toString('base64'));
    if(chat)need(new Set(model).size===items.length,'多款共用同一张实拍，请逐款核实原图，未提交生图。');
    const prepared=[];
    try{
      for(const [i,id] of ids.entries()){
        const goal=i<n?'从此款实拍中提取一个商品，纯白背景正面平视居中。去掉人物、广告及尺寸标注，保留本款原色、比例、接缝与全部配件。所有颜色采用同一机位和构图。':i===n?'只做第一款商品的独立真实使用场景，保证真实尺寸关系，去掉原图标注和广告，不加字。':'由已核实的成品本地合成，不调用模型。';
        const text=labels[i]+'。'+goal+(deferred?' 按实拍保留商品比例，不加尺寸或文字。':
          a.length?' 产品长度 '+a.length+' cm，按实拍比例竖直展示，不加尺寸文字。':' 产品主体宽 '+a.width+' cm，高 '+a.height+' cm'+(a.depth?'，厚 '+a.depth+' cm':'')+'。');
        const annotations=JSON.stringify([{tool:'rectangle',points:[[0,0],[1,1]],text,batchIds:ids,setPlan}]);
        await api.prepare({id,source:model[i]||model[0],name:'1688-'+c.offer+'-'+labels[i],instruction:a.common,annotations,forceNew:true},thread);
        prepared.push(id);
      }
      await writeFile(path.join(api.directory(ids[0]),'trade.json'),JSON.stringify({offer:c.offer,chat:!!chat,deferred,process:a.process,position:a.position,angle:a.angle,flat:/帆布袋|手提袋|帆布包|无纺布袋/.test(c.title),ids,labels,dims,ink:a.ink,svg,n,thread}),{flag:'wx',mode:0o600});
      // A chat plan is created by the active conversation itself. Only the
      // manual canvas flow needs a separate ui/message delivery receipt.
      for(const id of ids){
        if(chat)await writeFile(path.join(api.directory(id),'submitted'),'',{mode:0o600,flag:'wx'});
        else need((await api.claimSend(id,thread)).structuredContent.send,'此单已提交，请查看修图记录。');
      }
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
    need(body.length&&width>0,'袋身轮廓不清晰，请重做该单。');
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
    JSON.stringify(plan.labels)===JSON.stringify(setPlan.labels) && plan.ids.length===plan.n+(plan.deferred?3:4),'请检查本套外贸商品的原单。');
  return {index,plan};
}
// Only lift the contiguous, nearly neutral studio background. Never whiten
// colour-bearing pixels or isolated highlights in the middle of the product.
async function cleanBackdrop(bytes){
  const {data,info}=await sharp(bytes).flatten({background:'white'}).toColourspace('srgb').removeAlpha().raw().toBuffer({resolveWithObject:true});
  const {width:w,height:h}=info;
  const visit=new Uint8Array(w*h),queue=new Uint32Array(w*h);
  let size=0;
  function pick(k){
    if(visit[k])return;
    visit[k]=1;
    const j=k*3;
    const lo=Math.min(data[j],data[j+1],data[j+2]);
    if(lo<248||Math.max(data[j],data[j+1],data[j+2])-lo>5)return;
    data[j]=data[j+1]=data[j+2]=255;
    queue[size++]=k;
  }
  for(let x=0;x<w;x++){pick(x);pick((h-1)*w+x)}
  for(let y=1;y<h-1;y++){pick(y*w);pick(y*w+w-1)}
  for(let i=0;i<size;i++){
    const k=queue[i];
    if(k%w)pick(k-1);
    if(k%w<w-1)pick(k+1);
    if(k>=w)pick(k-w);
    if(k<w*(h-1))pick(k+w);
  }
  return sharp(data,{raw:info}).png().toBuffer();
}
export async function normalizeWhite(data,{index,plan}){
  if(index>=plan.n)return data;
  data=await cleanBackdrop(data);
  if(!plan.flat||plan.dims.length<2)return data;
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
async function inkPrint(data,box,svg,ink,placement,plan){
  const angle=plan.angle||0;
  const method=plan.process||'单色丝印';
  if(!placement&&plan.position){
    const [cx,cy]=({'上部居中':[.5,.28],'下部居中':[.5,.73],'笔杆中部':[.5,.585],'左胸':[.68,.31],'右胸':[.32,.31]})[plan.position]||[.5,.5];
    const narrow=box.w/box.h<.19;
    const w=box.w*(narrow?.64:cx===.5?.43:.23),h=Math.min(box.h*.26,w*2.6);
    placement={x:(box.x+cx*box.w-w/2)/box.width,y:(box.y+cy*box.h-h/2)/box.height,w:w/box.width,h:h/box.height};
  }
  const {data:plane,info}=await sharp(data).ensureAlpha().raw().toBuffer({resolveWithObject:true});
  const mark=await sharp(Buffer.from(svg),{density:180}).trim({threshold:5}).png().toBuffer();
  // Fractions refer to the reviewed white photo, not to the original advertising image.
  const region=placement||{x:(box.x+box.w*.25)/info.width,y:(box.y+box.h*.235)/info.height,
    w:box.w*.50/info.width,h:box.h*.45/info.height};
  const {x,y,w,h}=region;
  need([x,y,w,h].every(Number.isFinite)&&x>=0&&y>=0&&w>=.015&&h>=.015&&x+w<=1&&y+h<=1&&
    x*info.width>=box.x-1&&y*info.height>=box.y-1&&(x+w)*info.width<=box.x+box.w+1&&(y+h)*info.height<=box.y+box.h+1,
    '请在已完成白底图的商品表面选定印区，避开提带、手柄和边缘。');
  const {data:stencil,info:s}=await sharp(await sharp(mark).rotate(angle,{background:'#00000000'}).png().toBuffer()).resize(Math.round(w*info.width),Math.round(h*info.height),{fit:'inside'}).ensureAlpha().raw().toBuffer({resolveWithObject:true});
  const left=Math.round((x+w/2)*info.width-s.width/2),top=Math.round((y+h/2)*info.height-s.height/2);
  const colour=Buffer.from(ink.slice(1),'hex');
  // Estimate the substrate underneath the ink. Dark fabric is not a cast shadow.
  const lightAt=i=>.299*plane[i]+.587*plane[i+1]+.114*plane[i+2];
  const mask=(x,y)=>stencil[(y*s.width+x)*4+3]/255;
  const pixel=(x,y)=>((top+y)*info.width+left+x)*4;
  let sum=0,area=0,spill=0;
  for(let y=0;y<s.height;y++)for(let x=0;x<s.width;x++){
    const a=mask(x,y);if(!a)continue;
    const light=lightAt(pixel(x,y));sum+=light*a;area+=a;
    if(light>253)spill+=a;
  }
  need(area>4,'请增加印区或更换清晰标志。');
  const mean=sum/area;
  if(placement&&!box.pale&&mean<230)need(spill/area<.035,'印花可能进入白底空隙，请缩小印区，避开把手和边线。');
  for(let y=0;y<s.height;y++)for(let x=0;x<s.width;x++){
    const i=pixel(x,y),a=(method==='激光雕刻'?.54:method==='热转印'?.93:.988)*mask(x,y);if(!a)continue;
    const light=Math.min(1.14,Math.max(.80,1+.58*(lightAt(i)-mean)/Math.max(75,mean)));
    const emboss=(y>0&&y<s.height-1)?mask(x,y+1)-mask(x,y-1):0;
    const texture=method==='UV 印刷'?16*emboss:method==='刺绣'?12*emboss+20*Math.sin((x+y)*1.7):method==='激光雕刻'?-24*emboss:0;
    for(let k=0;k<3;k++)plane[i+k]=Math.max(0,Math.min(255,Math.round(plane[i+k]*(1-a)+a*(colour[k]*light+texture))));
  }
  return sharp(plane,{raw:info}).png().toBuffer();
}
const inches=cm=>(cm/2.54).toFixed(2)+'"';
// Fixed vector strokes for dimension labels. Headless Windows and Mac can
// use different font fallbacks, including missing glyphs for the inch mark.
const dimensionGlyphs={
  L:[16,'M0 0V28H16'],N:[19,'M0 28V0L19 28V0'],
  W:[28,'M1 0L7 28 14 6 21 28 27 0'],I:[10,'M0 0H10M5 0V28M0 28H10'],
  D:[19,'M1 0V28H7Q19 28 19 14T7 0Z'],T:[19,'M0 0H19M9.5 0V28'],
  H:[18,'M0 0V28M0 14H18M18 0V28'],E:[16,'M16 0H0V28H16M0 13H14'],
  G:[20,'M19 5Q16 0 10 0C-3 0 -3 28 10 28Q16 28 19 25V15H11'],
  P:[17,'M0 28V0H9C20 0 20 16 9 16H0'],
  0:[17,'M8.5 0C-3 0 -3 28 8.5 28S20 0 8.5 0Z'],
  1:[14,'M1 6L9 0V28M2 28H15'],2:[17,'M0 7Q1 0 9 0C18 0 19 9 14 14L0 28H17'],
  3:[17,'M1 4C7 -4 21 0 15 10Q13 13 7 13C24 13 17 36 0 25'],
  4:[18,'M14 28V0L0 19H18'],5:[17,'M16 0H2L1 13C19 4 22 28 9 28Q3 28 0 24'],
  6:[17,'M15 3C5 -6 -2 8 1 22C3 32 17 30 17 20C17 9 4 9 1 17'],
  7:[17,'M0 0H17L5 28'],8:[17,'M8.5 13C-1 13 -1 0 8.5 0S18 13 8.5 13C-3 13 -3 28 8.5 28S20 13 8.5 13Z'],
  9:[17,'M2 25C12 34 19 20 16 6C14 -4 0 -2 0 8C0 19 13 19 16 11'],
  '.':[2,'M1 27v1'],'"':[8,'M0 0v7M8 0v7'],' ':[6,'']
};
function dimensionLabel(word,value,x,y,rotate=0){
  let width=0,paths='';
  for(const ch of word+' '+inches(value)){
    const [advance,d]=dimensionGlyphs[ch];
    if(d)paths+='<path transform="translate('+width+')" d="'+d+'"/>';
    width+=advance+7;
  }
  return '<g transform="translate('+x+' '+y+') rotate('+rotate+') translate('+((7-width)/2)+' -14)">'+paths+'</g>';
}
async function measurements(data,b,dims){
  const side=1440,scale=1100/Math.max(b.width,b.height),ox=120,oy=76;
  const x=Math.round(ox+scale*b.x),y=Math.round(oy+scale*b.y),r=Math.round(x+scale*b.w),t=Math.round(y+scale*b.h);
  const mid=(x+r)/2,cy=(y+t)/2;
  const vertical=Math.min(1260,Math.max(r+70,Math.round(ox+scale*b.width*.88))),txt=vertical+61;
  const svg=Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1440" height="1440">'+
    '<g stroke="#333f40" stroke-width="2.5" fill="none"><path d="'+(dims.length===1?'':'M'+x+' 1222v38m0-19H'+r+'m0-19v38')+'M'+(vertical-20)+' '+y+'h40m-20 0V'+t+'m-20 0h40"/></g>'+
    '<g stroke="#243536" stroke-width="3.25" stroke-linecap="round" stroke-linejoin="round" fill="none">'+
    (dims.length===1?dimensionLabel('LENGTH',dims[0],txt,cy,-90):dimensionLabel('WIDTH',dims[0],mid,1295)+dimensionLabel('HEIGHT',dims[1],txt,cy,-90))+
    (dims.length===3?dimensionLabel('DEPTH',dims[2],mid,1359):'')+'</g></svg>');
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
  const cols=Math.min(whites.length===5?5:4,whites.length),rows=Math.ceil(whites.length/cols),cw=444/cols,ch=391/rows;
  for(const [i,v] of whites.entries()){
    const keepCanvas=i===0?pale:(await foreground(v)).pale;
    await place(v,526+i%cols*cw,516+Math.floor(i/cols)*ch,Math.floor(cw-12),Math.floor(ch-10),!keepCanvas);
  }
  return sharp({create:{width:1000,height:1000,channels:3,background:'white'}}).composite(layers).png().toBuffer();
}
const readTrade=async job=>JSON.parse(await readFile(path.join(job.dir,'trade.json'),'utf8'));
export async function composeTrade(id,thread,api,placement,proof=false){
  need(thread,'请在本对话合成。');
  const root=await api.loadJob(id,thread);
  need(root.saved?.thread===thread&&root.annotations[0]?.setPlan?.trade&&root.annotations[0]?.batchIds?.[0]===id,'请使用本套外贸商品的第一条单号。');
  const t=await readTrade(root);
  need(t.thread===thread&&t.ids[0]===id,'请核实本套首单编号。');
  const members=await Promise.all(t.ids.map(x=>api.loadJob(x,thread)));
  need(members.every(j=>j.saved.thread===thread&&JSON.stringify(j.annotations[0].batchIds)===JSON.stringify(t.ids)&&JSON.stringify(j.annotations[0].setPlan)===JSON.stringify(root.annotations[0].setPlan)),'本套单据不完整。');
  need(members.slice(0,t.n+1).every(j=>j.result),'请先完成所有单品和场景图。');
  const files=members.map(j=>path.join(j.dir,api.outputName));
  if(members.every(j=>j.result))return {chat:t.chat,ids:t.ids,labels:t.labels,files,returnIndex:root.annotations[0].setPlan.returnIndex,inches:t.dims.map(inches)};
  const whites=await Promise.all(files.slice(0,t.n).map(f=>readFile(f)));
  const scene=await readFile(files[t.n]);
  const base=whites[0],box=await silhouette(base,t.flat);
  const printed=await inkPrint(base,box,t.svg,t.ink,placement,t);
  const results=[printed,...(t.deferred?[]:[await measurements(base,box,t.dims)]),await cover(whites,scene,members[t.n+1].result?await readFile(files[t.n+1]):printed,box.pale)];
  if(proof){
    const paths=[];
    for(const [i,result] of results.entries()){
      const file=path.join(root.dir,'proof-'+i+'.png');
      await writeFile(file,result,{mode:0o600});paths.push(file);
    }
    return {proof:true,files:paths,inches:t.dims.map(inches)};
  }
  for(const [i,result] of results.entries()){
    const j=members[t.n+i+1];
    if(j.result)continue;
    const temp=path.join(j.dir,randomUUID()+'.png');
    await writeFile(temp,result,{mode:0o600,flag:'wx'});
    try{await api.finish({id:j.id,candidatePath:temp,detailReview:['矢量印花效果 · '+(t.process||'单色丝印')+' · '+(t.position||'自定位置')+' · '+(t.angle||0)+'°',...(t.deferred?[]:['根据确认的厘米数换算英寸']),'取本套已完成的成品排版'][i]},thread,true)}
    finally{await rm(temp,{force:true})}
  }
  return {chat:t.chat,ids:t.ids,labels:t.labels,files,returnIndex:root.annotations[0].setPlan.returnIndex,inches:t.dims.map(inches)};
}
