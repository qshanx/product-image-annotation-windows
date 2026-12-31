'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { setTimeout: sleep } = require('node:timers/promises');
const { migrate } = require('../install/migrate.cjs');

const catalog = 'product-image-preview';
const plugin = 'product-image-annotation';
const pluginId = plugin + '@' + catalog;
const server = 'product_image_annotation';
const remote = 'https://github.com/qshanx/product-image-annotation-windows.git';
const project = path.resolve(__dirname, '..');
const currentVersion = require('../plugins/product-image-annotation/plugin.json').version;
const expected = process.env.EXPECTED_VERSION;
const sharp = require('../plugins/product-image-annotation/node_modules/sharp');

function exec(command, args, opts = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 120000, ...opts });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
}
const codex = (...args) => exec('codex.exe', args);
const revision = () => exec('git', ['ls-remote', '--exit-code', remote, 'refs/heads/main']).split(/\s/)[0];
const getSha = bytes => createHash('sha256').update(bytes).digest('hex');

async function startAppServer(cwd) {
  const child = spawn('codex.exe', ['app-server'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  const diagnostics = [];
  const pending = new Map();
  const closed = new Promise(resolve => child.once('close', resolve));
  let id = 0;
  child.stderr.on('data', chunk => diagnostics.push(chunk.toString()));
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    const event = JSON.parse(line);
    const entry = pending.get(event.id);
    if (!entry) return;
    pending.delete(event.id);
    clearTimeout(entry.timer);
    if (event.error) entry.reject(new Error(event.error.message));
    else entry.resolve(event.result);
  });
  function rpc(method, params = {}) {
    return new Promise((resolve, reject) => {
      const nextId = ++id;
      const timer = setTimeout(() => {
        pending.delete(nextId);
        reject(new Error(method + ' timed out. ' + diagnostics.slice(-2).join('')));
      }, 185000);
      pending.set(nextId, { timer, resolve, reject });
      child.stdin.write(JSON.stringify({ id: nextId, method, params }) + '\n');
    });
  }
  async function close() {
    child.stdin.end();
    await Promise.race([closed, sleep(3500)]);
    if (child.exitCode === null) child.kill();
    await closed;
    lines.close();
  }
  try {
    await rpc('initialize', { clientInfo: { name: 'windows-plugin-upgrade-test', version: '1' }, capabilities: { experimentalApi: true } });
    child.stdin.write('{"method":"initialized"}\n');
    return { rpc, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function tool(host, threadId, name, args = {}) {
  const result = await host.rpc('mcpServer/tool/call', { threadId, server, tool: name, arguments: args });
  assert.ok(!result.isError, result.content[0]?.text);
  return result;
}

async function checkVersion(host, threadId, version) {
  const status = (await host.rpc('mcpServerStatus/list', { threadId, serverName: server, detail: 'toolsAndAuthOnly' })).data;
  assert.equal(status.find(entry => entry.name === server)?.serverInfo?.version, version);
}

const { chromium } = require('playwright-core');
async function verify() {
  assert.equal(process.platform, 'win32');
  const fixture = await fs.mkdtemp(path.join(tmpdir(), 'win-canvas-'));
  process.env.CODEX_HOME = path.join(fixture, 'profile');
  await fs.mkdir(process.env.CODEX_HOME);
  if (process.env.RELEASE_PATH) {
    const root=process.env.RELEASE_PATH;
    const install=exec(process.env.ComSpec, ['/d','/c','Connect-Codex-GitHub-Updates.cmd'],{cwd:root,timeout:480000});
    assert(install.includes('GitHub update source connected') && install.includes('v0.4.49 (git), enabled'),install);
    assert(install.includes('MinGit ready'),install);
    process.env.PATH += ';'+path.join(process.env.LOCALAPPDATA,'ProductImageAnnotation','tools','MinGit-2.56.1.2','cmd');
    console.log('Public ZIP verified, .cmd installed without Git,',exec('git.exe',['--version']));
    const again=exec(process.execPath, [path.join(root,'install','migrate.cjs')]);
    assert(again.includes('v0.4.49 (git), enabled'),again);
    console.log('Repeat installer passed');
    if(process.env.CHECK_PATH === 'normal') {
      process.env.PATH += ';' + process.env.ORIGINAL_PATH;
    }
    delete process.env.ORIGINAL_PATH;
    const minGit=exec('where.exe',['git.exe']).split(/\r?\n/)[0];
    assert(minGit.includes('ProductImageAnnotation'));
    console.log('Check mode',process.env.CHECK_PATH, 'user MinGit first');
  } else {
    codex('plugin','marketplace','add',project);
    codex('plugin','add',pluginId);
  }
  const host = await startAppServer(fixture);
  let browser;
  try {
    const threadId = (await host.rpc('thread/start',{cwd:fixture,ephemeral:true})).thread.id;
    await checkVersion(host,threadId,'0.4.49');
    const skills = (await host.rpc('skills/list',{cwds:[fixture],forceReload:true})).data[0].skills;
    assert(skills.some(x=>x.enabled&&x.name.endsWith('read-1688-product')), 'plugin skill missing');
    const read = await tool(host,threadId,'read_1688_product',{url:'https://detail.1688.com/offer/907925810012.html',filter:'30×35'});
    const listing1688=JSON.parse(read.content[0].text);
    assert.equal(listing1688.offer,'907925810012');
    assert(['ok','needs_browser','partial'].includes(listing1688.status));
    if(listing1688.status==='ok'){
      assert(listing1688.matched>0);assert(listing1688.items.some(x=>x.image?.startsWith('https://')));
      const follow=await tool(host,threadId,'read_1688_product',{url:listing1688.offer,filter:'黑色 30x35'});
      const row=JSON.parse(follow.content[0].text);
      assert.equal(row.source,'recent');assert(row.matched>=1);
    }
    const probe=path.join(fixture,'test-page.html');
    await fs.writeFile(probe,JSON.stringify({offerId:'123456789012',skuProps:[{prop:'尺码',value:[{name:'L'},{name:'XL'}]}]}));
    const file=path.join(process.env.CODEX_HOME,'plugins','cache',catalog,plugin,'0.4.49','skills','read-1688-product','scripts','offer.mjs');
    const saved=JSON.parse(exec(process.execPath,[file,'123456789012','--saved',probe,'--filter','L']));
    assert.equal(saved.matched,1);assert.equal(saved.items[0].value,'L');
    const wrongId=spawnSync(process.execPath,[file,'123456789013','--saved',probe],{encoding:'utf8',timeout:15000});
    assert.equal(wrongId.status,1);assert(wrongId.stderr.includes('商品编号与链接不一致'));
    console.log('PASS 1688 skill, saved sizes, mismatched ID refused, read-only tool',listing1688.status,listing1688.matched);
    {
      const url='https://detail.1688.com/offer/987654321012.html';
      const savedPage=JSON.stringify({offerId:'987654321012',offerTitle:'Fixture',skuProps:[
        {prop:'颜色',value:[{name:'蓝色',imageUrl:'https://cbu01.alicdn.com/img/ibank/fixture-1.jpg'}]},
        {prop:'尺码',value:[{name:'L'},{name:'XL'}]}]});
      const prep=async args=>(await tool(host,threadId,'prepare_1688_trade_set',args)).structuredContent;
      const sample='887766554433';
      const collectPlan=await prep({action:'plan',url:sample,browserFirst:true,process:'单色丝印',ink:'#FFFFFF'});
      assert.equal(collectPlan.status,'needs_browser');
      const colors=['黑色','灰色','桔色','黑迷彩','绿迷彩'];
      const data={format:'offer-v1',offerId:sample,offerTitle:'test',skuProps:[{prop:'规格',value:colors.map((name,i)=>({name,imageUrl:'https://cbu01.alicdn.com/img/ibank/fixture-'+i+'.jpg'}))}]};
      const dir=path.join(require('node:os').homedir(),'Downloads');
      await fs.mkdir(dir,{recursive:true});
      const slot=path.join(dir,'codex-1688-'+sample+'-'+Date.now()+'.json');
      await fs.writeFile(slot,JSON.stringify(data),{flag:'wx'});
      const imported=await prep({action:'wait',token:collectPlan.token,collector:true,seconds:2});
      assert.equal(imported.source,'collector');assert.equal(imported.token,collectPlan.token);
      assert.deepEqual(imported.selected,colors);assert.equal(imported.outputs,9);
      assert.equal(imported.process,'单色丝印');assert.equal(imported.ink,'#FFFFFF');
      console.log('PASS x64 same plan, 5 variants, 9 outputs, retained ink and process');
      const plan=await prep({action:'plan',url,savedPage});
      assert.equal(plan.status,'missing'); assert(plan.token);assert(plan.missing.includes('尺码'));assert(plan.missing.includes('印刷方向')&&plan.missing.includes('印刷位置'));
      const again=await prep({action:'create',token:plan.token,options:[1],process:'单色丝印',ink:'#005544'});
      assert.equal(again.status,'missing');assert(!again.modelJobs);
      assert(again.missing.some(x=>x.includes('厘米'))&&again.missing.some(x=>x.includes('LOGO')));
      console.log('PASS installed 1688 chat plan, selected size and incomplete create withheld');
    }
    const listing=JSON.parse(codex('plugin','list','--marketplace',catalog,'--json')).installed.find(x=>x.pluginId===pluginId);
    assert(listing.installed && listing.enabled);
    const official=!!process.env.RELEASE_PATH;
    assert.equal(listing.marketplaceSource.sourceType,official?'git':'local');
    console.log('Installed source:',listing.marketplaceSource.sourceType);
    if(official)assert.equal(listing.marketplaceSource.source,remote);
    const before=(await tool(host,threadId,'product_image_local_versions')).structuredContent;
    console.log('Before direct restore',before);
    assert.notEqual(before.update,'local');

    const html = (await host.rpc('mcpServer/resource/read',{threadId,server,uri:'ui://product-image-annotation/canvas.html'})).contents[0].text;
    assert(html.includes('Ctrl + Enter') && html.includes('data-tool="protect"'));
    assert.ok(['a8cc98e84c9cb1b9b1a3f9adef0e777c081b29eed555935c985b73433cad24fc', 'f616d677a30e42acba1ab3cf42d788f3f62f310646c5b3bd45627f5f9ed03097'].includes(getSha(html)),getSha(html));console.log('MCP and Windows canvas',getSha(html));
    browser = await chromium.launch({channel:'msedge',headless:true});
    const page=await browser.newPage({viewport:{width:390,height:780}});
    page.setDefaultTimeout(65000);
    let savedSuite; const messages=[],downloads=[];
    await page.exposeFunction('bridge',async ({method,params})=>{
      if(method==='ui/initialize')return {hostCapabilities:{downloadFile:{}},hostContext:{theme:'light'}};
      if(method==='tools/call'){
        const stamp=Date.now();
        if(params.name==='export_product_image_final')console.log('Export request from panel', params.arguments.action);
        try{
          const out=await tool(host,threadId,params.name,params.arguments);if(!official && params.name==='export_product_image_final' && params.arguments.action==='save'){await sleep(Math.max(0,31200-(Date.now()-stamp)));console.log('Test delayed actual receipt past 31 seconds');}
          if(params.name==='export_product_image_final'|| Date.now()-stamp>1500)console.log('MCP reply',params.name,Date.now()-stamp,out.structuredContent?.status||'ok');
          if(params.name==='export_product_image_final'&&params.arguments.action==='saveSet')savedSuite=out.structuredContent;
          return out;
        }catch(e){console.log('MCP failed',params.name,Date.now()-stamp,e.message.slice(0,150));throw e}
      }
      if(method==='ui/message')messages.push(params);
      if(method==='ui/download-file')downloads.push(Buffer.from(params.contents[0].resource.blob,'base64'));
      return {};
    });
    await page.context().grantPermissions(['clipboard-read','clipboard-write']);
    await page.route('http://localhost:47855/',route=>route.fulfill({contentType:'text/html',body:`<style>body{margin:0}iframe{width:100vw;height:100vh;border:0}</style><script>window.onmessage=async e=>{let d=e.data;if(!d.id)return;try{const result=await bridge(d);e.source.postMessage({jsonrpc:"2.0",id:d.id,result},"*")}catch(err){e.source.postMessage({jsonrpc:"2.0",id:d.id,error:{message:err.message}},"*")}}</script><main></main>`}));
    await page.goto('http://localhost:47855/');
    const show=async()=>page.evaluate(h=>{const f=document.createElement('iframe');f.srcdoc=h;document.querySelector('main').replaceChildren(f)},html);
    const el=id=>page.frameLocator('iframe').locator('#'+id);
    await show();await el('historyButton:enabled').waitFor();
    {
      await el('trURL').waitFor({state:'visible',timeout:15000});
      assert.equal(await el('trFind').innerText(),'五项设置');
      assert.equal(await el('trAuto').innerText(),'自动套图');
      await el('trURL').fill('https://detail.1688.com/offer/907925810012.html?utm_source=test');
      await el('trAuto').click();
      for(let i=0;i<60 && !messages.length;i++)await sleep(100);
      assert.equal(messages.length,1);
      const req=messages.shift();
      assert.equal(req._meta['openai/message'].target,'active');
      assert(req.content[0].text.includes('prepare_1688_trade_set'));
      assert(req.content[0].text.includes('907925810012.html'));
      assert(!req.content[0].text.includes('utm_source'));
      await el('trAuto:enabled').waitFor();
      await show(); await el('trURL').waitFor();
      console.log('PASS Edge auto-trade submitted one sanitized link to test host');
      const id='984437166443';
      const parsed=async names=>{
        const page=JSON.stringify({offerId:id,offerTitle:'Fixture',skuProps:[{value:names.map((name,i)=>({name,imageUrl:'https://cbu01.alicdn.com/img/ibank/mock'+i+'.jpg'}))}]});
        const result=await tool(host,threadId,'trade_product_set',{action:'saved',url:'https://detail.1688.com/offer/'+id+'.html',page});
        const groups=result.structuredContent.groups;
        assert.deepEqual(groups.map(g=>g.items.length),[2,1]);
        return groups;
      };
      assert.deepEqual((await parsed(['白色30×35cm 厚5cm','蓝色30×35cm 厚8cm','黑色30x35cm 厚5cm'])).map(g=>g.dims),[[30,35,5],[30,35,8]]);
      assert.deepEqual((await parsed(['白色30cm×35cm','蓝色30mm×35mm','黑色30cm×35cm'])).map(g=>g.dims),[[30,35,null],[]]);
      await parsed(['白色宽30高35cm','蓝色宽40高50cm','绿色宽30高35cm']);
      await parsed(['大号红色','小号白色','大号黑色']);
      assert.deepEqual((await parsed(['带茶隔白色','不带茶隔白色','带茶隔黑色']))[0].items.map(x=>x.color),['白色','黑色']);
      assert.deepEqual((await parsed(['金属拉链红色','塑料拉链白色','金属拉链黑色']))[0].items.map(x=>x.color),['红色','黑色']);
      await parsed(['提手款奶茶杏','把手款樱花粉','提手款月光银']);
      console.log('PASS installed 1688 entry and saved-page fixtures: depth, units, width/height, style and colours. These saved-page fixtures were checked offline.');
    }

    await el('canvasVersion').click();
    const info=el('versionInfo');
    const checkInfo=async()=>{
      await sleep(3500);console.log('Update state',await info.textContent());await info.filter({hasText:official?'当前已是最新版':'本地安装尚未开启'}).waitFor({timeout:120000});
      const state=(await tool(host,threadId,'product_image_local_versions')).structuredContent;
      console.log('Recovered canvas',state,await info.textContent());
      assert.equal(state.update,official?'current':'local');
      assert.equal(await el('setupUpdate').isVisible(),!official);
    };
    await checkInfo();await el('retryUpdate').click();await sleep(450);await checkInfo();
    assert.equal(messages.length,0);
    if(!official){
      await el('setupUpdate').click();await el('setupResult').filter({hasText:'已请求'}).waitFor();
      assert.equal(messages.length,1);assert(messages[0].content[0].text.includes(remote.slice(0,-4)));assert(await el('setupUpdate').isDisabled());messages.length=0;
    }
    await el('canvasVersion').click();
    console.log('PASS restore without open tool, retry and conditional setup action');
    await tool(host,threadId,'open_product_image_annotation');
    let png=await sharp({create:{width:512,height:512,channels:3,background:'#1544bf'}}).png().toBuffer();
    const chooser=page.waitForEvent('filechooser');await el('drop').click();await (await chooser).setFiles({name:'blue.png',mimeType:'image/png',buffer:png});
    await el('canvas').waitFor();await el('saveStatus').filter({hasText:'已存草稿'}).waitFor();
    await el('sceneStart').click();assert.equal(await el('sceneStyle').inputValue(),'自动匹配');
    await el('sceneStyle').selectOption({label:'自定义'});assert(await el('primary').isDisabled());
    await el('taskText').fill('智能场景｜自定义\n会议桌');await el('sceneStyle').selectOption({value:''});
    assert.equal(await el('taskText').inputValue(),'会议桌');await el('taskText').fill('');
    console.log('PASS scene entry, empty custom blocked, exit without losing text');
    await el('prompts').click();await el('newPrompt').click();
    await el('promptName').fill('测试色彩');await el('promptBody').fill('保留纹理');await el('savePrompt').click();
    await el('promptList button[data-use]').filter({hasText:'测试色彩'}).click();
    assert.equal(await el('taskText').inputValue(),'保留纹理');
    // No customer files. Tiny synthetic 2-page PDF, RGB PSD, vector and raster.
    const psd=Buffer.alloc(40+3*8*8);
    psd.write('8BPS');psd.writeUInt16BE(1,4);psd.writeUInt16BE(3,12);
    psd.writeUInt32BE(8,14);psd.writeUInt32BE(8,18);psd.writeUInt16BE(8,22);psd.writeUInt16BE(3,24);
    psd.fill(80,40,104);psd.fill(120,104,168);psd.fill(220,168);
    const refs=[
     {name:'green.svg',mimeType:'image/svg+xml',buffer:Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><path fill="#197356" d="M8 8H72V72H8Z"/></svg>')},
     {name:'pages.pdf',mimeType:'application/pdf',buffer:Buffer.from('JVBERi0xLjcKJYGBgYEKCjUgMCBvYmoKPDwKL0ZpbHRlciAvRmxhdGVEZWNvZGUKL0xlbmd0aCA3Mwo+PgpzdHJlYW0KeJwr5DLQszRRMNAzBOOidC4DhXKu6FgFA4UULqAYEBoqmJsqmBooJOfCBUAkJhdEgUgjAwOFHC5jU2QWiM7gSuMK5AIA+dkV3gplbmRzdHJlYW0KZW5kb2JqCgo3IDAgb2JqCjw8Ci9GaWx0ZXIgL0ZsYXRlRGVjb2RlCi9MZW5ndGggNzcKPj4Kc3RyZWFtCnicK+Qy0DM0VTDQMwIRFqYKRelcBgrlXNGxCgYKKVyGQNJAwVDB3FTB1EAhORcuACIxuSAKRBoZGCjkcBmbIrNAdAZXGlcgFwApghZJCmVuZHN0cmVhbQplbmRvYmoKCjggMCBvYmoKPDwKL0ZpbHRlciAvRmxhdGVEZWNvZGUKL1R5cGUgL09ialN0bQovTiA1Ci9GaXJzdCAyNgovTGVuZ3RoIDMxMgo+PgpzdHJlYW0KeJzVUsFOwzAMvecrfIRT3KRNW1RVGmvLAU1MYwcE4lDWaBpCDeoyafw9dlM2cUBcQdVrYvu5tusXAYKCBEFDFkMMic7AgMlyKAoh1x/vFuSy3dq9kLe7bg9PxEFYEYffz0LO3aH3oERZinPGvPXtm9uKkAoRk78Yy8F1h40doGjqpkFMEdHEBIOoKjrnhJygyKaYyuhOSOMJ5Es1op5RrAkwacjh+MhNpvyaTuIa5lSBG2fBPtXlWnX4hvqtn7wUcuG6qvUWLqorhcpESukIdaSTx0v6HYNtvfu/w43971z/44Tf9szr5SUPljQQtixXdu8Ow4bWzrzGUYQulCYf7l5e7eZk1kd/c++5TnCwb2G7XXvtjqQzpIcmBZqQdTbre+dZf6Pmek8V2UomHf6xttJzW5+gkc2vCmVuZHN0cmVhbQplbmRvYmoKCjkgMCBvYmoKPDwKL1NpemUgMTAKL1Jvb3QgMiAwIFIKL0luZm8gMyAwIFIKL0ZpbHRlciAvRmxhdGVEZWNvZGUKL1R5cGUgL1hSZWYKL0xlbmd0aCA0NQovVyBbIDEgMiAyIF0KL0luZGV4IFsgMCAxMCBdCj4+CnN0cmVhbQp4nCXIsRUAEBBEwb9LIFSNfvWkn2OfZIIBqsyAoODQxPzXxQZpPXzgAnIqA/0KZW5kc3RyZWFtCmVuZG9iagoKc3RhcnR4cmVmCjcyNAolJUVPRg==','base64')},
     {name:'blue.psd',mimeType:'image/vnd.adobe.photoshop',buffer:psd},
     {name:'detail.png',mimeType:'image/png',buffer:await sharp({create:{width:35,height:36,channels:3,background:'#1ecaa8'}}).png().toBuffer()}
    ];
    await el('referenceUpload').setInputFiles(refs);
    await el('designNext').click();
    await el('designAccept').filter({hasText:'使用第 2 页'}).click();
    const purposes=['颜色','纹理','标志','结构'];
    for(let i=0;i<4;i++){await el('referenceCard button[data-ref="'+i+'"]').click();await el('referencePurpose').fill(purposes[i]);await el('closeReference').click()}
    await el('saveStatus').filter({hasText:'已存草稿'}).waitFor();await sleep(650);
    const r=await el('canvas').boundingBox();
    await page.mouse.move(r.x+r.width*.28,r.y+r.height*.28);await page.mouse.down();await page.mouse.move(r.x+r.width*.72,r.y+r.height*.72,{steps:14});await page.mouse.up();
    assert(await el('noteText').evaluate(v=>v===v.ownerDocument.activeElement));
    await page.keyboard.insertText('改为绿色');await page.keyboard.press('Enter');await page.keyboard.insertText('只改框内');
    await el('saveStatus').filter({hasText:'已存草稿'}).waitFor();await sleep(750);
    assert.equal(messages.length,0);
    await show();await el('canvas').waitFor();await sleep(450);
    const restored=(await tool(host,threadId,'product_image_draft',{action:'read'})).structuredContent;
    assert.equal(restored.state.annotations[0].text,'改为绿色\n只改框内');
    assert.deepEqual(restored.state.references.map(r=>r.purpose),purposes);
    console.log('PASS prompts, four references, purposes and draft');
    await el('sceneStart').click();
    await el('sceneStyle').selectOption({label:'城市通勤'});
    assert.equal((await el('sendLabel').textContent()).trim(),'场景＋批注');
    assert(await el('primary').isEnabled());
    assert((await el('taskText').inputValue()).includes('智能场景｜城市通勤'));
    await el('sceneStyle').selectOption({value:''});
    assert.equal(messages.length,0);
    console.log('PASS Windows restored annotation with scene selector, joint send enabled before leaving scene');
    if(!await el('noteText').isVisible())await el('markers button').first().click();
    const note=el('noteText');await note.focus();await note.dispatchEvent('compositionstart');await page.keyboard.press('Control+Enter');await note.dispatchEvent('compositionend');await sleep(330);assert.equal(messages.length,0);
    await note.fill('改为绿色，保留框外');await page.keyboard.press('Control+Enter');
    await el('runStatus').filter({hasText:'已发送'}).waitFor();
    const id=await el('runId').textContent();
    assert.equal(messages.length,1);assert(messages[0].content[0].text.includes(id));assert.equal(messages[0]._meta['openai/message'].target,'active');
    const inputs=(await tool(host,threadId,'read_product_image_edit',{id})).structuredContent;
    assert.equal(inputs.referenced_image_paths.length,5);
    assert.deepEqual(inputs.references.map(r=>r.purpose),purposes);
    for(let i=0;i<4;i++){
      const im=sharp(inputs.referenced_image_paths[i+1]);
      const {width,height}=await im.metadata();
      const center=await im.extract({left:width>>1,top:height>>1,width:1,height:1}).removeAlpha().raw().toBuffer();
      const wanted=[[25,115,86],[38,64,217],[80,120,220],[30,202,168]][i];
      console.log('Reference',i+1,width,height,Array.from(center));
      assert(wanted.every((value,j)=>Math.abs(center[j]-value)<=2));
    }
    console.log('PASS vector, PDF page 2, PSD and PNG colors');
    console.log('PASS one message and five ordered model input files. No model call.');
    const check=await tool(host,threadId,'read_product_image_edit',{id,parts:[{label:'色块中心',fact:'蓝色纯色区域',intent:'修改',x:.5,y:.5}],keepProduct:false});
    const plan=check.structuredContent;
    assert.ok(plan.inspectionId && !plan.keepProduct);
    assert.equal(plan.parts[0].label,'色块中心');
    assert.deepEqual(plan.referenced_image_paths,inputs.referenced_image_paths);
    assert.ok(check.content.some(c=>c.type==='image'));
    console.log('PASS named part and inspection sheet do not replace or reorder model inputs');
    const candidatePath=path.join(path.dirname(inputs.files['source.png']),'candidate.png');
    const dims=await sharp(inputs.files['crop.png']).metadata();
    await sharp({create:{width:dims.width,height:dims.height,channels:3,background:'#36a36f'}}).png().toFile(candidatePath);
    const {output}=(await tool(host,threadId,'finish_product_image_edit',{id,candidatePath,inspectionId:plan.inspectionId,partResults:['符合']})).structuredContent;
    await el('download:enabled').waitFor({timeout:65000});
    await el('qualityTitle').click();
    await el('partReview button').filter({hasText:'色块中心'}).click();
    await el('partHint').filter({hasText:'色块中心'}).waitFor();
    assert.equal(await el('detailZoom').inputValue(),'4');
    console.log('PASS part review focuses at 400 percent');
    await el('detailSwap').click();await el('detailHeading').filter({hasText:'原图'}).waitFor();
    await el('detailSwap').click();await el('detailHeading').filter({hasText:'终稿'}).waitFor();
    await el('detailClose').click();console.log('PASS source and result zoom at 400 percent');
    let pickers=0;
    page.on('filechooser',()=>pickers++);
    const second=await sharp({create:{width:410,height:370,channels:3,background:'#6B7280'}}).png().toBuffer();
    await page.evaluate(async encoded=>{
      const blob=await (await fetch('data:image/png;base64,'+encoded)).blob();
      await navigator.clipboard.write([new ClipboardItem({'image/png':blob})]);
    },second.toString('base64'));
    await el('newImage').click();
    assert(await el('drop').isVisible());
    assert(await el('drop').evaluate(e=>e.ownerDocument.activeElement===e));
    assert.equal(pickers,0);
    await page.keyboard.press('Control+v');
    await el('canvas').waitFor();
    await el('saveStatus').filter({hasText:'已存草稿'}).waitFor();await sleep(650);
    const drafts=(await tool(host,threadId,'product_image_draft',{action:'list'})).structuredContent.drafts;
    assert.equal(drafts.length,1);assert.ok(drafts[0].slot);
    const next=(await tool(host,threadId,'product_image_draft',{action:'read',slot:drafts[0].slot})).structuredContent;
    assert.equal(next.slot,drafts[0].slot);
    const latest=(await tool(host,threadId,'product_image_draft',{action:'read',slot:'latest'})).structuredContent;
    assert.deepEqual(latest,next);
    assert.equal(pickers,0);assert.equal(next.state.photo.width,410);assert.equal(next.state.photo.height,370);
    assert.equal(next.state.annotations.length,0);assert.equal(next.state.references?.length||0,0);
    assert.equal(next.state.instruction,'');assert.equal(await el('taskText').inputValue(),'');
    assert.equal(messages.length,1);
    console.log('PASS newImage then Ctrl+V with no extra click, no file chooser, new image, no leaked state');
    await el('historyButton').click();
    await el('historyList button').filter({hasText:'改为绿色，保留框外'}).click();
    await el('download:enabled').waitFor();assert.equal(await el('runId').textContent(),id);
    const start=Date.now(), src=await fs.readFile(output);
    const psCount=()=> (spawnSync('tasklist.exe',['/FI','IMAGENAME eq powershell.exe','/FO','CSV','/NH'],{encoding:'utf8',timeout:3000}).stdout||'').split(/\r?\n/).filter(l=>/^"powershell.exe"/i.test(l)).length;
    const receiptPath=path.join(path.dirname(output),'last-export.txt');
    async function observe(){
      const saved=await fs.readFile(receiptPath,'utf8').catch(()=>null);
      const file=saved && await fs.readFile(saved).catch(()=>null);
      const intact=(await fs.readFile(output)).equals(src);
      console.log('Observed ms',Date.now()-start,'PowerShell count',psCount(),'source OK',intact,'receipt',!!saved,'copy matches',!!file && file.equals(src));
      return !!file && file.equals(src);
    }
    await observe();
    await el('download').click();await sleep(850);
    await observe();
    try {
      await el('exportStatus').filter({hasText:'已保存终稿'}).waitFor({timeout:100000});
    }catch(e){
      console.log('Visible save state',await el('exportStatus').textContent(),await el('exportStatus').isVisible(),await el('download').isEnabled());
      console.log('Panel state',await el('runStatus').textContent());
      const receipt = path.join(path.dirname(output),'last-export.txt');
      console.log('Receipt exists',!!(await fs.stat(receipt).catch(()=>null)));
      let found=await observe();
      while(!found && Date.now()-start<100000) {await sleep(5000);found=await observe()}
      await el('exportMessage button[data-export=source]').click();
      try {
        await el('exportStatus').filter({hasText:'原单终稿路径'}).waitFor({timeout:31000});
        const actual=await el('exportPath').textContent();
        assert.equal(actual,output);
        assert((await fs.readFile(actual)).equals(src));
        console.log('PASS original path and bytes available after timeout',getSha(src));
      }catch(failure){console.log('Fallback not confirmed',failure.name)}
      await observe();
      throw e;
    }
    await observe();
    console.log('Confirmed saved status in canvas');
    const final=await fs.readFile(output);const copied=await el('exportPath').textContent();
    assert((await fs.readFile(copied)).equals(final));
    console.log('Read saved PNG, checking second copy');const duplicate=(await tool(host,threadId,'export_product_image_final',{id,action:'save'})).structuredContent;
    assert.notEqual(duplicate.path,copied);assert((await fs.readFile(duplicate.path)).equals(final));
    console.log('PASS two saved PNGs, no overwrite, same bytes');
    {
    const U=path.join(process.env.CODEX_HOME,'plugins','cache',catalog,plugin,currentVersion);
    const rect={width:400,height:400,channels:4};

     const {protectScene,inspectParts}=await import(require('node:url').pathToFileURL(path.join(U,'product-detail.mjs')).href);
     let faults=0;
     for(const bg of [232,233,234,235,236,248,255]){
       const src=Buffer.alloc(4*160000),dst=Buffer.alloc(4*160000);
       for(let i=0;i<160000;i++){
         const x=i%400,y=Math.trunc(i/400),inItem=x>=95&&x<305&&y>=66&&y<334;
         const hole=x>=188&&x<212&&y>=188&&y<212;
         const metal=x>=188&&x<212&&y>=130&&y<154;
         for(let c=0;c<3;c++){
           src[i*4+c]=!inItem||hole?bg:metal?205:35;
           dst[i*4+c]=!inItem?195:hole?200:metal?191:42;
         }
         src[i*4+3]=dst[i*4+3]=255;
       }
       const other=await sharp(dst,{raw:rect}).png().toBuffer();
       if(bg===255){
         const job={id:'joint',references:[],saved:{mode:'scene-local',width:400,height:400,crop:{left:0,top:0,width:400,height:400},instruction:'智能场景｜城市通勤'},annotations:[{tool:'rectangle',points:[[.36,.61],[.64,.76]],text:'只把红色拉链改为青绿色'}]};
         const parts=[{label:'拉链',fact:'红色拉链',x:.5,y:.68,intent:'修改'},{label:'金属',fact:'金属扣',x:.5,y:.35,intent:'保留'}];
         const inspected=inspectParts(parts,true,job,true);
         assert(inspected.enabled && inspected.trimColor);
         assert(!inspectParts(parts,true,{...job,references:[{}]},true).enabled);
         const mask=Buffer.alloc(160000);
         for(let y=244;y<304;y++)for(let x=144;x<256;x++){
           mask[y*400+x]=255;
           if(y>=270&&y<276){
             src.set([195,10,15],4*(400*y+x));dst.set([8,165,142],4*(400*y+x));
           }
         }
         const model=await sharp(dst,{raw:rect}).png().toBuffer();
         const trial=await protectScene({info:rect,data:src},model,true,mask,true);
         assert(trial.protection.applied && trial.protection.trim);
         const out=await sharp(trial.image).ensureAlpha().raw().toBuffer();
         const rgb=(x,y)=>Array.from(out.subarray((400*y+x)*4,(400*y+x)*4+3));
         assert.deepEqual(rgb(200,272),[8,165,142]);assert.deepEqual(rgb(200,252),[35,35,35]);
         assert.deepEqual(rgb(200,142),[205,205,205]);assert.deepEqual(rgb(200,197),[200,200,200]);
         assert.deepEqual((await protectScene({info:rect,data:src},model,'review',mask,true)).image,model);
         console.log('PASS v0.4.49 scene with bounded edit, trim, fabric, metal, opening and review fallback');
       }
       const r=await protectScene({info:rect,data:src},other,true);
       const b=await sharp(r.image).ensureAlpha().raw().toBuffer();
       let count=0;
       for(let y=188;y<212;y++)for(let x=188;x<212;x++)if(b[(400*y+x)*4]!==200)count++;
       const metal=b[(400*142+200)*4],inside=b[(400*120+120)*4];
       console.log({bg,applied:r.protection.applied,changedInHole:count,metal,inside});
       if(count || metal!==205 || inside!==35 || !r.protection.applied)faults++;
     }
    assert.equal(faults,0);
    console.log('PASS 7 studio backgrounds retain fittings and clear opening');
    }

    const raw=await sharp(final).removeAlpha().raw().toBuffer();assert.equal(raw[0],21);assert.equal(raw[(512*256+256)*3+1],163);
    await show();await el('historyButton:enabled').waitFor();await sleep(1000);
    if(!await el('download').isVisible()){await el('historyButton').click();await el('historyList button').filter({hasText:'改为绿色，保留框外'}).click()}
    await el('download:enabled').waitFor();assert.equal(await el('runId').textContent(),id);assert.equal(messages.length,1);
    console.log('PASS Windows x64, Codex App Server, Edge 390px, draft restore, IME guard, Ctrl+Enter once, synthetic local edit, identical download and reopen', getSha(final));
    await el('newImage').click();
    const pickSet=page.waitForEvent('filechooser');
    await el('drop').click();
    await (await pickSet).setFiles({name:'sample.png',mimeType:'image/png',buffer:png});
    await el('quickSet').click();
    await el('setTemplate').selectOption('9');
    assert.equal(await el('setRows>div').count(),9);
    await el('setTemplate').selectOption('3');
    await el('setReturn').selectOption('1');
    const shared='保留原色'.repeat(250);
    await el('setText').fill(shared+'多');assert(await el('setSend').isDisabled());
    await el('setText').fill(shared);assert(await el('setSend').isEnabled());
    await el('setSend').click();
    await el('setProgress').waitFor();
    assert.equal(messages.length,2);
    const orders=messages.at(-1).content[0].text.match(/[0-9a-f-]{36}/g);
    assert.equal(orders.length,3);
    assert.equal(new Set(orders).size,3);
    assert.equal(await el('runId').textContent(),orders[1]);
    assert(await el('setSave').isDisabled());
    const images=[];
    for(const [index,job] of orders.entries()){
      await tool(host,threadId,'read_product_image_edit',{id:job});
      const detail=(await tool(host,threadId,'read_product_image_edit',{id:job,parts:[{label:'色块',fact:'中心为蓝色',intent:'保留',x:.5,y:.5}],keepProduct:false})).structuredContent;
      assert(detail.inspectionId && detail.imagePrompt.includes(shared));
      assert(detail.imagePrompt.includes(['白底主图','使用场景','局部细节'][index]));
      const image=path.join(path.dirname(detail.files['source.png']),'test.png');
      const patch=await sharp(png).resize(352,352).png().toBuffer();
      await sharp({create:{width:512,height:512,channels:3,background:['#ffffff','#a3bdb8','#d9bfac'][index]}})
        .composite([{input:patch,gravity:'center'}]).png().toFile(image);
      assert.notEqual(getSha(await fs.readFile(image)),getSha(png));
      const ready=(await tool(host,threadId,'finish_product_image_edit',{id:job,candidatePath:image,inspectionId:detail.inspectionId,partResults:['符合'],detailReview:'Synthetic fixture'})).structuredContent;
      images.push(await fs.readFile(ready.output));
      assert.equal(await el('runId').textContent(),orders[1]);
    }
    await el('setSave:enabled').waitFor();
    await el('setSave').click();
    await el('setReceipt').filter({hasText:'已保存 3 张 PNG'}).waitFor();
    assert.equal(await el('runId').textContent(),orders[1]);
    const setNames=['01-白底主图.png','02-使用场景.png','03-局部细节.png'];
    assert.equal(savedSuite.count,3);
    for(const [i,filename] of setNames.entries())assert((await fs.readFile(path.join(savedSuite.path,filename))).equals(images[i]));
    const extraSet=(await tool(host,threadId,'export_product_image_final',{id:orders[1],action:'saveSet'})).structuredContent;
    assert.notEqual(savedSuite.path,extraSet.path);
    console.log('PASS Windows set workflow 3 jobs, 1 message, 1000 characters, target 2, 3 synthetic PNGs preserved, no overwrite');
    {
    await el('newImage').click();
    await el('vecBegin').click();
    const shape=await sharp({create:{width:2200,height:2200,channels:3,background:'#ffffff'}})
       .composite([{input:await sharp({create:{width:1200,height:900,channels:3,background:'#c42039'}}).png().toBuffer(),gravity:'center'}]).png().toBuffer();
    const badgePick=page.waitForEvent('filechooser');
    await el('vecPick').click();await (await badgePick).setFiles({name:'mark.png',mimeType:'image/png',buffer:shape});
    await el('vecMeta').filter({hasText:'工作图'}).waitFor({timeout:120000});
    await el('vecUse').click();await el('vector[open]').waitFor({state:'hidden'});
    const chooseItem=page.waitForEvent('filechooser');await el('drop').click();
    await (await chooseItem).setFiles({name:'product.png',mimeType:'image/png',buffer:png});
    await el('referenceCard').waitFor();await el('quickSet').click();
    assert.equal(await el('setTemplate').inputValue(),'brand');
    assert.equal(await el('setRows>div').count(),5);
    await el('setReturn').selectOption('2');
    const notes='同一款商品。\n1. 白底主图\n2. 使用场景\n3. 标志丝印，使用参考图\n4. 尺寸示意，仅英文方向\n5. 组合首图，1000×1000。';
    await el('setText').fill(notes);await el('setSend').click();await el('setProgress').waitFor();
    const brand=messages.at(-1).content[0].text.match(/[0-9a-f-]{36}/g);
    assert.equal(messages.length,3);assert.equal(brand.length,5);assert.equal(new Set(brand).size,5);
    assert.equal(await el('runId').textContent(),brand[2]);
    const cover=(await tool(host,threadId,'read_product_image_edit',{id:brand[4]})).structuredContent;
    assert(cover.composeCover);assert.deepEqual(cover.dependsOn,brand.slice(0,4));
    await assert.rejects(()=>tool(host,threadId,'finish_product_image_edit',{id:brand[4]}),/齐全/);
    const complete=[];
    for(const [idx,bid] of brand.entries()){
       const request={id:bid};
       if(idx<4){
         await tool(host,threadId,'read_product_image_edit',request);
         const part={label:'面板',fact:'正面蓝色色块',intent:idx===2?'修改':'保留',x:.5,y:.5};
         if(idx===2)part.basis=2;
         const spec=(await tool(host,threadId,'read_product_image_edit',{id:bid,parts:[part],keepProduct:false})).structuredContent;
         assert.equal(spec.referenced_image_paths.length,idx===2?2:1);
         const file=path.join(path.dirname(spec.files['source.png']),'check.png');
         await fs.writeFile(file,images[idx%3]);
         Object.assign(request,{inspectionId:spec.inspectionId,candidatePath:file,partResults:['符合'],detailReview:'Synthetic checks only'});
       }
       const finalDoc=(await tool(host,threadId,'finish_product_image_edit',request)).structuredContent;
       complete.push(await fs.readFile(finalDoc.output));
    }
    const meta=await sharp(complete[4]).metadata();assert.equal(meta.width,1000);assert.equal(meta.height,1000);
    await el('setSave:enabled').waitFor();await el('setSave').click();
    await el('setReceipt').filter({hasText:'已保存 5 张 PNG'}).waitFor();
    assert.equal(savedSuite.count,5);assert.equal(await el('runId').textContent(),brand[2]);
    for(const [i,file] of ['白底主图','使用场景','标志丝印','尺寸示意','组合首图'].entries()){
      assert((await fs.readFile(path.join(savedSuite.path,'0'+(i+1)+'-'+file+'.png'))).equals(complete[i]));
    }
    const card=(await tool(host,threadId,'open_product_image_annotation',{id:brand[2],view:'gallery'})).structuredContent;
    assert.equal(card.view,'gallery');
    await el('browseResults').click();
    for(const idx of [0,1,2,3,4,0]){
      await el('galleryGrid button:enabled').nth(4).waitFor();
      await el('galleryGrid button').nth(idx).click();
      await el('editor').waitFor();
      assert(Buffer.from((await el('photo').getAttribute('src')).split(',')[1],'base64').equals(complete[idx]));
      if(idx===0 && await el('taskText').inputValue()){assert.equal(await el('taskText').inputValue(),'first only');break}
      assert.equal(await el('taskText').inputValue(),'');
      if(idx===0)await el('taskText').fill('first only');
      await el('allResults').click();
    }
    assert.equal(await el('taskText').inputValue(),'first only');
    console.log('PASS five gallery edits and draft isolation');
    console.log('PASS Windows v0.4.49 vector adaptation, logo reference isolation, 5 jobs, return 3, no early cover, 1000px composite and 5 byte-identical downloads');
    }
  } finally {await browser?.close();await host.close()}
}
verify().catch(err=>{console.error(err);process.exitCode=1});
