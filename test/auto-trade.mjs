// Offline checks. The only images here are synthetic pixels made at run time.
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {crc32} from 'node:zlib';
import {prepareChat,deliverChat} from '../plugins/product-image-annotation/trade-chat.mjs';
import {normalizeWhite,tradeGroups} from '../plugins/product-image-annotation/trade.mjs';

const sharp=createRequire(new URL('../plugins/product-image-annotation/plugin.json',import.meta.url))('sharp');
const root=await mkdtemp(path.join(tmpdir(),'sets-'));
const id='123456789012',url='https://detail.1688.com/offer/'+id+'.html';
const row=(name,i)=>({name,imageUrl:'https://cbu01.alicdn.com/img/ibank/fixture-'+i+'.jpg'});
const rows=[row('有底有侧—宝蓝;有底有侧（竖版小号）25*35*10CM',1),
  row('有底有侧—玫瑰红;有底有侧（竖版小号）25*35*10CM',2),
  row('有底有侧—橘红;无底无侧（竖版小号）25*35*10CM',3)];
const page=(products=rows,more=[])=>JSON.stringify({offerId:id,offerTitle:'手提袋',skuProps:[{prop:'款式',value:products},...more]});
const plan=(args,thread='test-A')=>prepareChat({action:'plan',...args},thread,{root,prepare(){assert.fail('unexpected billable job')}});
try {
  await assert.rejects(plan({url,savedPage:page().replace(id,'987654321012')}),/编号/);
  await assert.rejects(plan({url:url+' '+url,savedPage:page()}),/一个/);
  await assert.rejects(plan({url,savedPage:page(),logoPath:'/any/path'}),/不支持/);
  const start=await plan({url,savedPage:page()});
  const {token}=start;
  assert.equal(start.status,'missing');
  assert.equal(start.conflictsExcluded,1);
  assert.deepEqual(start.groups[0].variants.map(v=>v.color),['宝蓝','玫瑰红']);
  assert.deepEqual(start.cm,[25,35,10]);
  assert.equal(start.outputs,6);
  assert.equal((await plan({url})).token,token);
  await assert.rejects(plan({token},'another-chat'),/对话/);
  await assert.rejects(plan({token,width:10}),/冲突/);
  await assert.rejects(plan({token,variants:[1,1]}),/重复/);
  await assert.rejects(plan({token,variants:[3]}),/款号/);
  await assert.rejects(plan({token,returnImage:7}),/回传/);
  await assert.rejects(plan({token,process:'未知工艺'}),/丝印/);
  const incomplete=await plan({token,variants:[1],position:'正面居中',angle:0,process:'单色丝印',ink:'#123456',action:'create'});
  assert.equal(incomplete.missing.length,1);assert.match(incomplete.missing[0],/LOGO/);
  assert(!incomplete.modelJobs);
  const logo=await sharp({create:{width:40,height:40,channels:4,background:'#0000'}})
    .composite([{input:Buffer.from('<svg width="40" height="40"><rect x="8" y="8" width="24" height="24" fill="black"/></svg>')}]).png().toBuffer();
  await writeFile(start.logoSlot.png,logo);
  const ready=await plan({token,returnImage:2,common:'甲'.repeat(1000)});
  assert.equal(ready.status,'ready');assert.equal(ready.generations,2);assert.equal(ready.outputs,5);
  await assert.rejects(plan({token,common:'甲'.repeat(1001)}),/1000/);
  const sizes=await plan({url,savedPage:page([row('藏青色',4)],[{prop:'尺码',value:[{name:'L 建议110斤'},{name:'XL'}]}]),newSet:true});
  assert(sizes.missing.includes('尺码'));assert(sizes.missing.some(v=>v.includes('厘米')));
  assert((await plan({token:sizes.token,options:[1]})).missing.some(v=>v.includes('厘米')));
  for(const name of ['红色 25×35','红色 25mm×35cm','红色 25×35英寸','红色 25×35cm']){
    const g=tradeGroups({title:'布袋',props:[{value:[row(name,1)]}]},id);
    assert(!g.groups[0].confirmed,name);
  }
  const options=names=>tradeGroups({title:'收纳包',props:[{prop:'规格',value:names.map((n,i)=>row(n,i+1))}]},id).groups;
  const colors=['黑色','灰色','桔色','黑迷彩','绿迷彩'];
  assert.deepEqual(options(colors).map(g=>g.items.map(v=>v.name)),[colors]);
  assert.equal(options(['大号黑迷彩','小号绿迷彩','大号桔色']).length,2);
  assert.equal(options(['黑迷彩金属拉链','黑迷彩','绿迷彩']).length,2);
  const pixels=Buffer.alloc(25*3,250);
  for(const k of [6,7,8,11,13,16,17,18])pixels.fill(65,k*3,k*3+3);
  const src=await sharp(pixels,{raw:{width:5,height:5,channels:3}}).png().toBuffer();
  const clean=await normalizeWhite(src,{index:0,plan:{chat:true,n:1,flat:false}});
  const data=await sharp(clean).raw().toBuffer();
  assert.equal(data[0],255);assert.equal(data[12*3],250);assert.equal(data[6*3],65);
  assert.equal(await normalizeWhite(src,{index:1,plan:{chat:true,n:1}}),src);
  const input=path.join(root,'input.png');await writeFile(input,src);
  const pack={files:[input,input],labels:['蓝色单品','展示首图']};
  const [a,b]=await Promise.all([deliverChat(pack,root),deliverChat(pack,root)]);
  assert.deepEqual(a,b);
  const zip=await readFile(a.archive);
  assert.equal(zip.readUInt32LE(0),0x04034b50);assert.equal(zip.readUInt32LE(14),crc32(src));
  assert.equal(zip.readUInt16LE(zip.length-12),2);assert.equal(zip.readUInt32LE(zip.length-22),0x06054b50);
  assert.deepEqual(await readFile(a.files[0]),src);
  console.log('PASS offer identity, thread isolation, SKU axes, units, missing logo, prompt limits, neutral background, independent ZIP files');
}finally{await rm(root,{recursive:true,force:true})}
