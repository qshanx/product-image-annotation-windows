import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {readFile,stat} from 'node:fs/promises';

const run=promisify(execFile);
const curl=process.platform==='win32'?path.join(process.env.SystemRoot||'C:\\Windows','System32','curl.exe'):'/usr/bin/curl';
const need=(ok,message)=>{if(!ok)throw Error(message)};
const clean=(s,n)=>typeof s==='string'?s.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,' ').trim().slice(0,n):'';
const offerUrl=id=>'https://detail.1688.com/offer/'+id+'.html';

export function offerNumber(input){
  need(typeof input==='string'&&input.length<=4096,'请提供一个 1688 商品详情链接。');
  const text=input.trim();
  if(/^\d{6,18}$/.test(text))return text;
  const matches=[...text.matchAll(/(?:^|[\s(（【「《，,：:])https?:\/\/(?:detail\.|detail\.m\.|m\.)1688\.com\/offer\/(\d{6,18})\.html(?=$|[?#\s)）】」》，,。])/gi)];
  need(matches.length===1,'请每次传入一个 1688 商品详情链接或商品编号。短链接请先在浏览器确认最终商品页。');
  return matches[0][1];
}

export function imageLink(value){
  if(typeof value!=='string'||value.length>4096)return;
  const url=value.trim().replace(/^\/\//,'https://').split(/[?#]/)[0];
  return url.length<=1500&&!url.includes('/../')&&/^https:\/\/[a-z0-9-]+\.alicdn\.com\/img\/[\w./@%+!-]+\.(?:jpe?g|png|webp)$/i.test(url)?url:undefined;
}

export async function fetchPublic(url,n){
  need(/^https:\/\/detail\.1688\.com\/offer\/\d{6,18}\.html$/.test(url)||(!!url&&imageLink(url)===url),'商品地址无效。');
  try{
    // No redirects, curlrc, cookies or shell interpolation.
    const {stdout}=await run(curl,['-q','-fsS','--proto','=https','--retry','2','--retry-delay','1','--retry-max-time','20','--connect-timeout','7','--max-time','14','--max-filesize',String(n),'--compressed',url],
      {encoding:'buffer',windowsHide:true,timeout:36500,maxBuffer:n});
    return stdout;
  }catch(e){
    const label=url.includes('alicdn.com/')?'款式图片':'商品页';
    const reason=e.killed||e.code===28?'连接超时':e.code===22?'服务器拒绝访问':e.code==='ENOENT'?'未找到系统 curl':'网络连接失败';
    throw Error(label+reason+'。请重新读取或重选该款，尚未提交生图。');
  }
}

function decode(bytes){
  const gb=/<meta[^>]*charset=["' ]*gb(2312|k|18030)/i.test(bytes.subarray(0,4096).toString());
  return new TextDecoder(gb?'gb18030':'utf8').decode(bytes);
}
export async function publicPage(offer){
  return decode(await fetchPublic(offerUrl(offer),5*1024*1024));
}

// Parse only literal JSON values. A saved page is data, never executable code.
function field(doc,key){
  const marker=new RegExp('"'+key+'"\\s*:\\s*').exec(doc);
  if(!marker)return;
  const start=marker.index+marker[0].length;
  const scalar=doc.slice(start,start+40).match(/^(\d+)(?=\s*[,}])/);
  if(scalar)return scalar[1];
  if(!['[','{','"'].includes(doc[start]))return;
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

export function offerFields(doc,offer){
  const id=field(doc,'offerId');
  if(!id&&/_____tmd_____|punish\/|captcha|滑动验证|访问验证|安全验证|人机验证/i.test(doc.slice(0,30000)))
    throw Error('1688 返回验证页。请在浏览器正常验证后查看同一商品，或选择已保存的商品页。');
  need(typeof id==='string'&&/^\d{6,18}$/.test(id),'1688 未返回可核对编号的商品详情，请在浏览器确认商品页。');
  need(id===offer,'商品编号与链接不一致，请选择同一商品的详情页。');
  const props=field(doc,'skuProps');
  const images=field(doc,'mainImage');
  return {
    title:clean(field(doc,'offerTitle'),120),
    props:Array.isArray(props)?props.filter(p=>Array.isArray(p?.value)):[],
    mainImages:Array.isArray(images)?[...new Set(images.map(imageLink).filter(Boolean))].slice(0,12):[]
  };
}

function catalog(fields,offer){
  const {title,props,mainImages}=fields;
  const axes=[],items=[];
  need(props.length<=20,'商品属性分组过多，请在浏览器分组查看。');
  for(const p of props){
    const axis=clean(p.prop||p.name,60)||'选项 '+(axes.length+1);
    const seen=new Set();
    for(const v of p.value){
      const value=clean(v?.name,200)||clean(v?.value,200);
      const image=imageLink(v?.imageUrl);
      const key=JSON.stringify([value,image]);
      if(!value||seen.has(key))continue;
      seen.add(key);
      items.push({axis,value,image});
      need(items.length<=5000,'商品选项过多，请在浏览器分规格查看。');
    }
    if(seen.size)axes.push({axis,count:seen.size});
  }
  need(title||items.length||mainImages.length,'该页没有可用商品资料，请在浏览器确认。');
  return {offer,url:offerUrl(offer),title,mainImages,axes,items};
}

const normalized=s=>s.normalize('NFKC').toLowerCase().replace(/(\d)\s*[*×x]\s*(?=\d)/g,'$1×');
function pageOf(c,{filter='',offset=0,limit=24},source){
  const terms=normalized(filter).split(/\s+/).filter(Boolean).map(t=>{
    if(/^\d+(?:\.\d+)?(?:×\d+(?:\.\d+)?){1,2}$/.test(t)){
      const size=new RegExp('(?:^|[^0-9.×])'+t.replaceAll('.','\\.')+'(?![0-9.×])');
      return text=>size.test(text);
    }
    if(/^(?:\d{1,2}|x{0,4})[sml]$/.test(t)){
      const size=new RegExp('(?:^|[^a-z0-9])'+t+'(?![a-z0-9])');
      return text=>size.test(text);
    }
    return text=>text.includes(t);
  });
  const matching=c.items.filter(item=>{
    const text=normalized(item.axis+' '+item.value);
    return terms.every(match=>match(text));
  });
  const rows=matching.slice(offset,offset+limit);
  const next=offset+rows.length;
  return {...c,status:c.items.length?'ok':'partial',source,
    total:c.items.length,matched:matching.length,offset,items:rows,
    ...(next<matching.length&&{nextOffset:next}),
    note:'各选项组独立列出，不代表所有组合都有货。未标单位的尺寸请核实。'+
      (!c.items.length?'未读取到款式，请在浏览器核对。':!matching.length?'没有匹配的单个选项，请拆开不同规格筛选。':'')};
}

// Follow-up questions on one product reuse its public fields, never a canvas token or a saved page.
const recent=new Map();
// A plan may reuse only a recently verified page from the very same chat.
export function recentOffer(thread,offer){
  const entry=thread&&recent.get(thread+':'+offer);
  if(entry&&Date.now()-entry.time<300000)return entry.fields;
}
export async function readProduct(args,thread,savedPage){
  need(args&&Object.keys(args).every(k=>['url','filter','limit','offset','refresh'].includes(k)),'只支持查询商品资料。');
  const {url,filter='',offset=0,limit=24,refresh=false}=args;
  need(typeof filter==='string'&&filter.length<=100&&Number.isInteger(offset)&&offset>=0&&offset<=5000&&
    Number.isInteger(limit)&&limit>=1&&limit<=50&&typeof refresh==='boolean','筛选、页数或刷新参数无效。');
  const offer=offerNumber(url);
  if(savedPage!==undefined)return pageOf(catalog(offerFields(savedPage,offer),offer),args,'saved');
  const key=thread+':'+offer;
  const now=Date.now();
  for(const [id,row] of recent)if(now-row.time>=300000)recent.delete(id);
  if(!refresh&&thread&&recent.has(key))return pageOf(recent.get(key).info,args,'recent');
  recent.delete(key);
  try{
    const fields=offerFields(await publicPage(offer),offer);
    const info=catalog(fields,offer);
    if(thread&&info.items.length){
      if(recent.size>=16)recent.delete(recent.keys().next().value);
      recent.set(key,{time:now,info,fields});
    }
    return pageOf(info,args,'public');
  }catch(e){
    return {status:'needs_browser',offer,url:offerUrl(offer),reason:e.message,
      note:'仅核对该商品的可见详情。若页面跳转到其他商品、首页或仍需验证，请停止并说明情况。'};
  }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const [url,...options]=process.argv.slice(2);
    let savedPage;
    const query={url};
    for(let i=0;i<options.length;i+=2){
      const flag=options[i],value=options[i+1];
      need(value,'缺少参数值。');
      if(flag==='--saved'){
        const f=await stat(value);
        need(/\.html?$/i.test(value)&&f.isFile()&&f.size<=12*1024*1024,'请指定 12 MB 以内已保存的商品页 HTML。');
        savedPage=decode(await readFile(value));
      }else if(flag==='--filter')query.filter=value;
      else if(flag==='--limit'||flag==='--offset')query[flag.slice(2)]=Number(value);
      else throw Error('支持 --saved、--filter、--offset、--limit。');
    }
    console.log(JSON.stringify(await readProduct(query,undefined,savedPage)));
  }catch(e){
    console.error(e.code?'无法打开已保存的商品页。':e.message);
    process.exitCode=1;
  }
}
