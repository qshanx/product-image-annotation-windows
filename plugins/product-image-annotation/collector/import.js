// Only runs after a user opens this action. No network calls or page code execution.
function collect() {
  const id=location.href.match(/^https:\/\/detail\.1688\.com\/offer\/(\d{6,18})\.html(?:[?#]|$)/)?.[1];
  if(!id)return {error:'请打开 1688 商品详情页再点击。'};
  if(/滑动验证|安全验证|访问验证|人机验证|请完成验证/.test(document.body.innerText.slice(0,30000)))return {error:'请先在原站完成验证，再重新点击。'};
function imageLink(value){
  if(typeof value!=='string'||value.length>4096)return;
  const url=value.trim().replace(/^\/\//,'https://').split(/[?#]/)[0];
  return url.length<=1500&&!url.includes('/../')&&/^https:\/\/[a-z0-9-]+\.alicdn\.com\/img\/[\w./@%+!-]+\.(?:jpe?g|png|webp)$/i.test(url)?url:undefined;
}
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
  for(const script of document.scripts){
    const doc=script.textContent;
    if(!doc.includes('"skuProps"')||doc.length>12000000||field(doc,'offerId')!==id)continue;
    const props=field(doc,'skuProps');
    if(!Array.isArray(props)||props.length>20)continue;
    const skuProps=props.filter(p=>Array.isArray(p?.value)).map(p=>({
      prop:String(p.prop||p.name||'规格').slice(0,60),
      value:p.value.map(v=>({name:String(v?.name||v?.value||'').trim().slice(0,110),imageUrl:imageLink(v?.imageUrl)})).filter(v=>v.name)
    })).filter(p=>p.value.length);
    if(!skuProps.length||skuProps.some(p=>p.value.length>350))continue;
    return {format:'offer-v1',offerId:id,offerTitle:String(field(doc,'offerTitle')||document.title).slice(0,120),skuProps};
  }
  return {error:'未找到同号商品的完整公开规格。请确认页面已加载，或从插件选择已保存的详情页。'};
}
const statusText=document.querySelector('p'),again=document.querySelector('button');
async function start(){
 const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
 if(!/^https:\/\/detail\.1688\.com\/offer\/\d+\.html(?:[?#]|$)/.test(tab?.url||''))throw Error('请在 1688 商品详情页点击助手。');
 const [{result:r}]=await chrome.scripting.executeScript({target:{tabId:tab.id},func:collect});
 if(!r||r.error)throw Error(r?.error||'请重新确认商品页面。');
 const save=async()=>{
  again.hidden=true;
  statusText.textContent='正在保存 '+r.offerId+'…';
  const link=URL.createObjectURL(new Blob([JSON.stringify(r)],{type:'application/json'}));
  let filename='codex-1688-'+r.offerId+'-'+Date.now()+'.json';
  try{
   const id=await chrome.downloads.download({url:link,filename,conflictAction:'uniquify',saveAs:false});
   for(let i=0;i<120;i++){
    const [item]=await chrome.downloads.search({id});
    if(!item||item.state==='interrupted')throw Error('下载中断，请重新保存。');
    if(item.state==='complete'&&item.exists){
     filename=item.filename.split(/[\\/]/).pop();
     statusText.textContent='已保存 '+filename+'。请回到原聊天。若等待结束，请说「继续导入」。自定义下载目录可手动选择此文件。';
     return;
    }
    await new Promise(resolve=>setTimeout(resolve,250));
   }
   statusText.textContent='暂未确认保存，请查看下载记录。';
  }catch(e){statusText.textContent='未能确认下载。'+e.message}
  finally{URL.revokeObjectURL(link);again.hidden=false}
 };
 again.onclick=save;await save();
}
start().catch(e=>{statusText.textContent=e.message});
