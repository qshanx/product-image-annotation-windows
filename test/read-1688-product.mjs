import assert from 'node:assert/strict';
import {offerNumber, imageLink, readProduct} from '../plugins/product-image-annotation/skills/read-1688-product/scripts/offer.mjs';

const id='123456789012';
const url='https://detail.1688.com/offer/'+id+'.html';
const img='https://cbu01.alicdn.com/img/ibank/example.jpg';
const data={offerId:id,offerTitle:'手提袋 "A"',mainImage:[img,img],skuProps:[
  {prop:'颜色',value:[{name:'米色',imageUrl:img+'?tracking=1'},{name:'蓝色',imageUrl:'https://example.invalid/img/example.jpg'}]},
  {prop:'规格',value:[{name:'30*35 cm'},{name:'40 × 50 mm'}]}
]};
const saved='<script>throw Error("never execute")</script>'+JSON.stringify(data,null,2);
const read=(args={},doc=saved)=>readProduct({url,...args},undefined,doc);
assert.equal(offerNumber('分享链接：'+url+'?spm=xyz'),id);
assert.equal(offerNumber(url.replace('detail.','detail.m.')),id);
for(const value of [url+' '+url,url.replace('.com/','.com.other/'),url.replace('.com/','.com@localhost/'),'file:///page.html']){
  assert.throws(()=>offerNumber(value));
}
for(const value of ['file:///image.jpg',img.replace('/img/','/img/../'),img.replace('.com/','.com.other/'),img.replace('.com/','.com@localhost/')]){
  assert.equal(imageLink(value),undefined);
}
const all=await read();
assert.equal(all.status,'ok');
assert.deepEqual(all.mainImages,[img]);
assert.deepEqual(all.axes,[{axis:'颜色',count:2},{axis:'规格',count:2}]);
assert.equal(all.items[0].image,img);
assert.equal(all.items[1].image,undefined);
assert.deepEqual((await read({filter:'30 x 35'})).items.map(x=>x.value),['30*35 cm']);
assert.equal((await read({filter:'蓝色 30*35'})).matched,0);
const similar=JSON.stringify({offerId:id,skuProps:[{prop:'尺码',value:[
  {name:'130×350'},{name:'30×35.5'},{name:'30×35cm'},{name:'XL'},{name:'L建议'}
]}]});
assert.deepEqual((await read({filter:'30×35'},similar)).items.map(x=>x.value),['30×35cm']);
assert.equal((await read({filter:'L'},similar)).matched,1);
const first=await read({limit:2});
assert.deepEqual([...first.items,...(await read({offset:first.nextOffset})).items],all.items);
assert.equal((await read({},JSON.stringify({offerId:id,mainImage:[img]}))).status,'partial');
await assert.rejects(read({url:'123456789013'}),/不一致/);
await assert.rejects(read({},'<html>滑动验证</html>'),/验证页/);
await assert.rejects(read({},'<html>1688 首页</html>'),/编号/);
for(const bad of [{action:'make'},{page:saved},{limit:0},{offset:-2},{file:'/etc/hosts'}])await assert.rejects(read(bad));
console.log('PASS product identity, independent axes, filters, pagination, partial pages, image links and read-only parameters');
