(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const version = '0.4.37';
  $('canvasVersion').textContent = 'v' + version;
  const embedded = window.parent !== window;
  const versionButton = $('canvasVersion');
  const versionPanel = $('versionPanel');
  const newer = value => /^\d+\.\d+\.\d+$/.test(value) && value.localeCompare(version, 'en', { numeric: true }) > 0;
  let checking = false;
  let versionTimer;
  const retryUpdate = $('retryUpdate');
  const setupUpdate = $('setupUpdate');
  const setupResult = $('setupResult');
  const setupText = $('setupText');
  const updateMessages = {
    checking: '正在检查更新，可以继续修图。',
    current: '自动更新已开启，当前已是最新版。',
    pending: '更新源已连接，版本有变化。请保存草稿后重新打开画布核对。',
    offline: '自动更新已开启，本次检查未完成。请检查 GitHub 连接后重试。',
    unavailable: '未能读取 Codex 更新设置。请稍后重试。',
    local: '本地安装尚未开启自动更新。点击下方按钮，会向当前对话发送开启请求。',
    disabled: '插件已停用。请先在 Codex 插件设置中启用。',
    other: '当前使用其他更新源或分支，已保留原设置。',
    unknown: '暂时无法确认安装来源，已保留原设置。',
  };
  async function checkLocalVersion(manual = false) {
    if (checking) return;
    clearTimeout(versionTimer);
    const info = $('versionInfo');
    if (!connected) {
      info.textContent = '未连接 Codex，暂时无法检查更新。';
      return;
    }
    checking = true;
    retryUpdate.disabled = true;
    setupUpdate.hidden = true;
    if (manual) info.textContent = updateMessages.checking;
    try {
      const { running, cached, update } = (await callTool('check_product_image_update', {manual}, 4500)).structuredContent;
      const available = newer(running) || newer(cached);
      versionButton.toggleAttribute('data-update', available);
      versionButton.title = available ? '发现新版，查看切换方法' : '查看更新状态';
      retryUpdate.hidden = update === 'checking' || available;
      retryUpdate.textContent = ['current','local','pending'].includes(update) ? '检查更新' : '重试';
      if (newer(running)) {
        info.textContent = '服务已更新至 v' + running + '。确认草稿已保存后，在本对话重新打开画布。';
      } else if (newer(cached)) {
        info.textContent = '已下载 v' + cached + '，当前仍为 v' + running + '。请先保存草稿，再重新打开画布。若仍显示旧版，请重启 Codex。';
      } else if (running !== version) {
        info.textContent = '当前服务为 v' + running + '，与画布版本不一致。';
      } else {
        info.textContent = updateMessages[update] || updateMessages.unknown;
        setupUpdate.hidden = update !== 'local';
        if (update === 'checking') versionTimer = setTimeout(checkLocalVersion, 2500);
      }
      if (setupUpdate.hidden) setupResult.hidden = setupText.hidden = true;
      else if (setupUpdate.disabled) setupResult.hidden = false;
    } catch {
      info.textContent = updateMessages.unavailable;
      retryUpdate.hidden = false;
      retryUpdate.textContent = '重试';
    } finally { checking = false; retryUpdate.disabled = false; }
  }
  retryUpdate.onclick = () => checkLocalVersion(true);
  setupUpdate.onclick = async () => {
    if (setupUpdate.disabled || setupUpdate.hidden) return;
    setupUpdate.disabled = true;
    const text = '请检查商品图标注的安装来源。仅在确认是此插件的本地安装后，按 https://github.com/qshanx/product-image-annotation-windows 的 README 接入官方自动更新。保留草稿、修图记录和其他插件，遇到不同来源先停止。核对来源、版本和启用状态并告诉我结果。';
    setupResult.hidden = false;
    setupResult.textContent = '正在向当前对话发送请求…';
    try {
      const response = await request('ui/message', {
        role: 'user', content: [{ type: 'text', text }],
        _meta: { 'openai/message': { target: 'active', send: true } },
      });
      if (response?.isError) throw Error();
      setupResult.textContent = '已请求 Codex 处理。请在对话中核对结果，再点「检查更新」。';
    } catch {
      setupResult.textContent = '请先查看当前对话。若没有收到请求，复制下面的文字发给 Codex。';
      setupText.value = text;
      setupText.hidden = false;
      setupText.select();
    }
  };
  versionPanel.addEventListener('toggle', event => {
    if (event.newState === 'open') void checkLocalVersion();
  });
  const maxBytes = 8 * 1024 * 1024;
  const maxPixels = 16_000_000;
  const maxReferencePixels = 40_000_000;
  const maxNotes = 8;
  const tools = [...document.querySelectorAll('[data-tool]')];
  const canvas = $('canvas');
  const viewport = $('viewport');
  const context = canvas.getContext('2d');
  const undoStack = [];
  const redoStack = [];
  const touches = new Map();
  const drawingSizes = { arrow: 40, brush: 24, erase: 16 };
  const narrow = matchMedia('(max-width: 820px)');
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const statuses = {
    prepared: ['标注单已保存', '还未确认投递，请先核对当前对话。'],
    submitted: ['已发送', '等待 Codex 读取这单的原图和批注。'],
    processing: ['Codex 已读取', '等待终稿回到这单，可随时从修图记录查看。'],
    complete: ['终稿可下载', '可对比原图和成图，或在成图上继续标注。'],
    failed: ['本次未完成', '可恢复原批注，调整后再发。'],
  };
  const hints = {
    rectangle: '拖出选框，松手后直接输入要求。',
    protect: '框住不想动的部分，重叠区域优先保护。',
    brush: '连续涂选，写一次要求。可用「擦除」修边。',
    erase: '只擦当前涂选，原图和其他选区不变。',
    moveBrush: '拖动选区或用方向键微调，按住 Shift 每次移动 10 像素。',
    arrow: '点一下目标，或把箭尖拖向要改的位置。',
    pan: '按住拖动画布，松开即停。',
  };
  let photo;
  const maxReferences = 4;
  let references = [];
  let previousRequests = [];
  const recentPrompts = [];
  let pendingReferences = 0;
  let referenceQueue = Promise.resolve();
  let annotations = [];
  let selected = null;
  let highlighted = null;
  let composing = false;
  let drawingTool = 'rectangle';
  let gesture;
  let pan;
  let pinch;
  let touchTransform = false;
  let adjustment;
  let holdingSpace = false;
  let noteEditing = false;
  let resizingNote;
  let zoom = 1;
  let nextFrame;
  let view = 'empty';
  let busy = false;
  let connected = false;
  let canDownload = false;
  let change = 0;
  let draftId;
  let record;
  let recordImages = {};
  let runSelection = null;
  let transmitting = false;
  let pollTimer;
  let loadingStatus = false;
  let hostId;

  function notice(text = '', error = false) {
    $('notice').textContent = text;
    $('notice').hidden = !text;
    $('notice').toggleAttribute('data-error', error);
  }

  const isProtected = item => item?.role === 'protect';
  const protectionLabel = '保护区 · 保持原样';

  // Keep the scene brief in the editable request so drafts, history and
  // "modify original" use the same instruction and there is no hidden mode.
  const scenePrefix = /^智能场景｜([^\n]{1,32})(?:\n|$)/u;
  function sceneChoice(value) {
    const field = $('taskText');
    const rest = field.value.replace(scenePrefix,'');
    const next = (value ? '智能场景｜'+value+'\n' : '')+rest;
    if (next.length>field.maxLength) {
      controls();
      return notice('请先缩短要求，原文已保留。',true);
    }
    field.value = next;
    field.dispatchEvent(new Event('input',{bubbles:true}));
    field.focus({preventScroll:true});
    field.setSelectionRange(next.length,next.length);
  }
  $('sceneStart').onclick = () => sceneChoice('自动匹配');
  $('sceneStyle').onchange = e => sceneChoice(e.target.value);

  // A whole coloured strip can extend beyond a rotated box. Only point it
  // out. The user's selection and protected areas remain the authority.
  let scopeTimer, scopeKey, scopeImage;
  function checkScope() {
    clearTimeout(scopeTimer);
    const item=annotations[selected];
    const tip=$('scopeTip'), mark=$('scopeMark');
    const text=item && (item.text.trim() || $('taskText').value.trim());
    const colour=view==='editor' && !busy && !composing && photo && item?.tool==='rectangle' &&
      !isProtected(item) && !wholeImage(item) && annotations.every(a=>a===item||isProtected(a)) &&
      !/只改|仅改|部分|一半|局部|框内|选区内|保留.*(?:条带|色带|边条)/.test(text) &&
      /改成|改为|换成|换为|变成|替换为|改色/.test(text) &&
      text.match(/([红橙黄绿蓝紫])色?(?:条带|色带|条纹|条|带子|边条|拉链|织带)/)?.[1];
    const key=colour && JSON.stringify([colour,item.points,item.angle,annotations.filter(isProtected)]);
    if (!colour || scopeKey!==key || scopeImage!==photo) tip.hidden=mark.hidden=true;
    if (!colour) {scopeKey=scopeImage=null;return;}
    if (scopeKey===key && scopeImage===photo) return;
    scopeTimer=setTimeout(()=>{
      if(view!=='editor'||!photo||!$('photo').naturalWidth || gesture || adjustment)return;
      const box=outsideStrip(item,colour);
      scopeKey=key;scopeImage=photo;
      if(!box)return;
      const [x,y,w,h]=box;
      Object.assign(mark.style,{left:x+'%',top:y+'%',width:w+'%',height:h+'%'});
      tip.textContent='框外还有相连的'+colour+'色，点此放大检查 ›';
      tip.hidden=mark.hidden=false;
    },250);
  }
  $('scopeTip').onmousedown=e=>e.preventDefault();
  $('scopeTip').onclick=()=>{
    if(gesture||adjustment||touchTransform||pan||$('scopeMark').hidden)return;
    const box=$('scopeMark').getBoundingClientRect(),port=viewport.getBoundingClientRect();
    zoom=Math.min(12,Math.max(zoom,3));
    sizeImage({clientX:box.left+box.width/2,clientY:box.top+box.height/2},
      {clientX:port.left+port.width/2,clientY:port.top+port.height/2});
    changed(150);
  };
  function outsideStrip(item,colour) {
    const scale=Math.min(1,1024/Math.max(photo.width,photo.height));
    const el=document.createElement('canvas');
    const w=el.width=Math.round(photo.width*scale),h=el.height=Math.round(photo.height*scale);
    if(!w||!h)return;
    const ctx=el.getContext('2d',{willReadFrequently:true});
    ctx.drawImage($('photo'),0,0,w,h);
    const src=ctx.getImageData(0,0,w,h).data;
    ctx.clearRect(0,0,w,h);
    drawShape(ctx,item);
    ctx.fillStyle='#f00';
    for (const other of annotations) if (isProtected(other)) drawShape(ctx,other);
    const mask=ctx.getImageData(0,0,w,h).data;
    const [from,to]={红:[340,15],橙:[18,39],黄:[40,65],绿:[75,165],蓝:[188,250],紫:[261,301]}[colour];
    const seen=new Uint8Array(w*h),queue=new Uint32Array(w*h);
    let tail=0, extra=0,x0=w,x1=0,y0=h,y1=0;
    function visit(i){
      if(seen[i])return;
      seen[i]=1;
      const k=i*4;
      if(mask[k] || src[k+3]<128)return;
      const r=src[k],g=src[k+1],b=src[k+2],hi=Math.max(r,g,b),d=hi-Math.min(r,g,b);
      if(hi<100 || d<.55*hi)return;
      const hue=(360+60*(hi===r?(g-b)/d:hi===g?2+(b-r)/d:4+(r-g)/d))%360;
      if(from<=to ? hue<from||hue>to : hue<from&&hue>to)return;
      queue[tail++]=i;
      if(!mask[k+3]){
        const x=i%w,y=Math.floor(i/w);
        x0=Math.min(x,x0);x1=Math.max(x,x1);y0=Math.min(y,y0);y1=Math.max(y,y1);extra++;
      }
    }
    const {cx,cy,w:rw,h:rh,angle}=frameOf(item);
    const a=angle*Math.PI/180;
    const radius=.5*scale*Math.min(rw*Math.abs(Math.cos(a))+rh*Math.abs(Math.sin(a)),
      rw*Math.abs(Math.sin(a))+rh*Math.abs(Math.cos(a)));
    const x=cx*scale,y=cy*scale;
    for(let v=Math.max(0,Math.floor(y-radius));v<h && v<=y+radius;v++)
      for(let u=Math.max(0,Math.floor(x-radius));u<w && u<=x+radius;u++)
        if((u-x)**2+(v-y)**2<=radius**2 && mask[(v*w+u)*4+3])visit(v*w+u);
    for(let j=0;j<tail;j++) {
      const i=queue[j];
      if(i%w)visit(i-1);if((i+1)%w)visit(i+1);
      if(i>=w)visit(i-w);if(i+w<seen.length)visit(i+w);
    }
    if(extra<Math.max(18,tail*.015) || tail-extra<40 || extra>tail*.8)return;
    return [100*x0/w,100*y0/h,100*(x1-x0+1)/w,100*(y1-y0+1)/h];
  }

  function controls() {
    checkScope();
    const start = $('primary');
    const instruction = $('taskText').value.trim();
    const missing = annotations.flatMap((item, index) => !isProtected(item) && !instruction && !item.text.trim() ? [index] : []);
    const count = annotations.length;
    const edits = annotations.filter(item => !isProtected(item)).length;
    const onlyProtection = count && !edits;
    const scene = scenePrefix.exec(instruction)?.[1];
    $('sceneStart').hidden = !!count || !!scene;
    $('sceneStyle').hidden = !scene;
    $('sceneStart').disabled = $('sceneStyle').disabled = busy || composing;
    if (scene) {
      $('sceneStyle').value = scene;
      if ($('sceneStyle').selectedIndex < 0) $('sceneStyle').value = '自定义';
    }
    const customEmpty = instruction === '智能场景｜自定义';
    const invalid = customEmpty || (scene && count > 0) || onlyProtection || (!instruction && (!count || missing.length > 0));
    const whole = !count || annotations.some(wholeImage);
    start.hidden = !embedded || !$('reconnect').hidden || view !== 'editor';
    $('sendLabel').textContent = busy ? '发送中…' : !connected ? '连接中…' : scene && !count ? '生成场景' : whole ? '整图发送'
      : edits > 1 && !invalid ? '发送 ' + edits + ' 处修改' : '发送';
    start.disabled = busy || pendingReferences > 0 || !connected || invalid || composing || Boolean(gesture || adjustment || touchTransform || pan);
    if (scene && count) $('sendLabel').textContent='请退出场景';
    else if (customEmpty) $('sendLabel').textContent='请写场景';
    start.title = customEmpty && !count ? '请在自定义下方描述想要的场景。' : scene && count ? '智能场景只用于整图，先在场景菜单中退出，或撤销选区。' : onlyProtection ? '请框出要修改的地方' : invalid ? '请先写修改要求' : '发送给 Codex（Ctrl + Enter）';
    $('exportTools').hidden = $('download').hidden = !embedded || view !== 'run' || record?.status !== 'complete';
    $('prompts').disabled = busy || isProtected(annotations[selected]);
    $('followPrompts').disabled = busy || transmitting;
    const target = missing.find(index => index !== selected) ?? missing[0];
    const jump = $('missingNote');
    jump.hidden = !missing.length || (count === 1 && selected === 0);
    jump.textContent = missing.length ? '第 ' + (target + 1) + ' 处待填' : '';
    jump.title = missing.map(i => '第 ' + (i + 1) + ' 处').join('、') + '待填';
    jump.onclick = () => openNote(target, true);
    const hint = $('inputHint');
    hint.textContent = onlyProtection ? '再框出要修改的地方' : count > 1 || (count && selected === null) ? ''
      : invalid ? (count ? '修改这处' : '框选局部，或写整图要求') : whole ? '整图要求' : '修改要求';
    hint.toggleAttribute('data-required', Boolean(onlyProtection));
    $('returnNote').hidden = count !== 1 || selected !== null || missing.length > 0;
    for (const [index, entry] of Array.from($('notes').children).entries()) {
      entry.firstElementChild.toggleAttribute('data-missing', missing.includes(index));
    }
    $('undo').disabled = busy || !undoStack.length;
    $('redo').disabled = busy || !redoStack.length;
    $('whole').disabled = busy || !!annotations.length;
    $('historyButton').disabled = busy || transmitting || !connected;
    $('newImage').hidden = view === 'empty';
    $('newImage').disabled = busy || transmitting || pendingReferences > 0 || Boolean(gesture || adjustment || pan || touchTransform) || (embedded && !connected);
    for (const name of ['editAgain', 'editResult']) $(name).disabled = busy || transmitting;
    $('showResult').disabled = $('showComparison').disabled = !recordImages.result;
    $('previous').disabled = busy || transmitting;
    $('followText').disabled = $('followTarget').disabled = busy || transmitting;
    $('followSend').disabled = busy || transmitting || !connected || composing || !$('followText').value.trim()
      || (!$('followTarget').hidden && !$('followTarget').value);
    for (const name of ['toggleRole', 'fineTune', 'moreButton', 'replace', 'taskText', 'noteText', 'addReference', 'removeReference', 'removeNote', 'reverse', 'size', 'angle', 'resetAngle']) $(name).disabled = busy;
    for (const button of tools) button.disabled = busy || (button.dataset.tool === 'erase' && annotations[selected]?.tool !== 'brush');
    $('moveBrush').disabled = $('doneNote').disabled = busy;
    $('addReference').disabled = busy || references.length >= maxReferences;
    for (const control of $('referenceCard').querySelectorAll('button,select')) control.disabled = busy;
    const targetField = $('noteInput').hidden ? $('taskText') : $('noteText');
    $('reusePrompt').hidden = !previousRequests.length || targetField.readOnly || !!targetField.value.trim();
    $('reusePrompt').disabled = busy || composing;
  }

  function show(next) {
    view = next;
    $('editTools').hidden = next !== 'editor';
    $('compare').hidden = next !== 'run';
    $('saveStatus').hidden = true;
    $('discardDraft').hidden = !embedded || view !== 'editor';
    for (const name of ['empty', 'editor', 'run']) $(name).hidden = name !== view;
    const image = view === 'run' ? record : photo;
    $('fileName').hidden = view === 'empty' || !image;
    $('fileName').textContent = image ? image.name + ' · ' + image.width + ' × ' + image.height : '';
    $('fileName').title = $('fileName').textContent;
    $('fileName').parentElement.title = $('fileName').textContent;
    if (view !== 'run') clearTimeout(pollTimer);
    controls();
  }

  function readImage(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('图片读取失败，请重新选择。'));
      reader.readAsDataURL(file);
    });
  }

  async function localPhoto(file, limit = maxPixels) {
    if (!file || !file.size || file.size > maxBytes ||
      !(/^image\/(png|jpeg|webp)$/.test(file.type) || (!file.type && /\.(png|jpe?g|webp)$/i.test(file.name)))) {
      throw new Error('请选择 8 MB 以内的 PNG、JPG 或 WebP 图片。');
    }
    const url = await readImage(file);
    const image = new Image();
    image.src = url;
    try {
      await image.decode();
    } catch {
      throw new Error('这张图片无法读取，请换一个文件。');
    }
    if (image.naturalWidth * image.naturalHeight > limit) {
      throw new Error('请选择不超过 ' + limit / 10_000 + ' 万像素的图片。');
    }
    return { url, name: file.name || '粘贴的图片', width: image.naturalWidth, height: image.naturalHeight };
  }

  let slot = '';
  let revision = '';
  let storedPhoto, saveTimer;
  let saving = Promise.resolve();
  let editNumber = 0;

  function saveLabel(text, error = false) {
    const label = $('saveStatus');
    label.hidden = !text || view !== 'editor';
    label.textContent = text;
    label.toggleAttribute('data-error', error);
    label.title = error ? '未保存，点击重试' : text;
  }

  function changed(delay = 0) {
    checkScope();
    draftId = undefined;
    if (!embedded || view !== 'editor') return;
    ++editNumber;
    saveLabel('保存中…');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flushDraft, delay);
  }

  function flushDraft() {
    if (!saveTimer || !connected || view !== 'editor') return saving;
    if (gesture || adjustment) {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(flushDraft, 150);
      return saving;
    }
    clearTimeout(saveTimer);
    saveTimer = undefined;
    const number = editNumber;
    const image = photo, extras = references.slice();
    const metadata = file => {
      if (!file) return;
      const { url, ...info } = file;
      return { ...info, mime: url.slice(5, url.indexOf(';')) };
    };
    const state = JSON.stringify({ photo: metadata(image), annotations, drawingSizes,
      instruction: $('taskText').value, selected, drawingTool, zoom, left: viewport.scrollLeft, top: viewport.scrollTop });
    saving = saving.then(async () => {
      if (number !== editNumber) return;
      const args = { action: 'save', slot, revision, state };
      if (storedPhoto !== image) args.source = encoded(image.url);
      if (extras.length) {
        const refs = await stageReferences(extras);
        args.state = JSON.stringify({ ...JSON.parse(state), references: refs });
      }
      const result = await callTool('product_image_draft', args, 45000);
      revision = result.structuredContent.revision;
      storedPhoto = image;
      if (number === editNumber) {
        if ($('saveStatus').hasAttribute('data-error')) notice();
        saveLabel('已存草稿');
      }
    }).catch(error => {
      if (number === editNumber) {
        saveLabel('未保存 · 重试', true);
        notice(error.message, true);
      }
    });
    return saving;
  }

  async function clearDraft() {
    clearTimeout(saveTimer);
    saveTimer = undefined;
    await saving;
    if (revision) await callTool('product_image_draft', { action: 'clear', slot, revision });
    revision = '';
    storedPhoto = undefined;
    saveLabel('');
  }

  async function restoreDraft(target = 'latest') {
    const generation = change;
    const saved = (await callTool('product_image_draft', { action: 'read', slot: target }, 45000)).structuredContent;
    if (generation !== change) return false;
    if (!saved?.state) return false;
    const { photo: image, annotations: notes, reference: extra, instruction, selected: index, drawingTool: tool, zoom: magnification, left, top } = saved.state;
    const restore = (meta, bytes) => {
      if (!meta) return;
      if (!['image/jpeg','image/png','image/webp'].includes(meta.mime) || !bytes) throw new Error('草稿图片无法读取。');
      return { ...meta, url: 'data:' + meta.mime + ';base64,' + bytes };
    };
    for (const key of Object.keys(drawingSizes)) {
      const size = saved.state.drawingSizes?.[key];
      if (Number.isFinite(size)) drawingSizes[key] = clamp(size, 6, 120);
    }
    const extras = [];
    if (extra) extras.push({ ...restore(extra, saved.reference), purpose: '', index: 0 });
    for (const ref of saved.state.references ?? []) {
      const url = ref.from ? await preview(ref.from, 'reference', ref.index)
        : imageUrl(await callTool('product_image_reference', { action:'read', token:ref.token }, 45000));
      if (generation !== change) return false;
      extras.push({ ...ref, url });
    }
    storedPhoto = restore(image, saved.source);
    slot = saved.slot || '';
    revision = saved.revision;
    editPhoto(storedPhoto, notes, extras, instruction);
    if (notes[index]) openNote(index, false, false);
    if (tools.some(button => button.dataset.tool === tool) || tool === 'moveBrush') selectTool(tool);
    zoom = clamp(magnification || 1, 1, 12);
    sizeImage();
    viewport.scrollTo(left || 0, top || 0);
    saveLabel('已恢复草稿');
    return true;
  }

  $('saveStatus').onclick = () => { if (!busy && $('saveStatus').hasAttribute('data-error')) changed(); };
  document.addEventListener('visibilitychange', () => { if (document.hidden) void flushDraft(); });
  window.addEventListener('pagehide', flushDraft);
  $('discardDraft').onclick = () => {
    moreMenu.hidePopover();
    const dialog = $('discardDialog');
    dialog.returnValue = 'cancel';
    dialog.showModal();
  };
  $('discardDialog').onclose = async () => {
    if ($('discardDialog').returnValue !== 'discard') return;
    busy = true;
    controls();
    try {
      await clearDraft();
      ++change;
      showEmptyCanvas();
    } catch (error) { notice(error.message, true); }
    finally { busy = false; controls(); }
  };

  function allowReplace() {
    if (view === 'editor' ? (!references.length && !annotations.length && !$('taskText').value.trim()) : !revision) return Promise.resolve(true);
    const dialog = $('replaceDialog');
    if (dialog.open) return Promise.resolve(false);
    dialog.returnValue = 'cancel';
    dialog.showModal();
    return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'replace'), { once: true }));
  }

  async function choose(files) {
    if (busy || transmitting || !files.length) return;
    if (files.length !== 1) return notice('请一次拖入一张商品图。', true);
    const generation = ++change;
    try {
      const next = await localPhoto(files[0]);
      if (view === 'empty') await saving;
      if (generation !== change || !(await allowReplace()) || generation !== change) return;
      editPhoto(next);
      changed();
    } catch (error) {
      if (generation === change) notice(error.message, true);
    }
  }

  function fileInput(id, select) {
    const field = $(id);
    field.addEventListener('change', () => {
      const files = [...field.files];
      field.value = '';
      void select(files);
    });
    return () => field.click();
  }

  const chooseFile = fileInput('upload', choose);
  $('drop').onclick = chooseFile;
  $('newImage').onclick = async () => {
    if (view === 'editor' && embedded) {
      // Focus the drop target now so an immediate paste works even during a slow save.
      if ($('saveStatus').hasAttribute('data-error')) changed();
      const pending = flushDraft();
      show('empty');
      $('drop').focus({ preventScroll: true });
      await pending;
      if ($('saveStatus').hasAttribute('data-error')) {
        ++change;
        show('editor');
        saveLabel('未保存 · 重试', true);
        notice('草稿未保存，已保留当前图片和批注。请点击左上角重试。', true);
        return;
      }
    } else ++change;
    if (record) rememberRequests(record);
    showEmptyCanvas();
  };

  // Keep only explicit instructions from this conversation. A new photo always starts blank.
  const sentJob = job => ['submitted', 'processing', 'complete'].includes(job.status);
  function rememberRequests(job) {
    if (!job || !sentJob(job)) return;
    const entries = [{ name: '上次整图或共用要求', text: job.instruction?.trim() }];
    job.annotations.forEach((item, index) => {
      if (!isProtected(item)) entries.push({ name: '上次第 ' + (index + 1) + ' 处', text: item.text.trim() });
    });
    previousRequests = entries.filter((entry, i) => entry.text && entries.findIndex(other => other.text === entry.text) === i);
    $('reusePrompt').title = previousRequests.length === 1 ? '仅填入文字：' + previousRequests[0].text : '选择上次的一条要求';
  }

  function showEmptyCanvas() {
    slot = randomId();
    revision = '';
    storedPhoto = undefined;
    draftId = undefined;
    photo = undefined;
    references = [];
    annotations = [];
    selected = null;
    record = undefined;
    recordImages = {};
    followDraft = null;
    $('taskText').value = $('noteText').value = $('followText').value = '';
    $('photo').removeAttribute('src');
    renderReference();
    show('empty');
    notice();
    window.scrollTo(0, 0);
    $('drop').focus({ preventScroll: true });
  }

  const moreMenu = $('moreMenu');
  $('replace').onclick = () => { moreMenu.hidePopover(); chooseFile(); };
  moreMenu.addEventListener('beforetoggle', event => {
    if (event.newState !== 'open') return;
    const button = $('moreButton').getBoundingClientRect();
    const upwards = button.bottom + 160 > innerHeight;
    moreMenu.style.top = upwards ? 'auto' : button.bottom + 5 + 'px';
    moreMenu.style.bottom = upwards ? innerHeight - button.top + 5 + 'px' : 'auto';
    moreMenu.style.right = Math.max(10, innerWidth - button.right) + 'px';
    moreMenu.style.left = 'auto';
    moreMenu.style.bottom = 'auto';
  });
  async function stageReferences(list) {
    const refs = [];
    for (const ref of list) {
      const { name, purpose } = ref;
      if (ref.from) {
        refs.push({ name, purpose, from:ref.from, index:ref.index });
      } else {
        if (!ref.token) {
          const result = await callTool('product_image_reference', { action:'save', image:encoded(ref.url) }, 45000);
          ref.token = result.structuredContent?.token;
          if (!ref.token) throw new Error('参考图未保存，请重试。');
        }
        refs.push({ name, purpose, token:ref.token });
      }
    }
    return refs;
  }

  const referenceDialog = $('referenceDialog');
  let editingRef;
  function referenceError(text = '') {
    if (!referenceDialog.open) return notice(text, !!text);
    $('refError').hidden = !text;
    $('refError').textContent = text;
  }

  function addReferences(files, replace) {
    if (view !== 'editor' || busy || !files.length) return;
    const generation = change;
    ++pendingReferences;
    controls();
    referenceQueue = referenceQueue.then(async () => {
      if (generation !== change || view !== 'editor') return;
      if (!replace && references.length + files.length > maxReferences) throw new Error('每单最多 4 张参考图，请减少数量后再添加。');
      if (replace && files.length !== 1) throw new Error('请一次更换一张参考图。');
      const next = [];
      for (const file of files) next.push({ ...await localPhoto(file, maxReferencePixels), purpose:'' });
      if (generation !== change || view !== 'editor') return;
      if (replace) {
        const index = references.indexOf(replace);
        if (index < 0) return;
        next[0].purpose = replace.purpose;
        references[index] = next[0];
        if (editingRef === replace && referenceDialog.open) openReference(next[0], index, true);
      } else {
        references.push(...next);
      }
      changed();
      renderReference();
      referenceError();
    }).catch(error => {
      if (generation === change) referenceError(error.message);
    }).finally(() => {
      --pendingReferences;
      controls();
    });
  }

  $('addReference').onclick = fileInput('referenceUpload', files => addReferences(files));
  $('replaceReference').onclick = fileInput('replaceReferenceUpload', files => addReferences(files, editingRef));
  $('removeReference').onclick = () => {
    const index = references.indexOf(editingRef);
    if (index < 0 || busy) return;
    references.splice(index, 1);
    referenceDialog.close();
    changed();
    renderReference();
  };
  $('referencePurpose').oninput = () => {
    if (!editingRef || busy) return;
    editingRef.purpose = $('referencePurpose').value;
    changed(220);
    renderReference();
  };
  for (const button of $('purposeChoices').children) button.onclick = () => {
    $('referencePurpose').value = button.textContent;
    $('referencePurpose').oninput();
    $('referencePurpose').focus();
  };
  referenceDialog.onclose = () => {
    editingRef = undefined;
    $('referencePreview').removeAttribute('src');
    void flushDraft();
  };

  function openReference(ref, index, editable) {
    editingRef = editable ? ref : undefined;
    $('refTitle').textContent = '参考图 ' + (index + 1);
    $('refImageName').textContent = ref.name;
    $('referencePreview').src = ref.url;
    $('referencePurpose').value = ref.purpose;
    $('referencePurpose').readOnly = !editable;
    $('referencePurpose').placeholder = editable ? '例如，只参考杯盖的纹理' : '按本单说明参考';
    $('referenceActions').hidden = $('purposeChoices').hidden = !editable;
    $('refError').hidden = true;
    if (!referenceDialog.open) referenceDialog.showModal();
    if (editable) $('referencePurpose').focus();
  }

  function renderReference(list = references, editable = true) {
    const container = editable ? $('referenceCard') : $('runRefList');
    if (editable) {
      $('referenceLabel').textContent = list.length ? '参考图 ' + list.length + '/4' : '参考图';
      $('addReference').disabled = busy || list.length >= maxReferences;
    } else $('runRef').hidden = !list.length;
    container.hidden = !list.length;
    container.replaceChildren(...list.map((ref, index) => {
      const card = document.createElement('button');
      card.type = 'button';
      card.dataset.ref = index;
      card.title = '参考图 ' + (index + 1) + ' · ' + (ref.purpose || ref.name);
      card.setAttribute('aria-label', card.title);
      const image = document.createElement('img');
      image.src = ref.url;
      image.alt = '';
      image.draggable = false;
      const text = document.createElement('span');
      text.textContent = (index + 1) + ' ' + (ref.purpose || (editable ? '用途' : '参考'));
      card.onclick = () => openReference(ref, index, editable);
      card.append(image);
      if (!editable) {
        card.append(text);
        return card;
      }
      card.dataset.number = index + 1;
      const chip = document.createElement('div');
      chip.className = 'ref-chip';
      const usage = document.createElement('select');
      usage.setAttribute('aria-label', '参考图 ' + (index + 1) + ' 的用途');
      usage.add(new Option('用途', ''));
      for (const choice of $('purposeChoices').children) usage.add(new Option(choice.textContent, choice.textContent));
      const custom = new Option('自定义…');
      if (ref.purpose && !Array.from(usage.options).some(o => o.value === ref.purpose)) {
        usage.add(new Option(ref.purpose, ref.purpose));
      }
      usage.add(custom);
      usage.value = ref.purpose || '';
      usage.title = ref.purpose || '选择参考用途';
      usage.onchange = () => {
        if (busy || references[index] !== ref) return;
        if (usage.selectedOptions[0] === custom) {
          usage.value = ref.purpose || '';
          return openReference(ref, index, true);
        }
        ref.purpose = usage.value;
        usage.title = ref.purpose || '选择参考用途';
        card.title = '参考图 ' + (index + 1) + ' · ' + (ref.purpose || ref.name);
        card.setAttribute('aria-label', card.title);
        changed();
      };
      chip.append(card, usage);
      return chip;
    }));
  }

  const filesDragged = event => event.dataTransfer?.types.includes('Files');
  window.addEventListener('dragover', event => {
    if (!filesDragged(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = busy ? 'none' : 'copy';
    document.body.toggleAttribute('data-drag', !busy);
  });
  window.addEventListener('dragleave', event => {
    if (!event.relatedTarget) document.body.removeAttribute('data-drag');
  });
  window.addEventListener('drop', event => {
    if (!filesDragged(event)) return;
    event.preventDefault();
    document.body.removeAttribute('data-drag');
    void choose([...event.dataTransfer.files]);
  });
  window.addEventListener('paste', event => {
    if (event.target.closest?.('dialog') && !referenceDialog.open) return;
    const data = event.clipboardData;
    const files = [...(data?.files ?? [])].filter(file => !file.type || file.type.startsWith('image/'));
    if (!files.length) {
      for (const item of data?.items ?? []) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
    }
    if (!files.length) {
      if (view === 'editor' && (/^https?:\/\/\S+$/i.test(data?.getData('text/plain').trim()) ||
          data?.getData('text/uri-list') || /<img\b/i.test(data?.getData('text/html')))) {
        if (!event.target.closest?.('textarea,input')) event.preventDefault();
        referenceError('请复制图片本身或粘贴截图，不能用网页链接添加参考图。');
      }
      return;
    }
    event.preventDefault();
    if (view === 'editor' && photo) addReferences(files, editingRef);
    else if (view === 'empty') void choose(files);
    else if (view === 'run') notice('请先点「修改原批注」或「重新框选」，再粘贴参考图。');
  });

  function editPhoto(next, items = [], extras = [], instruction = '') {
    ++change;
    photo = next;
    references = extras;
    annotations = items.length === 1 && wholeImage(items[0]) && !items[0].text.trim() && instruction ? [] : structuredClone(items);
    $('taskText').value = instruction;
    selected = null;
    gesture = undefined;
    pan = undefined;
    adjustment = undefined;
    pinch = undefined;
    touchTransform = false;
    touches.clear();
    noteEditing = false;
    draftId = undefined;
    undoStack.length = redoStack.length = 0;
    $('summaryToggle').setAttribute('aria-expanded', 'false');
    $('fineTune').setAttribute('aria-expanded', 'false');
    $('photo').src = photo.url;
    zoom = 1;
    selectTool('rectangle');
    show('editor');
    sizeImage();
    viewport.scrollTo(0, 0);
    renderReference();
    renderNotes();
    window.scrollTo(0, 0);
    notice();
  }

  // Use the original photo for the loupe, independent of the scaled overlay.
  const lens = $('lens');
  function magnify(event, item) {
    if (item?.tool !== 'rectangle' || !$('photo').naturalWidth || touchTransform) return;
    const stage = viewport.getBoundingClientRect();
    const box = canvas.getBoundingClientRect();
    const size = Math.min(132, stage.width * .34, stage.height * .52);
    const scale = lens.width / size, mag = 2.6;
    let [u,v] = imagePoint(event);
    if (adjustment?.frame && grips[adjustment.index]) [u,v] = cornerOf(frameOf(item), grips[adjustment.index]);
    const tx = box.left + u * box.width, ty = box.top + v * box.height;
    const left = tx < stage.left + stage.width/2 ? stage.right - size - 10 : stage.left + 10;
    const top = clamp(ty - size/2, Math.max(4,stage.top + 8), Math.min(innerHeight,stage.bottom) - size - 8);
    Object.assign(lens.style,{left:left+'px',top:top+'px',width:size+'px',height:size+'px'});
    lens.hidden = false;
    const ctx = lens.getContext('2d');
    ctx.setTransform(scale,0,0,scale,lens.width/2,lens.height/2);
    ctx.clearRect(-size/2,-size/2,size,size);
    ctx.drawImage($('photo'),-u*box.width*mag,-v*box.height*mag,box.width*mag,box.height*mag);
    ctx.save();
    ctx.scale(mag,mag);
    ctx.translate(-u*box.width,-v*box.height);
    const f = frameOf(item);
    ctx.translate(f.cx * box.width/photo.width, f.cy * box.height/photo.height);
    ctx.rotate(f.angle*Math.PI/180);
    ctx.strokeStyle = isProtected(item) ? '#f29526' : '#0acb98';
    ctx.lineWidth = 1.4/mag;
    const w = f.w*box.width/photo.width, h = f.h*box.height/photo.height;
    ctx.strokeRect(-w,-h,2*w,2*h);
    ctx.restore();
    ctx.beginPath();
    for (const [x,y] of [[1,0],[-1,0],[0,1],[0,-1]]) {
      ctx.moveTo(x*4,y*4);
      ctx.lineTo(x*14,y*14);
    }
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'white';
    ctx.stroke();
    ctx.lineWidth = 1.3;
    ctx.strokeStyle = '#152d28';
    ctx.stroke();
  }
  const hideLens = () => { lens.hidden = true; };
  for (const type of ['pointerup','lostpointercapture','pointercancel']) viewport.addEventListener(type, hideLens, true);
  function peek(on) {
    viewport.toggleAttribute('data-clean',on);
    if (on) hideLens();
  }
  $('peek').onpointerdown = event => {
    if (event.button) return;
    event.preventDefault();
    $('peek').setPointerCapture(event.pointerId);
    peek(true);
  };
  $('peek').onpointerup = $('peek').onlostpointercapture = $('peek').onpointercancel = $('peek').onblur = () => peek(false);
  $('peek').onkeydown = event => {
    if (['Space','Enter'].includes(event.code)) { event.preventDefault(); peek(true); }
  };
  $('peek').onkeyup = () => peek(false);

  function atViewport(event) {
    const image = $('sheet').getBoundingClientRect();
    const box = viewport.getBoundingClientRect();
    const x = event?.clientX ?? box.left + viewport.clientWidth / 2;
    const y = event?.clientY ?? box.top + viewport.clientHeight / 2;
    return { x, y, u: image.width ? clamp((x - image.left) / image.width, 0, 1) : .5,
      v: image.height ? clamp((y - image.top) / image.height, 0, 1) : .5 };
  }

  function sizeImage(pointer, afterPointer = pointer) {
    if (view !== 'editor' || !photo || !viewport.clientWidth) return;
    const before = atViewport(pointer);
    const fit = Math.min(1, viewport.clientWidth / photo.width, viewport.clientHeight / photo.height);
    const width = Math.max(1, Math.floor(photo.width * fit * zoom));
    $('sheet').style.width = width + 'px';
    $('sheet').style.aspectRatio = photo.width + ' / ' + photo.height;
    const after = $('sheet').getBoundingClientRect();
    viewport.scrollLeft += after.left + before.u * after.width - (afterPointer?.clientX ?? before.x);
    viewport.scrollTop += after.top + before.v * after.height - (afterPointer?.clientY ?? before.y);
    const resolution = Math.min(1, (devicePixelRatio || 1) * width / photo.width, 1800 / Math.max(photo.width, photo.height));
    const rasterWidth = Math.max(1, Math.round(photo.width * resolution));
    const rasterHeight = Math.max(1, Math.round(photo.height * resolution));
    if (canvas.width !== rasterWidth || canvas.height !== rasterHeight) {
      canvas.width = rasterWidth;
      canvas.height = rasterHeight;
    }
    $('zoom').value = Math.round(zoom * 100) + '%';
    $('zoomOut').disabled = zoom <= 1;
    $('zoomIn').disabled = zoom >= 12;
    if (annotations[selected]) placeHandles(annotations[selected]);
    positionMarkers();
    syncSize();
    drawOverlay();
    placeNotePanel();
  }

  function scale(factor, event) {
    if (gesture || adjustment || touchTransform || pan) return;
    zoom = clamp(zoom * factor, 1, 12);
    sizeImage(event);
    changed(180);
  }

  $('zoomIn').onclick = () => scale(1.35);
  $('zoomOut').onclick = () => scale(1 / 1.35);
  $('fit').onclick = () => scale(1 / zoom);
  viewport.addEventListener('wheel', event => {
    if (!(event.ctrlKey || event.metaKey)) {
      if (zoom > 1 || gesture || adjustment) event.preventDefault();
      return;
    }
    event.preventDefault();
    const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
    scale(Math.exp(-clamp(delta, -100, 100) / 280), event);
  }, { passive: false });
  new ResizeObserver(() => sizeImage()).observe(viewport);

  // Keep the two opposite corners in the original coordinate format. Rotate in
  // image pixels, since normalized x and y have different scales on a non-square photo.
  function turn(x, y, degrees) {
    const radians = degrees * Math.PI / 180;
    const c = Math.cos(radians), s = Math.sin(radians);
    return [x * c - y * s, x * s + y * c];
  }

  function frameOf({ points, angle = 0 }) {
    const [[x, y], [u, v]] = points;
    const [w, h] = turn((u - x) * photo.width / 2, (v - y) * photo.height / 2, -angle);
    return { cx: (u + x) * photo.width / 2, cy: (v + y) * photo.height / 2, w: Math.abs(w), h: Math.abs(h), angle };
  }

  const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
  const grips = [...corners, null, [0, -1], [1, 0], [0, 1], [-1, 0]];
  function cornerOf({ cx, cy, w, h, angle }, [a, b]) {
    const [dx, dy] = turn(a * w, b * h, angle);
    return [(cx + dx) / photo.width, (cy + dy) / photo.height];
  }

  function setFrame(item, frame) {
    const { w, h, angle } = frame;
    const [x, y] = turn(w, 0, angle);
    const [u, v] = turn(0, h, angle);
    const rx = Math.abs(x) + Math.abs(u), ry = Math.abs(y) + Math.abs(v);
    if (rx > photo.width / 2 + 1e-6 || ry > photo.height / 2 + 1e-6) return false;
    frame.cx = clamp(frame.cx, rx, photo.width - rx);
    frame.cy = clamp(frame.cy, ry, photo.height - ry);
    item.points = [corners[0], corners[2]].map(sign => cornerOf(frame, sign).map(n => clamp(n, 0, 1)));
    item.angle = angle;
    return true;
  }

  function rectanglePath(target, item) {
    const { width, height } = target.canvas;
    const [[x, y], [u, v]] = item.points;
    const angle = item.angle || 0;
    const [w, h] = turn((u - x) * width / 2, (v - y) * height / 2, -angle);
    target.beginPath();
    corners.forEach(([a, b], i) => {
      const [dx, dy] = turn(a * Math.abs(w), b * Math.abs(h), angle);
      target[i ? 'lineTo' : 'moveTo']((x + u) * width / 2 + dx, (y + v) * height / 2 + dy);
    });
    target.closePath();
  }

  // Composite each selection separately. A cutout must never erase a neighbouring annotation.
  const brushLayer = document.createElement('canvas');
  function drawRegion(target, region, live, active = false) {
    if (region.tool !== 'brush') return drawShape(target, region);
    const { width, height } = target.canvas;
    if (brushLayer.width !== width) brushLayer.width = width;
    if (brushLayer.height !== height) brushLayer.height = height;
    const layer = brushLayer.getContext('2d');
    layer.clearRect(0, 0, width, height);
    const overlay = target.canvas === canvas || target.canvas === $('runCanvas');
    layer.strokeStyle = layer.fillStyle = overlay ? '#08c994' : '#fff';
    const stroke = line => {
      layer.globalCompositeOperation = line.erase ? 'destination-out' : 'source-over';
      drawShape(layer, line);
    };
    stroke(region);
    region.strokes?.forEach(stroke);
    if (live) stroke(live);
    if (!overlay && region.strokes?.some(line => line.erase)) {
      const pixels = layer.getImageData(0, 0, width, height).data;
      if (!new Uint32Array(pixels.buffer).some(pixel => pixel !== 0)) throw new Error('第 ' + (annotations.indexOf(region) + 1) + ' 处已擦空，请补涂或删除这一处。');
    }
    target.save();
    if (overlay) target.globalAlpha = active ? .43 : .28;
    target.drawImage(brushLayer, 0, 0);
    target.restore();
  }

  function drawShape(target, region) {
    if (region.tool === 'rectangle') {
      rectanglePath(target, region);
      target.fill();
      return;
    }
    const { width, height } = target.canvas;
    const points = region.points.map(([x, y]) => [x * width, y * height]);
    const [first, end] = points;
    const size = region.diameter * width;
    const center = region.tool === 'arrow' ? end : first;
    if (region.tool !== 'arrow' && end) {
      target.beginPath();
      target.moveTo(...first);
      for (const point of points.slice(1)) target.lineTo(...point);
      target.lineCap = target.lineJoin = 'round';
      target.lineWidth = size;
      target.stroke();
    }
    target.beginPath();
    target.arc(...center, size / 2, 0, 2 * Math.PI);
    target.fill();
  }

  function drawArrow(region, context) {
    const canvas = context.canvas;
    if (region.tool !== 'arrow') return;
    const [[x, y], [tipX, tipY]] = region.points.map(([u, v]) => [u * canvas.width, v * canvas.height]);
    const length = Math.hypot(tipX - x, tipY - y);
    if (!length) return;
    const stroke = Math.max(2, 2 * canvas.width / Math.max(1, canvas.clientWidth));
    const head = Math.min(length / 2, stroke * 6);
    const angle = Math.atan2(tipY - y, tipX - x);
    context.beginPath();
    context.moveTo(x, y);
    context.lineTo(tipX, tipY);
    for (const side of [-.48, .48]) {
      context.moveTo(tipX, tipY);
      context.lineTo(tipX - head * Math.cos(angle + side), tipY - head * Math.sin(angle + side));
    }
    context.strokeStyle = '#fff';
    context.lineWidth = stroke * 2;
    context.lineCap = context.lineJoin = 'round';
    context.stroke();
    context.strokeStyle = '#135dcc';
    context.lineWidth = stroke;
    context.stroke();
  }

  function drawOverlay() {
    if (view !== 'editor') return;
    const items = gesture && gesture.appendTo == null ? [...annotations, gesture] : annotations;
    paintRegions(context, items, highlighted ?? selected, gesture);
  }

  function paintRegions(context, items, active, gesture) {
    const canvas = context.canvas;
    context.clearRect(0, 0, canvas.width, canvas.height);
    items.forEach((item, index) => {
      const activeItem = index === active || item === gesture;
      context.strokeStyle = context.fillStyle = isProtected(item) ? '#f39a2730'
        : item.tool === 'rectangle' ? (activeItem ? '#08c99424' : '#0ebd9112')
        : activeItem ? '#08c9946e' : '#0ebd9148';
      if (wholeImage(item)) {
        context.strokeStyle = '#079c72';
        context.lineWidth = 4;
        context.strokeRect(2, 2, canvas.width - 4, canvas.height - 4);
      } else {
        drawRegion(context, item, gesture?.appendTo === index ? gesture : undefined, index === active || item === gesture);
        if (item.tool === 'rectangle') {
          context.save();
          const unit = canvas.width / Math.max(1, canvas.clientWidth);
          if (isProtected(item)) context.setLineDash([5*unit,3*unit]);
          context.strokeStyle = '#ffffffcf';
          context.lineWidth = (activeItem ? 3 : 2.3)*unit;
          context.stroke();
          context.strokeStyle = isProtected(item) ? '#ac5007' : '#08775b';
          context.lineWidth = (activeItem ? 1.7 : 1.1)*unit;
          context.stroke();
          context.restore();
        }
      }
    });
    items.forEach(item => drawArrow(item, context));
  }

  function redrawSoon() {
    if (nextFrame) return;
    nextFrame = requestAnimationFrame(() => {
      nextFrame = undefined;
      drawOverlay();
    });
  }

  function imagePoint(event) {
    const box = canvas.getBoundingClientRect();
    const unit = n => Math.round(clamp(n, 0, 1) * 1e6) / 1e6;
    return [unit((event.clientX - box.left) / box.width), unit((event.clientY - box.top) / box.height)];
  }

  function anchor(item) {
    const [first, last] = item.points;
    if (item.tool === 'rectangle' && !item.angle) return [Math.min(first[0], last[0]), Math.min(first[1], last[1])];
    return first;
  }

  function setPan() {
    viewport.toggleAttribute('data-pan', holdingSpace || drawingTool === 'pan');
  }

  // Reuse the same controls across sizes, without covering the photo.
  const compactTools = matchMedia('(max-width: 539px)');
  const contextBar = document.createElement('div');
  contextBar.id = 'contextBar';
  $('composer').before(contextBar);
  const editActions = $('moreButton').parentElement;
  function dockTools() {
    if (compactTools.matches) {
      $('editTools').prepend($('toolGroup'));
      $('peek').after(editActions);
    } else {
      $('editBoard').prepend($('toolGroup'));
      $('editTools').prepend(editActions);
    }
    if (narrow.matches) contextBar.append($('hint'), $('canvasSize'));
    else $('peek').after($('hint'), $('canvasSize'));
  }
  compactTools.addEventListener('change', dockTools);
  narrow.addEventListener('change', dockTools);
  dockTools();

  function selectTool(tool) {
    if ((tool === 'erase' || tool === 'moveBrush') && annotations[selected]?.tool !== 'brush') tool = 'brush';
    drawingTool = tool;
    viewport.toggleAttribute('data-protecting', tool === 'protect');
    viewport.toggleAttribute('data-erase', tool === 'erase');
    viewport.toggleAttribute('data-brush', tool === 'brush');
    $('moveBrush').textContent = tool === 'moveBrush' ? '继续涂选' : '移动选区';
    $('moveBrush').setAttribute('aria-pressed', String(tool === 'moveBrush'));
    for (const button of tools) button.setAttribute('aria-pressed', String(button.dataset.tool === tool));
    $('brushTip').hidden = true;
    canvas.removeAttribute('data-move');
    $('sizeField').hidden = !Object.hasOwn(drawingSizes, tool);
    setPan();
    syncSize();
  }
  for (const button of tools) button.onclick = event => {
    selectTool(button.dataset.tool);
    if (event.detail) viewport.focus({ preventScroll: true });
  };

  function syncSize() {
    const item = annotations[selected];
    const relevant = item && (item.tool === drawingTool || (item.tool === 'point' && drawingTool === 'arrow'));
    let hint = hints[drawingTool];
    if (drawingTool === 'pan' && zoom === 1) hint = '先点 ＋ 放大，再按住拖动画布。';
    if (relevant && drawingTool === 'rectangle' && !wholeImage(item)) hint = '拖框移动 · 拉边缩放 · 旋转';
    $('hint').textContent = hint;
    $('hint').title = hint;
    $('sizeLabel').textContent = drawingTool === 'brush' ? '笔刷大小' : drawingTool === 'erase' ? '橡皮大小' : relevant ? '选中范围' : '范围';
    if ($('sizeField').hidden) return;
    $('size').value = relevant && drawingTool === 'arrow' ? clamp(Math.round(item.diameter * $('sheet').clientWidth), 6, 120) : drawingSizes[drawingTool];
  }

  $('size').oninput = () => {
    const item = annotations[selected];
    drawingSizes[drawingTool] = Number($('size').value);
    if (drawingTool !== 'arrow') return;
    if (!item || (item.tool !== drawingTool && !(item.tool === 'point' && drawingTool === 'arrow'))) return;
    if (resizingNote !== item) {
      remember();
      resizingNote = item;
    }
    item.diameter = Math.min(1, Number($('size').value) / $('sheet').clientWidth);
    changed();
    paintMarkers();
    positionMarkers();
    drawOverlay();
  };
  $('size').onchange = () => { resizingNote = undefined; changed(100); };

  function remember(snapshot = annotations) {
    undoStack.push(structuredClone(snapshot));
    if (undoStack.length > 40) undoStack.shift();
    redoStack.length = 0;
    changed();
    controls();
  }

  function undoOrRedo(from, to) {
    if (busy || gesture || adjustment || touchTransform || !from.length || view !== 'editor') return;
    const previousLength = annotations.length;
    to.push(structuredClone(annotations));
    annotations = from.pop();
    if (annotations.length !== previousLength || !annotations[selected]) selected = null;
    noteEditing = false;
    changed();
    renderNotes();
  }
  $('undo').onclick = () => undoOrRedo(undoStack, redoStack);
  $('redo').onclick = () => undoOrRedo(redoStack, undoStack);

  function wholeImage(item) {
    if (item.tool !== 'rectangle' || item.angle) return false;
    const [[x, y], [u, v]] = item.points;
    return Math.min(x, u) === 0 && Math.max(x, u) === 1 && Math.min(y, v) === 0 && Math.max(y, v) === 1;
  }

  function addNote(item, focus = true) {
    if (annotations.length >= maxNotes) return notice('每单最多 8 处批注。', true);
    if (wholeImage(item) && isProtected(item)) return notice('请缩小保护范围，留出可修改的位置。');
    if (annotations.some(wholeImage) || (wholeImage(item) && annotations.length)) return notice('整图和局部请分开提交。', true);
    remember();
    annotations.push({ ...item, text: '' });
    notice();
    openNote(annotations.length - 1, false, focus && !isProtected(item));
  }

  $('whole').onclick = event => {
    moreMenu.hidePopover();
    addNote({ tool: 'rectangle', points: [[0, 0], [1, 1]] }, event.pointerType !== 'touch');
  };

  function placeMarker(marker, item, occupied, sheet = $('sheet')) {
    let [u, v] = anchor(item);
    let offset = u < .08 ? 25 : -25;
    if (item.tool === 'point') {
      const [x] = item.points[0];
      const direction = x < .74 ? 1 : -1;
      u = x + direction * item.diameter / 2;
      offset = direction * 15;
    }
    const width = sheet.clientWidth, height = sheet.clientHeight;
    const x0 = u * width + offset, y0 = v * height;
    const fits = (x, y) => !occupied.some(([a, b]) => Math.hypot(x - a, y - b) < 23);
    // Place colliding numbers near the same anchor without covering a resize handle.
    let x, y;
    search: for (const dx of [0, -25, 25]) {
      for (const dy of [0, -25, 25, -50, 50, -75, 75, -100, 100]) {
        x = clamp(x0 + dx, 11, width - 11);
        y = clamp(y0 + dy, 11, height - 11);
        if (fits(x, y)) break search;
      }
    }
    occupied.push([x, y]);
    marker.style.left = x + 'px';
    marker.style.top = y + 'px';
  }

  function positionMarkers() {
    const occupied = [...$('targetHandles').children].filter(h => !h.hidden).map(h => [h.offsetLeft, h.offsetTop]);
    for (const [i, marker] of [...$('markers').children].entries()) {
      if (annotations[i]) placeMarker(marker, annotations[i], occupied);
    }
  }

  function paintMarkers() {
    const markers = $('markers');
    markers.replaceChildren();
    annotations.forEach((item, index) => {
      const marker = document.createElement('button');
      marker.type = 'button';
      marker.className = 'marker';
      marker.textContent = String(index + 1);
      marker.toggleAttribute('data-protect', isProtected(item));
      marker.setAttribute('aria-label', (isProtected(item) ? '保护区 ' : '批注 ') + (index + 1));
      marker.setAttribute('aria-pressed', String(selected === index));
      marker.onclick = event => openNote(index, false, event.pointerType !== 'touch');
      markers.append(marker);
    });
  }

  const handleNames = {
    rectangle: ['调整左上角', '调整右上角', '调整右下角', '调整左下角', '拖动旋转，按住 Shift 每次转 15°', '调整上边', '调整右边', '调整下边', '调整左边'],
    arrow: ['移动箭尾', '移动箭尖'],
    point: ['移动选区中心'],
    brush: ['移动涂选范围'],
  };

  function placeHandles(item) {
    const frame = item.tool === 'rectangle' ? frameOf(item) : null;
    if (frame) {
      $('angle').value = frame.angle;
      $('degrees').value = frame.angle + '°';
    }
    for (const handle of $('targetHandles').children) {
      const index = Number(handle.dataset.point);
      let x, y;
      if (!frame) [x, y] = item.points[index];
      else if (index === 4) {
        const width = $('sheet').clientWidth;
        const offset = { ...frame, h: frame.h + 29 * photo.width / width };
        [x, y] = cornerOf(offset, [0, -1]);
        const flip = Math.min(x, 1 - x, y * photo.height / photo.width, (1 - y) * photo.height / photo.width) * width < 12;
        if (flip) [x, y] = cornerOf(offset, [0, 1]);
        handle.hidden = x < 0 || x > 1 || y < 0 || y > 1;
        handle.style.setProperty('--turn', (frame.angle + (flip ? 180 : 0)) + 'deg');
      } else {
        [x, y] = cornerOf(frame, grips[index]);
        const edge = index > 4;
        if (edge) {
          handle.hidden = 2 * (index % 2 ? frame.w : frame.h) * $('sheet').clientWidth / photo.width < 54;
          handle.style.setProperty('--edge', (frame.angle + (index % 2 ? 0 : 90)) + 'deg');
        }
        handle.style.cursor = ['nwse', 'ns', 'nesw', 'ew'][(Math.round(frame.angle / 45) + index * 2 + (edge ? 3 : 4)) % 4] + '-resize';
      }
      handle.style.left = 'clamp(4px,' + x * 100 + '%,calc(100% - 4px))';
      handle.style.top = 'clamp(4px,' + y * 100 + '%,calc(100% - 4px))';
    }
  }

  function refreshSelection(item) {
    placeHandles(item);
    positionMarkers();
    placeNotePanel();
    redrawSoon();
  }

  function translateBrush(item, original, dx, dy) {
    let left = 1, right = 0, top = 1, bottom = 0;
    for (const line of [original, ...(original.strokes || [])]) {
      for (const [x, y] of line.points) {
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
    }
    const x = clamp(dx, -left, 1 - right), y = clamp(dy, -top, 1 - bottom);
    const shift = points => points.map(([u, v]) => [clamp(u + x, 0, 1), clamp(v + y, 0, 1)]);
    item.points = shift(original.points);
    if (original.strokes) item.strokes = original.strokes.map(line => ({ ...line, points: shift(line.points) }));
  }

  function moveHandle(item, original, index, dx, dy) {
    const at = [clamp(original[index][0] + dx, 0, 1), clamp(original[index][1] + dy, 0, 1)];
    const other = original[1 - index];
    if (item.tool === 'arrow' && Math.hypot((at[0] - other[0]) * photo.width, (at[1] - other[1]) * photo.height) < 2) return item.points;
    return original.map((point, i) => i === index ? at : point);
  }

  function resizeFrame(frame, index, dx, dy) {
    const [a, b] = grips[index];
    const [u, v] = turn(dx, dy, -frame.angle);
    const w = Math.max(.5, frame.w + a * u / 2);
    const h = Math.max(.5, frame.h + b * v / 2);
    const [x, y] = turn(a * (w - frame.w), b * (h - frame.h), frame.angle);
    const next = { ...frame, cx: frame.cx + x, cy: frame.cy + y, w, h };
    // Stop at the first image edge without pulling the fixed corner along.
    let fraction = 1;
    for (const sign of corners) {
      const start = cornerOf(frame, sign);
      cornerOf(next, sign).forEach((value, axis) => {
        if (value < -1e-9 || value > 1 + 1e-9) {
          const bound = value < 0 ? 0 : 1;
          fraction = Math.min(fraction, (bound - start[axis]) / (value - start[axis]));
        }
      });
    }
    for (const key of ['cx', 'cy', 'w', 'h']) next[key] = frame[key] + Math.max(0, fraction) * (next[key] - frame[key]);
    return next;
  }

  function rotateTo(degrees) {
    const item = annotations[selected];
    if (!item || item.tool !== 'rectangle' || adjustment || busy || degrees === (item.angle || 0)) return;
    const frame = frameOf(item);
    const snapshot = resizingNote === item ? null : structuredClone(annotations);
    if (setFrame(item, { ...frame, angle: degrees })) {
      if (snapshot) remember(snapshot);
      else changed(100);
      resizingNote = item;
    } else notice('旋转后会超出图片，请先缩小选框。');
    refreshSelection(item);
  }
  $('angle').oninput = () => rotateTo(Number($('angle').value));
  $('angle').onchange = () => { resizingNote = undefined; };
  $('resetAngle').onclick = () => { rotateTo(0); resizingNote = undefined; };

  function hitRectangle(event) {
    if (drawingTool !== 'rectangle' || event.altKey) return -1;
    const [u, v] = imagePoint(event);
    const hits = item => {
      if (item.tool !== 'rectangle' || wholeImage(item)) return false;
      const { cx, cy, w, h, angle } = frameOf(item);
      const [x, y] = turn(u * photo.width - cx, v * photo.height - cy, -angle);
      return Math.abs(x) <= w && Math.abs(y) <= h;
    };
    return selected !== null && hits(annotations[selected]) ? selected : annotations.findLastIndex(hits);
  }

  function beginHandle(event, item, index) {
    if (busy || event.button !== 0 || touchTransform || adjustment || gesture || pan) return;
    event.preventDefault();
    // Keep a live text selection while dragging the same annotation with a mouse.
    const input = $('noteText');
    const caret = event.pointerType !== 'touch' && document.activeElement === input && item === annotations[selected]
      ? [input.selectionStart, input.selectionEnd, input.selectionDirection] : null;
    if (!caret) viewport.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    adjustment = { id: event.pointerId, x: event.clientX, y: event.clientY, item, index, caret,
      snapshot: structuredClone(annotations), frame: item.tool === 'rectangle' ? frameOf(item) : null };
    controls();
  }

  function dragHandle(event) {
    if (adjustment?.id !== event.pointerId) return;
    const { x, y, item, index, frame, snapshot } = adjustment;
    if (!adjustment.moved && event.clientX === x && event.clientY === y) return;
    adjustment.moved = true;
    const box = canvas.getBoundingClientRect();
    const dx = (event.clientX - x) / box.width, dy = (event.clientY - y) / box.height;
    if (item.tool === 'brush') {
      translateBrush(item, snapshot[selected], dx, dy);
    } else if (!frame) {
      item.points = moveHandle(item, snapshot[selected].points, index, dx, dy);
    } else if (index === -1) {
      setFrame(item, { ...frame, cx: frame.cx + dx * photo.width, cy: frame.cy + dy * photo.height });
    } else if (index === 4) {
      const bearing = (px, py) => Math.atan2(py - box.top - frame.cy * box.height / photo.height,
        px - box.left - frame.cx * box.width / photo.width);
      const delta = (bearing(event.clientX, event.clientY) - bearing(x, y)) * 180 / Math.PI;
      const step = event.shiftKey ? 15 : 1;
      const angle = Math.round((frame.angle + delta) / step) * step;
      setFrame(item, { ...frame, angle: (angle + 540) % 360 - 180 });
    } else {
      setFrame(item, resizeFrame(frame, index, dx * photo.width, dy * photo.height));
    }
    refreshSelection(item);
    if (frame && index !== 4 && event.type === 'pointermove') magnify(event,item);
  }

  function finishHandle(cancel = false) {
    hideLens();
    if (!adjustment) return;
    const { item, snapshot, caret, moved } = adjustment;
    adjustment = undefined;
    const original = snapshot[selected];
    if (cancel) Object.assign(item, original);
    else if ((item.angle || 0) !== (original.angle || 0) ||
      item.points.some(([x, y], i) => x !== original.points[i][0] || y !== original.points[i][1])) remember(snapshot);
    refreshSelection(annotations[selected]);
    if (caret && !moved && !cancel) viewport.focus({ preventScroll: true });
    if (caret && moved && document.hasFocus() && item === annotations[selected] && !cancel) {
      $('noteText').focus({ preventScroll: true });
      $('noteText').setSelectionRange(...caret);
    }
    controls();
  }

  viewport.addEventListener('pointermove', dragHandle);
  viewport.addEventListener('pointerup', event => {
    if (adjustment?.id !== event.pointerId) return;
    dragHandle(event);
    finishHandle();
  });
  viewport.addEventListener('lostpointercapture', event => {
    if (adjustment?.id === event.pointerId) finishHandle(true);
  });

  function nudge(event, item, index) {
    const delta = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (!delta || busy || adjustment || touchTransform || gesture || pan) return;
    event.preventDefault();
    const step = event.shiftKey ? 10 : 1;
    const dx = delta[0] * step, dy = delta[1] * step;
    const snapshot = structuredClone(annotations);
    if (item.tool === 'brush') {
      translateBrush(item, snapshot[selected], dx / photo.width, dy / photo.height);
    } else if (item.tool !== 'rectangle') {
      item.points = moveHandle(item, item.points, index, dx / photo.width, dy / photo.height);
    } else {
      const frame = frameOf(item);
      if (index === 4) frame.angle = clamp(frame.angle + dx - dy, -180, 180);
      else if (index === -1) { frame.cx += dx; frame.cy += dy; }
      if (!setFrame(item, index >= 0 && index !== 4 ? resizeFrame(frame, index, dx, dy) : frame)) return;
    }
    remember(snapshot);
    refreshSelection(item);
  }

  function paintHandles(item) {
    const handles = $('targetHandles');
    handles.replaceChildren();
    $('fineTune').hidden = item?.tool !== 'rectangle' || wholeImage(item);
    $('angleField').hidden = $('fineTune').hidden || $('fineTune').getAttribute('aria-expanded') !== 'true';
    if (!item || wholeImage(item)) return;
    handleNames[item.tool].forEach((name, index) => {
      const handle = document.createElement('button');
      handle.type = 'button';
      handle.className = index > 4 ? 'handle edge' : 'handle';
      if (index === 4) {
        handle.classList.add('rotate');
        handle.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 6.7M20 4v7h-7"/></svg>';
      }
      handle.dataset.point = index;
      handle.setAttribute('aria-label', name);
      handle.title = name;
      handle.onpointerdown = event => beginHandle(event, item, index);
      handle.onkeydown = event => nudge(event, item, index);
      handles.append(handle);
    });
    placeHandles(item);
  }

  function placeNotePanel() {
    const panel = $('notePanel');
    const item = annotations[selected];
    const docking = narrow.matches && view === 'editor' && item && !panel.hidden;
    const size = $('sizeField');
    const slot = docking ? $('noteSize') : $('canvasSize');
    if (size.parentElement !== slot) slot.append(size);
  }
  narrow.addEventListener('change', placeNotePanel);

  function noteDescription(item) {
    if (isProtected(item)) return protectionLabel;
    return item.text.trim() || ($('taskText').value.trim() ? '共用 · ' + $('taskText').value.trim() : '待填修改要求');
  }

  $('fineTune').onclick = () => {
    const expand = $('angleField').hidden;
    $('fineTune').setAttribute('aria-expanded', String(expand));
    $('angleField').hidden = !expand;
    if (expand) $('angleField').scrollIntoView({ block: 'nearest' });
  };
  $('returnNote').onclick = () => openNote(0, true);
  $('summaryToggle').onclick = () => {
    const expand = $('notes').hidden;
    $('summaryToggle').setAttribute('aria-expanded', String(expand));
    $('notes').hidden = !expand;
    if (!expand) highlight(null);
  };

  function highlight(index) {
    highlighted = index;
    Array.from($('markers').children).forEach((marker, i) => marker.toggleAttribute('data-highlight', i === index));
    redrawSoon();
  }

  function renderNotes() {
    highlighted = null;
    paintMarkers();
    const notes = $('notes');
    notes.replaceChildren();
    annotations.forEach((item, index) => {
      const entry = document.createElement('li');
      const button = document.createElement('button');
      const num = document.createElement('span');
      const description = document.createElement('span');
      button.type = 'button';
      button.setAttribute('aria-pressed', String(index === selected));
      num.className = 'num';
      num.textContent = String(index + 1);
      description.textContent = noteDescription(item);
      button.append(num, description);
      button.title = description.textContent;
      button.onmouseenter = button.onfocus = () => highlight(index);
      button.onmouseleave = button.onblur = () => highlight(null);
      button.onclick = () => openNote(index, true);
      entry.append(button);
      notes.append(entry);
    });
    const item = annotations[selected];
    const multi = annotations.length > 1;
    $('noteCount').textContent = '批注 ' + annotations.length + ' 处';
    $('summaryToggle').hidden = !multi;
    if (!multi) $('summaryToggle').setAttribute('aria-expanded', 'false');
    notes.hidden = !multi || $('summaryToggle').getAttribute('aria-expanded') !== 'true';
    $('sharedSummary').hidden = !item || !$('taskText').value.trim();
    $('sharedSummary').textContent = '共用要求 · ' + $('taskText').value.trim();
    $('taskPanel').hidden = Boolean(item);
    $('taskLabel').textContent = annotations.length ? '共用要求（选填）' : '整图要求';
    $('taskText').placeholder = annotations.length ? '所有修改处都要遵守的要求' : '写下整图要求，或按 / 选提示词';
    $('notePanel').hidden = $('noteInput').hidden = !item;
    $('sheet').toggleAttribute('data-protect', isProtected(item));
    $('toggleRole').hidden = item?.tool !== 'rectangle' || wholeImage(item);
    $('toggleRole').textContent = isProtected(item) ? '改为修改' : '设为保护';
    $('toggleRole').setAttribute('aria-pressed', String(isProtected(item)));
    $('noteText').readOnly = isProtected(item);
    $('noteText').tabIndex = isProtected(item) ? -1 : 0;
    $('reverse').hidden = item?.tool !== 'arrow';
    if (item?.tool !== 'brush' && ['erase', 'moveBrush'].includes(drawingTool)) selectTool('brush');
    $('moveBrush').hidden = item?.tool !== 'brush';
    $('doneNote').textContent = item?.tool === 'brush' ? '另起一处' : '共用要求';
    if (item) {
      $('noteLabel').textContent = wholeImage(item) ? '整图修改说明' : '区域 ' + (selected + 1) + ' 的修改说明';
      $('noteText').value = isProtected(item) ? protectionLabel : item.text;
      $('noteText').placeholder = annotations.length > 1 ? '第 ' + (selected + 1) + ' 处想怎么改？' : '这处想怎么改？';
    }
    paintHandles(item);
    positionMarkers();
    syncSize();
    placeNotePanel();
    controls();
    drawOverlay();
  }

  function openNote(index, center = false, focus = true) {
    if (busy) return;
    if (selected !== index) $('fineTune').setAttribute('aria-expanded', 'false');
    selected = index;
    const item = annotations[index];
    noteEditing = false;
    resizingNote = undefined;
    if (item) {
      const tool = { rectangle: 'rectangle', point: 'arrow', arrow: 'arrow', brush: 'brush' }[item.tool];
      if (tool) selectTool(tool);
      if (center) {
        const [u, v] = anchor(item);
        const { x, y } = atViewport();
        const box = $('sheet').getBoundingClientRect();
        viewport.scrollLeft += box.left + u * box.width - x;
        viewport.scrollTop += box.top + v * box.height - y;
      }
    }
    renderNotes();
    if (item && focus && !isProtected(item)) {
      $('noteText').focus({ preventScroll: true });
      if (narrow.matches) $('noteText').scrollIntoView({ block: 'nearest' });
    }
  }

  $('toggleRole').onclick = () => {
    const item = annotations[selected];
    if (item?.tool !== 'rectangle' || wholeImage(item)) return;
    remember();
    if (isProtected(item)) delete item.role;
    else item.role = 'protect';
    openNote(selected);
    if (isProtected(item)) viewport.focus({preventScroll:true});
  };
  $('noteText').oninput = () => {
    if (selected === null || isProtected(annotations[selected])) return;
    if (!noteEditing) {
      remember();
      noteEditing = true;
    }
    const item = annotations[selected];
    item.text = $('noteText').value;
    changed(180);
    const button = $('notes').children[selected].firstElementChild;
    button.lastElementChild.textContent = button.title = noteDescription(item);
    controls();
  };
  $('noteText').onblur = () => { noteEditing = false; };
  $('taskText').oninput = () => {
    changed(180);
    annotations.forEach((item, index) => {
      const button = $('notes').children[index].firstElementChild;
      button.lastElementChild.textContent = button.title = noteDescription(item);
    });
    controls();
  };
  $('sharedSummary').onclick = () => { openNote(null); $('taskText').focus(); };
  $('moveBrush').onclick = () => {
    selectTool(drawingTool === 'moveBrush' ? 'brush' : 'moveBrush');
    viewport.focus({ preventScroll: true });
  };
  $('doneNote').onclick = () => {
    const editShared = annotations[selected]?.tool !== 'brush';
    openNote(null);
    (editShared ? $('taskText') : viewport).focus({ preventScroll: true });
    changed();
  };
  $('removeNote').onclick = () => {
    remember();
    annotations.splice(selected, 1);
    openNote(null);
    viewport.focus({ preventScroll: true });
  };
  $('reverse').onclick = () => {
    remember();
    annotations[selected].points.reverse();
    renderNotes();
  };

  function touchGeometry() {
    const [first, second] = touches.values();
    return {
      clientX: (first.clientX + second.clientX) / 2,
      clientY: (first.clientY + second.clientY) / 2,
      distance: Math.max(1, Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY)),
    };
  }

  viewport.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'touch' || busy) return;
    touches.set(event.pointerId, event);
    if (touches.size < 2) return;
    event.preventDefault();
    event.stopPropagation();
    viewport.setPointerCapture(event.pointerId);
    gesture = undefined;
    pan = undefined;
    finishHandle(true);
    touchTransform = true;
    pinch = touchGeometry();
    viewport.removeAttribute('data-panning');
    viewport.setAttribute('data-pinching', '');
    drawOverlay();
    controls();
  }, true);

  viewport.addEventListener('pointermove', event => {
    if (!touches.has(event.pointerId)) return;
    touches.set(event.pointerId, event);
    if (!touchTransform) return;
    event.stopPropagation();
    if (!pinch || touches.size < 2) return;
    const next = touchGeometry();
    zoom = clamp(zoom * next.distance / pinch.distance, 1, 12);
    sizeImage(pinch, next);
    pinch = next;
  }, true);

  function releaseTouch(event) {
    if (!touches.delete(event.pointerId) || !touchTransform) return;
    event.stopPropagation();
    pinch = touches.size >= 2 ? touchGeometry() : undefined;
    if (touches.size) return;
    touchTransform = false;
    viewport.removeAttribute('data-pinching');
    changed(120);
    controls();
  }
  viewport.addEventListener('pointerup', releaseTouch, true);
  viewport.addEventListener('pointercancel', releaseTouch, true);

  viewport.addEventListener('pointerdown', event => {
    if (gesture || pan || adjustment || touchTransform || !(event.button === 1 || (event.button === 0 && (holdingSpace || drawingTool === 'pan')))) return;
    event.preventDefault();
    event.stopPropagation();
    viewport.focus({ preventScroll: true });
    viewport.setPointerCapture(event.pointerId);
    pan = { id: event.pointerId, x: event.clientX + viewport.scrollLeft, y: event.clientY + viewport.scrollTop };
    controls();
    viewport.toggleAttribute('data-panning', true);
  }, true);
  viewport.addEventListener('pointermove', event => {
    if (pan?.id !== event.pointerId) return;
    if (!event.buttons) return stopPan();
    viewport.scrollTo(pan.x - event.clientX, pan.y - event.clientY);
  });
  function stopPan(event) {
    if (!pan || (event?.pointerId !== undefined && event.pointerId !== pan.id)) return;
    pan = undefined;
    viewport.removeAttribute('data-panning');
    controls();
    changed(120);
  }
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) viewport.addEventListener(name, stopPan);
  window.addEventListener('blur', () => {
    peek(false);
    stopPan();
    holdingSpace = false;
    setPan();
    finishHandle(true);
  });

  canvas.addEventListener('pointermove', event => {
    if (touchTransform || pan || adjustment || event.pointerType === 'touch') return;
    canvas.toggleAttribute('data-move', drawingTool === 'moveBrush' || (!gesture && hitRectangle(event) !== -1));
    if (drawingTool !== 'brush' && drawingTool !== 'erase') return;
    const tip = $('brushTip');
    const [u, v] = imagePoint(event);
    tip.style.left = u * 100 + '%';
    tip.style.top = v * 100 + '%';
    tip.style.width = $('size').value + 'px';
    tip.hidden = false;
  });
  canvas.addEventListener('pointerleave', () => { $('brushTip').hidden = true; });

  canvas.addEventListener('pointerdown', event => {
    if (busy || gesture || adjustment || touchTransform || event.button !== 0 || drawingTool === 'pan') return;
    if (drawingTool === 'moveBrush') return beginHandle(event, annotations[selected], 0);
    const index = hitRectangle(event);
    if (index !== -1) {
      if (index !== selected) {
        viewport.focus({ preventScroll: true });
        openNote(index, false, false);
      }
      beginHandle(event, annotations[index], -1);
      return;
    }
    const brush = drawingTool === 'brush' || drawingTool === 'erase';
    const appendTo = brush && annotations[selected]?.tool === 'brush' ? selected : null;
    if (drawingTool === 'erase' && appendTo === null) return;
    if (appendTo === null && annotations.length >= maxNotes) return notice('每单最多 8 处批注。', true);
    viewport.focus({ preventScroll: true });
    canvas.setPointerCapture(event.pointerId);
    const at = imagePoint(event);
    const diameter = Math.min(1, Number($('size').value) / $('sheet').clientWidth);
    gesture = {
      id: event.pointerId, tool: drawingTool === 'protect' ? 'rectangle' : brush ? 'brush' : drawingTool, diameter,
      role: drawingTool === 'protect' ? 'protect' : undefined, appendTo, erase: drawingTool === 'erase',
      points: brush ? [at] : [at, at],
    };
    redrawSoon();
    controls();
  });

  function moveGesture(event) {
    if (gesture?.id !== event.pointerId) return;
    const end = imagePoint(event);
    if (gesture.tool !== 'brush') gesture.points[1] = end;
    else if (end.every((value, i) => value === gesture.points.at(-1)[i])) return;
    else if (gesture.points.length < 1500) gesture.points.push(end);
    else gesture.points[1499] = end;
    if (event.type === 'pointermove') magnify(event,gesture);
    redrawSoon();
  }
  canvas.addEventListener('pointermove', moveGesture);
  canvas.addEventListener('pointerup', event => {
    if (gesture?.id !== event.pointerId) return;
    moveGesture(event);
    const { tool, points, diameter, appendTo, erase, role } = gesture;
    gesture = undefined;
    if (appendTo !== null) {
      const line = { points, diameter, erase };
      if (JSON.stringify(annotations).length + JSON.stringify(line).length > 449950) {
        notice('笔画过多，请撤销几笔或分两次修改。', true);
        controls();
        drawOverlay();
        return;
      }
      remember();
      (annotations[appendTo].strokes ??= []).push(line);
      notice();
      renderNotes();
      return;
    }
    const [first, end] = points;
    const box = canvas.getBoundingClientRect();
    const dx = end ? Math.abs(end[0] - first[0]) * box.width : 0;
    const dy = end ? Math.abs(end[1] - first[1]) * box.height : 0;
    const focus = tool !== 'brush' && event.pointerType !== 'touch';
    if (tool === 'arrow' && Math.hypot(dx, dy) < 5) addNote({ tool: 'point', points: [end], diameter }, focus);
    else if (tool !== 'rectangle' || (dx >= 2 && dy >= 2)) addNote({ tool, points, diameter, role }, focus);
    else notice('请拖出一个框，或用「指向」点一下要改的位置。');
    controls();
    drawOverlay();
  });
  canvas.addEventListener('lostpointercapture', event => {
    if (gesture?.id !== event.pointerId) return;
    gesture = undefined;
    controls();
    drawOverlay();
  });

  viewport.addEventListener('keydown', event => {
    const item = annotations[selected];
    if (event.target === viewport && item?.tool === 'rectangle' && drawingTool === 'rectangle' && !wholeImage(item)) {
      nudge(event, item, -1);
    }
    if (event.target === viewport && item?.tool === 'brush' && drawingTool !== 'pan') nudge(event, item, 0);
    if (event.code !== 'Space' || event.target !== viewport) return;
    event.preventDefault();
    holdingSpace = true;
    setPan();
  });
  viewport.addEventListener('blur', () => { holdingSpace = false; setPan(); });
  window.addEventListener('keyup', event => {
    if (event.code === 'Space') { holdingSpace = false; setPan(); }
  });
  window.addEventListener('keydown', event => {
    if (event.isComposing || composing || event.keyCode === 229) return;
    if (event.key === 'Escape' && gesture) {
      event.preventDefault();
      gesture = undefined;
      hideLens();
      drawOverlay();
      controls();
      void flushDraft();
      return;
    }
    if (event.key === 'Escape' && adjustment) {
      event.preventDefault();
      finishHandle(true);
      return;
    }
    if (view === 'editor' && selected !== null && event.key === 'Escape' && !event.isComposing &&
      !document.querySelector('dialog[open]') && !moreMenu.matches(':popover-open')) {
      event.preventDefault();
      openNote(null);
      viewport.focus({ preventScroll: true });
      return;
    }
    if (!(event.ctrlKey || event.metaKey) || event.target.closest?.('textarea,input,dialog')) return;
    const key = event.key.toLowerCase();
    if (view !== 'editor' || !['z', 'y'].includes(key)) return;
    event.preventDefault();
    if (key === 'y' || event.shiftKey) $('redo').click();
    else $('undo').click();
  });
  for (const field of [$('noteText'), $('taskText'), $('followText')]) {
    field.addEventListener('compositionstart', () => { composing = true; controls(); });
    field.addEventListener('compositionend', () => { composing = false; controls(); });
    field.addEventListener('blur', () => { composing = false; controls(); });
    field.addEventListener('keydown', event => {
      if (event.key === '/' && !field.value && !field.readOnly && !event.isComposing &&
          !composing && event.keyCode !== 229 && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
        event.preventDefault();
        $(field === $('followText') ? 'followPrompts' : 'prompts').click();
        return;
      }
      if (event.key !== 'Enter' || !event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      if (composing || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      const send = field === $('followText') ? $('followSend') : $('primary');
      if (!event.repeat && !send.hidden && !send.disabled) send.click();
    });
  }

  const pending = new Map();
  let nextRequest = 0;
  function request(method, params, timeoutMs = 15_000) {
    return new Promise((resolve, reject) => {
      const id = ++nextRequest;
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error('等候 Codex 确认超时。'));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timeout });
      window.parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
    });
  }

  function setTheme(theme) {
    if (theme === 'dark' || theme === 'light') document.documentElement.dataset.theme = theme;
  }

  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.data?.jsonrpc !== '2.0') return;
    const { id, result, error, method, params } = event.data;
    if (method === 'ui/notifications/host-context-changed') setTheme(params?.theme);
    if (method === 'ui/notifications/tool-result' && params?.structuredContent?.id) {
      hostId = params.structuredContent.id;
      if (connected && !change && view === 'empty' && !busy) void showRecord(hostId);
    }
    const callback = pending.get(id);
    if (!callback) return;
    pending.delete(id);
    clearTimeout(callback.timeout);
    if (error) callback.reject(new Error(error.message || 'Codex 未确认请求。'));
    else callback.resolve(result);
  });

  async function callTool(name, args = {}, timeout) {
    const response = await request('tools/call', { name, arguments: args }, timeout);
    if (!response || response.isError) throw new Error(response?.content?.[0]?.text || 'Codex 未返回结果。');
    return response;
  }

  const getJob = async id => (await callTool('get_product_image_edit', id ? { id } : {})).structuredContent;
  const setStatus = async (id, status) => (await callTool('set_product_image_edit_status', { id, status })).structuredContent;

  async function preview(id, asset, index) {
    return imageUrl(await callTool('get_product_image_edit_asset', { id, asset, mode: 'preview', index }));
  }

  function imageUrl(response) {
    const image = response.content?.find(item => item.type === 'image');
    if (!image) throw new Error('无法读取预览。');
    return 'data:' + image.mimeType + ';base64,' + image.data;
  }

  function randomId() {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  }

  function encoded(url) {
    return url.split(',', 2)[1];
  }

  async function exportMask(items, image) {
    const mask = document.createElement('canvas');
    mask.width = image.width;
    mask.height = image.height;
    const target = mask.getContext('2d');
    target.strokeStyle = target.fillStyle = '#fff';
    items.filter(item => !isProtected(item)).forEach(item => drawRegion(target, item));
    const blob = await new Promise(resolve => mask.toBlob(resolve, 'image/png'));
    if (!blob || blob.size > maxBytes) throw new Error('选区保存失败，请减少选区复杂度再试。');
    return encoded(await readImage(blob));
  }

  let followDraft;
  function resetFollow(job) {
    followDraft = null;
    $('followText').value = '';
    $('followTarget').replaceChildren();
    if (job.status === 'complete') void setupFollow(job);
  }

  async function setupFollow(job) {
    if (followDraft?.id === job.id) return;
    const select = $('followTarget');
    const edits = job.annotations.flatMap((a,i) => isProtected(a) ? [] : [i]);
    select.hidden = edits.length === 1;
    select.replaceChildren();
    if (!select.hidden) select.add(new Option('选一处继续',''));
    for (const i of edits) {
      select.add(new Option('第 ' + (i+1) + ' 处 · ' + (job.annotations[i].text || job.instruction || '修改区').slice(0,22), String(i)));
    }
    const locked = job.annotations.length - edits.length;
    $('followHint').textContent = (edits.length === 1 ? wholeImage(job.annotations[edits[0]]) ? '整图' : '沿用原选区' : '') +
      (locked ? '  ·  ' + locked + ' 处保护' : '');
    const state = followDraft = {id:job.id, revision:'', dirty:false};
    state.saving = followCall(state,'read').then(saved => {
      state.revision = saved.revision || '';
      if (followDraft !== state || state.dirty || !saved.state) return;
      $('followText').value = saved.state.text;
      select.value = saved.state.target;
      controls();
    }).catch(() => { if (followDraft === state) notice('未能读取续修草稿，可重新打开这单。',true); });
  }

  async function followCall(entry, action, state) {
    const args = {action,followId:entry.id,revision:entry.revision,state};
    return (await callTool('product_image_draft', args)).structuredContent;
  }

  function saveFollow() {
    const entry = followDraft;
    if (!entry || view !== 'run') return;
    entry.dirty = true;
    const state = JSON.stringify({text:$('followText').value,target:$('followTarget').value});
    entry.pending = state;
    entry.saving = entry.saving.then(async () => {
      if (state !== entry.pending) return;
      const saved = await followCall(entry,'save',state);
      entry.revision = saved.revision;
    }).catch(() => { if (followDraft === entry) notice('续修草稿未保存，请核对是否有其他画布打开了这单。',true); });
    controls();
  }
  $('followTarget').onchange = $('followText').oninput = saveFollow;
  $('followSend').onclick = () => sendDraft(true);

  async function sendDraft(follow = false) {
    if (busy || transmitting || composing || !connected) return;
    if (follow ? view !== 'run' || $('follow').hidden || $('followSend').disabled : view !== 'editor' || $('primary').disabled) return;
    const entry = follow ? followDraft : null;
    const image = follow ? { ...record, ...resultDimensions(record), url:recordImages.result, from:{id:record.id,asset:'result'} } : photo;
    const extras = follow ? recordImages.references : references;
    const instruction = follow ? '' : $('taskText').value.trim();
    if (annotations.length && scenePrefix.test(instruction)) return notice('请先退出智能场景或撤销选区。',true);
    const items = follow ? record.annotations.flatMap((item, i) => isProtected(item) ? [item] :
      String(i) === $('followTarget').value ? [{...item,text:$('followText').value.trim()}] : [])
      : annotations.length ? annotations : [{ tool:'rectangle',points:[[0,0],[1,1]],text:'' }];
    if (follow && !items.some(item => !isProtected(item))) return;
    const whole = items.length === 1 && wholeImage(items[0]);
    busy = true;
    controls();
    notice('正在保存标注单…');
    try {
      if (follow) await entry.saving;
      else {
        await flushDraft();
        draftId ??= revision || randomId();
      }
      const submitted = items.map(item => isProtected(item) ? {...item,text:''} : item);
      const args = { name:image.name, annotations:JSON.stringify(submitted), instruction };
      if (follow) args.continuation = true;
      else args.id = draftId;
      if (!whole) args.mask = await exportMask(items,image);
      if (image.forceNew) args.forceNew = true;
      if (image.from) args.from = image.from;
      else args.source = encoded(image.url);
      if (extras.length) args.references = await stageReferences(extras);
      const saved = (await callTool('prepare_product_image_edit', args, 45_000)).structuredContent;
      if (!saved?.id || (!follow && saved.id !== draftId && !saved.reused)) throw new Error('Codex 未确认保存标注单。');
      if (follow && entry.revision) await followCall(entry,'clear').catch(() => {});
      if (!follow) await clearDraft().catch(() => { /* The saved job takes priority over draft cleanup. */ });
      const id = saved.id;
      if (saved.status !== 'prepared') {
        await showRecord(id);
        if (saved.reused) notice('已找回同样要求的终稿。');
        return;
      }
      displayRecord({
        id, name:image.name, width:image.width, height:image.height, annotations:structuredClone(submitted), instruction,
        previousId:image.from?.id, references:saved.references, status:saved.status, createdAt:Date.now(),
      }, {source:image.url,references:extras.map((ref, index) => ({
        ...saved.references[index], url:ref.url, from:id, index,
      }))});
      await transmit();
    } catch (error) {
      notice(error.message, true);
    } finally {
      busy = false;
      controls();
      if (view === 'run') { renderRecord(); schedulePoll(); }
    }
  }

  async function transmit() {
    if (transmitting || view !== 'run' || record.status !== 'prepared' || record.dispatchPending) return;
    const id = record.id;
    transmitting = true;
    clearTimeout(pollTimer);
    renderRecord();
    notice('正在发送到当前对话…');
    try {
      const current = (await callTool('claim_product_image_edit_send', { id })).structuredContent;
      if (record?.id !== id || view !== 'run') return;
      if (current?.id !== id) throw new Error('暂时无法核对这单的状态。');
      record = current;
      if (!current.send || current.status !== 'prepared') {
        notice('已核对原单，没有重复发送。');
        return;
      }
      const text = [
        '请用 $product-image-annotation:product-image-workbench 执行商品图修改。标注单 ' + id + '。',
        '调用 read_product_image_edit 读取本单要求和裁片。已有终稿就直接展示，否则用当前对话的内置 ImageGen 生成一张候选图。',
        '先读单看底图和近景，按实物带 parts 再读同一单，拿到 inspectionId 和部件清单后再生成。只换环境且同角度不透明商品传 keepProduct=true。按顺序核对候选，finish_product_image_edit 传 inspectionId 和 partResults，放大复核终稿后只展示这份终稿。',
        '确认无法完成时，调用 set_product_image_edit_status 标记 failed 并给出具体原因。',
        ...(current.references?.length ? [
          '此单共 ' + current.references.length + ' 张参考图，按 read_product_image_edit 返回的 referenced_image_paths 原样传入同一次内置 ImageGen 调用，包含底图和每张参考图。无法全部传入请报错，勿省略。',
          ...current.references.map((ref, i) => '参考图 ' + (i + 1) + '：' + (ref.purpose || '按本单说明对照商品细节')),
        ] : []),
        ...(current.instruction ? ['共用要求：' + current.instruction] : []),
        ...current.annotations.map((item, i) => (i + 1) + '. ' + (isProtected(item) ? protectionLabel : item.text.trim() || '按共用要求修改')),
      ].join('\n');
      const response = await request('ui/message', {
        role: 'user', content: [{ type: 'text', text }],
        _meta: { 'openai/message': { target: 'active', send: true } },
      });
      if (response?.isError) {
        const latest = await getJob(id);
        if (record?.id !== id || view !== 'run') return;
        record = latest.status === 'prepared'
          ? (await callTool('set_product_image_edit_status', { id, status: 'failed', reason: '对话未接收消息，可恢复原批注后再发。', onlyIfPrepared: true })).structuredContent
          : latest;
        notice();
        return;
      }
      if (!response) throw new Error('Codex 尚未确认收到了这条消息。');
      if (record?.id !== id || view !== 'run') return;
      if (record.status === 'prepared') record = { ...record, status: 'submitted', dispatchPending: false };
      renderRecord();
      notice();
      try {
        const saved = await setStatus(id, 'submitted');
        if (record?.id === id && view === 'run' && saved) {
          record = saved;
          renderRecord();
        }
      } catch {
        // The host already acknowledged delivery. Do not send a second message.
        notice('消息已发出。记录正在等候同步。');
      }
    } catch (error) {
      if (record?.id === id && view === 'run') {
        await refreshRecord();
        if (record?.id === id && record.status === 'prepared') notice(error.message + ' 请先核对聊天，画布不会自动重发。', true);
      }
    } finally {
      transmitting = false;
      if (view === 'run') renderRecord();
      schedulePoll();
    }
  }

  function schedulePoll() {
    clearTimeout(pollTimer);
    if (view !== 'run' || transmitting || ['failed', 'complete'].includes(record?.status) || document.hidden) return;
    pollTimer = setTimeout(refreshRecord, record?.status === 'prepared' ? 2500 : 1200);
  }

  function resultDimensions(job) {
    const q=job.quality;
    return q?.width && q.height ? {width:q.width,height:q.height} : {width:job.width,height:job.height};
  }
  function qualityLabel() {
    if(!record || record.status!=='complete')return;
    const {width,height}=resultDimensions(record),q=record.quality;
    const full=recordImages.result?.startsWith('data:image/png;');
    const weak=q?.landmarks?.filter(p=>p.weaker).length;
    const prefix=full?'终稿 PNG':recordImages.result?'适屏预览 · 下载 PNG':'终稿';
    const orderId=record.id;
    const pending=q?.parts?.filter(p=>p.status!=='符合').length;
    const lock=q?.protection;
    const parts=$('partReview');
    parts.replaceChildren();
    if(q?.parts?.length) {
      const intro=document.createElement('span');
      intro.textContent='生成图核对 · 点部位放大看终稿';
      parts.append(intro);
      for(const [index,part] of q.parts.entries()) {
        const row=document.createElement('button'),state=document.createElement('small');
        row.type='button';
        row.textContent=part.label;
        row.title=part.fact;
        state.textContent=part.status+' ›';
        row.append(state);
        row.toggleAttribute('data-check',part.status!=='符合');
        row.disabled=!recordImages.result;
        row.onclick=async()=>{
          $('detailNext').hidden=false;
          await inspectDetail(false,4,true);
          if(detail.open && record?.id===orderId) focusDetail(index);
        };
        parts.append(row);
      }
    }
    $('qualityTitle').textContent=prefix+' '+width+' × '+height+' · '+(q?.changed==null?'暂无完整质检':!q.visible?'改动较弱，请对比':
      pending ? pending+' 项需复核' : weak ? weak+' 处细节建议复核' : lock?.applied?'主体内部沿用原图':lock?'原件未合成，请比对':q.parts?.length?q.parts.length+' 项部件核对' : q.outside===null?'查看质检':q.outside===0?'选区外未变':'请复核选区外');
    $('qualityDetails').textContent=(lock?(lock.applied?
      '主体内部沿用'+(lock.scaled?'等比例缩放后的':'')+'原图，边缘与阴影沿用场景图。':
      lock.reason+'，保留模型回图。'):'')+(width!==record.width||height!==record.height?'原图 '+record.width+' × '+record.height+'，按成图尺寸对比。':'')+
      (q?.changed==null?'本单没有完整逐像素报告。':'变化 '+q.changed+' 像素。'+
      (q.outside===null?'':'选区外变化 '+q.outside+' 像素。')+(q.protectedPixels?'保护区变化 '+q.protectedChanges+' 像素。':''))+
      (recordImages.result&&!full?'预览已适配，下载保留终稿尺寸。':'')+(weak?'原图有 '+weak+' 处边缘变弱，可能受位置或光线影响，请点「查看细节」核对。':'请复核文字、材质和颜色。')+
      (q?.review?' 图像核对 · '+q.review:'');
  }

  function renderRecord() {
    const q=record.quality;
    $('quality').hidden=record.status!=='complete';
    $('quality').toggleAttribute('data-warning',!q || !q.visible || q.parts?.some(p=>p.status!=='符合') || q.landmarks?.some(p=>p.weaker));
    qualityLabel();
    const [label, details] = statuses[record.status] ?? ['状态待核实', '请刷新状态。'];
    const pendingSend = record.status === 'prepared' && record.dispatchPending;
    const sending = transmitting && record.status === 'prepared';
    $('runStatus').textContent = sending ? '正在发送…' : pendingSend ? '发送待确认' : label;
    $('runStatus').dataset.state = record.status;
    $('runHead').hidden = record.status === 'complete';
    $('runDetail').textContent = sending ? '已保存原图和批注。' : pendingSend ? '请核对当前聊天。刷新仅查询这单，不会再次发送。'
      : record.status === 'failed' && record.reason ? record.reason : details;
    $('retrySend').hidden = record.status !== 'prepared' || pendingSend || transmitting || busy;
    $('retrySend').disabled = transmitting || busy;
    $('refreshRun').disabled = transmitting || loadingStatus;
    $('editAgain').textContent = record.status === 'failed' ? '恢复原批注' : '修改原批注';
    $('showResult').hidden = $('showComparison').hidden = record.status !== 'complete';
    $('editResult').hidden = record.status !== 'complete';
    $('follow').hidden = !recordImages.result || record.status !== 'complete';
    $('refreshRun').hidden = record.status === 'complete';
    controls();
    if (record.status === 'complete') {
      void setupFollow(record);
      if (!recordImages.result) void updateResultPreview(record.id);
    }
  }

  async function updateResultPreview(id) {
    if (recordImages.loading) return;
    const images = recordImages;
    images.loading = true;
    try {
      const image = await preview(id, 'result');
      if (recordImages !== images || view !== 'run') return;
      images.result = image;
      $('follow').hidden = false;
      controls();
      showAsset('result');
    } catch (error) {
      if (recordImages === images && view === 'run') {
        $('refreshRun').hidden = false;
        notice(error.message + ' 可刷新状态重试。', true);
      }
    } finally {
      images.loading = false;
    }
  }

  function drawRecord() {
    if ($('runOverlay').hidden || view !== 'run') return;
    const sheet = $('runSheet'), overlay = $('runCanvas');
    const scale = Math.min(1, 1800 / Math.max(record.width, record.height));
    overlay.width = Math.max(1, Math.round(record.width * scale));
    overlay.height = Math.max(1, Math.round(record.height * scale));
    paintRegions(overlay.getContext('2d'), record.annotations, runSelection);
    const occupied = [];
    $('runMarkers').replaceChildren();
    record.annotations.forEach((item, i) => {
      const marker = document.createElement('button');
      marker.type = 'button';
      marker.className = 'marker';
      marker.textContent = String(i + 1);
      marker.toggleAttribute('data-protect', isProtected(item));
      marker.title = isProtected(item) ? protectionLabel : item.text || record.instruction || '共用要求';
      marker.setAttribute('aria-label', '查看第 ' + (i + 1) + ' 处批注');
      marker.setAttribute('aria-pressed', String(runSelection === i));
      marker.onclick = () => {
        showAsset('notes', i);
        $('runNotes').children[i].scrollIntoView({ block: 'nearest' });
      };
      $('runMarkers').append(marker);
      placeMarker(marker, item, occupied, sheet);
    });
  }

  function showAsset(asset, index = null) {
    const split = asset === 'comparison';
    const notes = asset === 'notes';
    const display = split ? 'result' : notes ? 'source' : asset;
    if (!recordImages[display] || (split && !recordImages.source)) return;
    runSelection = notes ? index : null;
    $('runOverlay').hidden = !notes;
    $('showNotes').setAttribute('aria-pressed', String(notes));
    Array.from($('runNotes').children).forEach((entry, i) => entry.firstElementChild.setAttribute('aria-pressed', String(i === runSelection)));
    if (notes) drawRecord();
    $('detailOpen').hidden = asset!=='result';
    $('runPhoto').src = recordImages[display];
    $('runPhoto').alt = display === 'result' ? '本单修改终稿' : '本单原图';
    $('comparison').hidden = !split;
    if (split) $('comparisonOriginal').src = recordImages.source;
    else $('comparisonOriginal').removeAttribute('src');
    $('showOriginal').setAttribute('aria-pressed', String(asset === 'source'));
    $('showComparison').setAttribute('aria-pressed', String(split));
    $('showResult').setAttribute('aria-pressed', String(asset === 'result'));
    sizeResult();
    qualityLabel();
    controls();
  }

  function sizeResult() {
    if (view !== 'run' || !record) return;
    const box = $('runImage');
    const {width,height}=$('showResult').getAttribute('aria-pressed')==='true'?resultDimensions(record):record;
    const scale=Math.min(box.clientWidth/width,box.clientHeight/height);
    $('runSheet').style.width=width*scale+'px';
    $('runSheet').style.height=height*scale+'px';
    drawRecord();
  }

  // Inspect the actual preview pixels. Touch scrolls natively, mouse drag
  // only pans while pressed. Never fetch or regenerate another image here.
  const detail=$('detailViewer'),scrollArea=$('detailScroll');
  let dragDetail, detailScale=1, focusIndex=-1, inspection=0;
  function aimAt(x,y) {
    const img=$('detailPhoto');
    scrollArea.scrollTo(img.offsetLeft+x*img.offsetWidth-scrollArea.clientWidth/2,
      img.offsetTop+y*img.offsetHeight-scrollArea.clientHeight/2);
  }
  async function inspectDetail(source=false, zoom=1, reset=false) {
    const url=source?recordImages.source:recordImages.result;
    if (!url) return;
    const img=$('detailPhoto'), key=++inspection;
    const x=(scrollArea.scrollLeft+scrollArea.clientWidth/2-img.offsetLeft)/(img.offsetWidth||1);
    const y=(scrollArea.scrollTop+scrollArea.clientHeight/2-img.offsetTop)/(img.offsetHeight||1);
    img.src=url;
    try { await img.decode(); }
    catch { if(key===inspection)notice('无法打开细节，请重新打开本单。',true); return; }
    if(key!==inspection || view!=='run' || url!==(source?recordImages.source:recordImages.result))return;
    const label=source?'原图':'终稿';
    $('detailHeading').textContent=label+(url.startsWith('data:image/png;')?'':'预览')+' · '+img.naturalWidth+' × '+img.naturalHeight;
    $('detailSwap').textContent=source?'看终稿':'看原图';
    $('detailSwap').dataset.source=String(source);
    $('detailSwap').hidden=!recordImages.source;
    img.alt=label+'细节';
    detailScale=zoom;
    $('detailZoom').value=String(zoom);
    const full=resultDimensions(record);
    // Use one coordinate space even when the host sends a smaller WebP preview.
    img.style.width=Math.round(full.width*zoom)+'px';
    if(!detail.open)detail.showModal();
    aimAt(reset ? .5 : x,reset ? .5 : y);
  }
  $('detailOpen').onclick=()=>{
    focusIndex=-1;
    $('detailNext').hidden=!inspectionSpots().length;
    $('partHint').textContent='';
    $('detailNext').textContent='定位细节';
    inspectDetail(false,1,true);
  };
  $('detailSwap').onclick=()=>inspectDetail($('detailSwap').dataset.source!=='true',detailScale);
  $('detailZoom').onchange=e=>inspectDetail($('detailSwap').dataset.source==='true',Number(e.target.value));
  function inspectionSpots() {
    const q=record.quality;
    const checks=[...(q?.landmarks??[])].sort((a,b)=>Number(b.weaker)-Number(a.weaker));
    return q?.parts?.length ? [...q.parts,...checks.filter(p=>p.weaker)] : checks;
  }
  function focusDetail(index) {
    const spots=inspectionSpots();
    if(!spots.length)return;
    focusIndex=index%spots.length;
    const spot=spots[focusIndex];
    $('detailNext').textContent='下一处 '+(focusIndex+1)+' / '+spots.length;
    $('partHint').textContent=spot.label ? [spot.label,spot.basis>1?'参考图 '+(spot.basis-1):'',spot.fact].filter(Boolean).join(' · ') : spot.weaker ? '这里的边缘变弱，请对比原图。' : '';
    aimAt(spot.x,spot.y);
  }
  $('detailNext').onclick=()=>focusDetail(focusIndex+1);
  $('detailClose').onclick=()=>detail.close();
  detail.onclose=()=>{inspection++;dragDetail=null;$('detailPhoto').removeAttribute('src');};
  scrollArea.onpointerdown=e=>{
    if(e.pointerType!=='mouse'||e.button!==0)return;
    dragDetail={id:e.pointerId,x:e.clientX+scrollArea.scrollLeft,y:e.clientY+scrollArea.scrollTop};
    scrollArea.setPointerCapture(e.pointerId);
  };
  scrollArea.onpointermove=e=>{
    if(dragDetail?.id===e.pointerId && e.buttons===1)scrollArea.scrollTo(dragDetail.x-e.clientX,dragDetail.y-e.clientY);
  };
  scrollArea.onlostpointercapture=()=>{dragDetail=null;};

  function updateDivider() {
    const slider = $('compareSlider');
    $('comparison').style.setProperty('--split', slider.value + '%');
    slider.setAttribute('aria-valuetext', '左侧原图 ' + slider.value + '%');
  }
  $('showNotes').onclick = () => showAsset('notes');
  $('showOriginal').onclick = () => showAsset('source');
  $('showComparison').onclick = () => showAsset('comparison');
  $('showResult').onclick = () => showAsset('result');
  $('compareSlider').oninput = updateDivider;
  new ResizeObserver(sizeResult).observe($('runImage'));

  function displayRecord(next, images) {
    ++change;
    record = next;
    recordImages = images;
    renderReference(images.references, false);
    runSelection = null;
    $('runId').textContent = next.id;
    $('exportMessage').hidden = true;
    $('exportPath').textContent = '';
    $('jobDetails').open = false;
    $('copyId').textContent = '复制单号';
    $('previous').hidden = !next.previousId;
    resetFollow(next);
    $('runInstruction').hidden = !next.instruction;
    $('runInstruction').textContent = (next.annotations.some(wholeImage) ? '整图要求：' : '共用要求：') + (next.instruction || '');
    $('runNotes').replaceChildren(...next.annotations.map(({ text, role }, index) => {
      const item = document.createElement('li');
      const button = document.createElement('button');
      const number = document.createElement('span');
      number.className = 'num';
      number.textContent = String(index + 1);
      button.type = 'button';
      button.append(number, role === 'protect' ? protectionLabel : text.trim() || '按共用要求修改');
      button.onclick = () => {
        showAsset('notes', index);
        $('runImage').scrollIntoView({ block: 'nearest' });
      };
      item.append(button);
      return item;
    }));
    $('showComparison').hidden = $('showResult').hidden = next.status !== 'complete';
    $('runOverlay').hidden = true;
    show('run');
    $('compareSlider').value = 50;
    updateDivider();
    sizeResult();
    showAsset(images.result ? 'result' : 'notes');
    renderRecord();
    window.scrollTo(0, 0);
    schedulePoll();
  }

  async function showRecord(id) {
    const generation = ++change;
    notice('正在找回标注单…');
    try {
      const job = await getJob(id);
      if (!job?.id) throw new Error('找不到这条标注单。');
      const [source, result, extras] = await Promise.all([
        preview(id, 'source'),
        job.status === 'complete' ? preview(id, 'result') : undefined,
        Promise.all((job.references ?? []).map(async (ref, index) => ({
          ...ref, url:await preview(id, 'reference', index), index, from:id,
        }))),
      ]);
      if (generation !== change) return;
      displayRecord(job, { source, result, references: extras });
      notice();
    } catch (error) {
      if (generation === change) notice(error.message, true);
    }
  }

  async function refreshRecord() {
    if (view !== 'run' || loadingStatus) return;
    const id = record.id;
    loadingStatus = true;
    $('refreshRun').disabled = true;
    try {
      const latest = await getJob(id);
      if (view !== 'run' || record?.id !== id || !latest) return;
      // A late save acknowledgement may leave the file at prepared briefly.
      if (latest.status === 'prepared' && (record.status !== 'prepared' || record.dispatchPending && !latest.dispatchPending)) return;
      if (latest.status === 'submitted' && record.status === 'processing') return;
      if (record.status === 'complete' && latest.status !== 'complete') return;
      if (latest.status !== record.status) notice();
      record = latest;
      renderRecord();
    } catch {
      if (view === 'run' && record?.id === id) notice('暂时无法刷新状态。已保存的标注单仍可找回。', true);
    } finally {
      loadingStatus = false;
      $('refreshRun').disabled = false;
      schedulePoll();
    }
  }
  $('refreshRun').onclick = refreshRecord;
  $('retrySend').onclick = transmit;
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void refreshRecord(); });

  async function keepEditing(useResult) {
    const asset = useResult ? 'result' : 'source';
    const current = record;
    let url = recordImages[asset];
    if (!url) {
      try { url = await preview(current.id, asset); }
      catch (error) { return notice(error.message, true); }
    }
    if (record?.id !== current.id || view !== 'run' || !(await allowReplace())) return;
    if (record?.id !== current.id || view !== 'run') return;
    editPhoto({
      url, ...(useResult ? resultDimensions(current) : {width:current.width,height:current.height}), name: current.name, from: { id: current.id, asset },
      forceNew: !useResult && current.status === 'complete',
    }, useResult ? [] : current.annotations, recordImages.references.map(ref => ({...ref})), useResult ? '' : current.instruction);
    changed();
    if (!useResult) notice('已恢复这单的原图和批注。');
  }
  $('previous').onclick = () => { if (record.previousId) void showRecord(record.previousId); };
  $('copyId').onclick = async () => {
    try {
      await navigator.clipboard.writeText(record.id);
      $('copyId').textContent = '已复制';
    } catch {
      const range = document.createRange();
      range.selectNodeContents($('runId'));
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      $('copyId').textContent = '已选中，按 Ctrl+C';
    }
  };
  $('editAgain').onclick = () => keepEditing(false);
  $('editResult').onclick = () => keepEditing(true);

  const presets = [
    {name:'拆分单品',text:'将合图里的独立商品逐款拆分，保留原来的颜色、结构、材质和图案，商品完整居中，使用干净白底。'},
    {name:'修复清晰度',text:'提高清晰度，修复模糊边缘和噪点，保持商品结构、原始色彩、文字与材质真实。'},
    {name:'商品抠图',text:'抠出完整商品，背景透明，保留真实轮廓、镂空和半透明边缘，去掉杂边。'},
    {name:'去水印',text:'仅去除画面中的水印，按周围纹理和光影自然补全，保留商品本身的商标、印花和文字。'},
  ];
  const picker = $('promptDialog');
  let fieldForPrompt, editingPrompt, writingPrompt = false;

  function promptFeedback(text, error = false) {
    $('promptFeedback').textContent = text;
    $('promptFeedback').toggleAttribute('data-error', error);
  }

  function usePrompt(text, key) {
    const field = fieldForPrompt;
    if (field.readOnly || field.disabled || !field.getClientRects().length) return;
    const original = field.value;
    const insert = original.trim() ? original.trimEnd() + '\n' + text : text;
    if (insert.length > field.maxLength) return promptFeedback('合并后超过 500 字，请先精简当前要求。', true);
    if (key) {
      const index = recentPrompts.indexOf(key);
      if (index >= 0) recentPrompts.splice(index, 1);
      recentPrompts.unshift(key);
      recentPrompts.length = Math.min(recentPrompts.length, 6);
    }
    if (picker.open) picker.close();
    field.focus({preventScroll:true});
    field.value = insert;
    field.setSelectionRange(insert.length,insert.length);
    field.dispatchEvent(new Event('input', {bubbles:true}));
  }

  function editPrompt(item, text = '') {
    editingPrompt = item;
    $('promptPicker').hidden = true;
    $('promptEditor').hidden = false;
    $('promptHeading').textContent = item ? '编辑常用提示词' : '新增常用提示词';
    $('promptName').value = item?.name ?? '';
    $('promptBody').value = item?.text ?? text;
    $('deletePrompt').hidden = !item;
    $('deletePrompt').textContent = '删除';
    promptFeedback('');
    $('promptName').focus();
  }

  let promptRequest = 0;
  async function listPrompts(reusing = false) {
    const requestId = ++promptRequest;
    $('promptPicker').hidden = false;
    $('promptEditor').hidden = true;
    $('promptHeading').textContent = reusing ? '沿用上次要求' : '常用提示词';
    $('newPrompt').parentElement.hidden = reusing;
    const search = $('promptSearch');
    search.hidden = reusing;
    search.value = '';
    if (!reusing) search.focus({preventScroll:true});
    $('keepPrompt').hidden = !fieldForPrompt.value.trim();
    promptFeedback(fieldForPrompt.value.trim() ? '选择后追加到当前要求，原文保留。' : '');
    const render = items => {
      const rank = item => {
        const position = recentPrompts.indexOf(item.id || item.name);
        return position < 0 ? Infinity : position;
      };
      if (!reusing) items.sort((a, b) => rank(a) - rank(b));
      const filter = () => {
        const query = search.value.trim().toLocaleLowerCase();
        for (const row of $('promptList').children) row.hidden = !row.textContent.toLocaleLowerCase().includes(query);
      };
      search.oninput = filter;
      $('promptList').replaceChildren(...items.map(item => {
        const row = document.createElement('div');
        const use = document.createElement('button');
        use.dataset.use = item.id || item.name;
        const title = document.createElement('span');
        title.textContent = item.name;
        const detail = document.createElement('span');
        detail.className = 'small';
        detail.textContent = use.title = item.text;
        use.append(title,detail);
        use.onclick = () => usePrompt(item.text, reusing ? null : use.dataset.use);
        row.append(use);
        if (item.id) {
          const edit = document.createElement('button');
          edit.className = 'quiet';
          edit.textContent = '编辑';
          edit.onclick = () => editPrompt(item);
          row.append(edit);
        }
        return row;
      }));
      filter();
    };
    $('promptList').replaceChildren();
    if (reusing) return render(previousRequests);
    $('newPrompt').disabled = $('keepPrompt').disabled = !embedded || !connected;
    if (!embedded || !connected) return render(presets);
    try {
      const {items} = (await callTool('product_image_prompts',{action:'list'})).structuredContent;
      if (requestId === promptRequest) render([...items, ...presets]);
    } catch {
      if (requestId !== promptRequest) return;
      render(presets);
      promptFeedback('无法读取本机常用提示词，请重新打开。',true);
    }
  }

  async function changePrompt(action) {
    if (writingPrompt) return;
    const item = editingPrompt;
    const args = {action};
    if (item) Object.assign(args, {id:item.id, revision:item.revision});
    if (action !== 'remove') Object.assign(args,{name:$('promptName').value,text:$('promptBody').value});
    writingPrompt = true;
    for (const el of $('promptEditor').elements) el.disabled = true;
    try {
      await callTool('product_image_prompts', args);
      if (picker.open) await listPrompts();
    } catch (error) { promptFeedback(error.message,true); }
    finally {
      writingPrompt = false;
      for (const el of $('promptEditor').elements) el.disabled = false;
    }
  }
  $('prompts').onclick = $('followPrompts').onclick = () => {
    if (writingPrompt) return;
    fieldForPrompt = view === 'run' ? $('followText') : $('noteInput').hidden ? $('taskText') : $('noteText');
    if (fieldForPrompt.readOnly) return;
    picker.showModal();
    void listPrompts();
  };
  $('promptSearch').onkeydown = event => {
    if (event.isComposing || event.keyCode === 229 || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
    const first = $('promptList').querySelector(':scope > div:not([hidden]) button[data-use]');
    if (!first || !['Enter','ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    if (event.key === 'Enter') first.click();
    else first.focus();
  };
  $('reusePrompt').onclick = () => {
    fieldForPrompt = $('noteInput').hidden ? $('taskText') : $('noteText');
    if (busy || composing || fieldForPrompt.readOnly || fieldForPrompt.value.trim() || !previousRequests.length) return;
    if (previousRequests.length === 1) return usePrompt(previousRequests[0].text);
    picker.showModal();
    void listPrompts(true);
  };
  $('newPrompt').onclick = () => editPrompt();
  $('keepPrompt').onclick = () => editPrompt(null, fieldForPrompt.value);
  $('backPrompts').onclick = () => listPrompts();
  $('promptEditor').onsubmit = event => { event.preventDefault(); void changePrompt(editingPrompt ? 'update' : 'create'); };
  $('deletePrompt').onclick = () => {
    if ($('deletePrompt').textContent === '确认删除') void changePrompt('remove');
    else $('deletePrompt').textContent = '确认删除';
  };

  let exporting = false;
  async function exportResult(action) {
    if (exporting || view !== 'run' || record?.status !== 'complete') return;
    const id = record.id;
    const panel = $('exportMessage');
    const report = (message, path = '', error = false) => {
      if (record?.id !== id || view !== 'run') return;
      panel.hidden = false;
      $('exportStatus').textContent = message;
      $('exportStatus').toggleAttribute('data-error', error);
      $('exportPath').textContent = path;
      panel.querySelector('[data-export=source]').hidden = !error;
      panel.querySelector('[data-export=host]').hidden = !error || !canDownload || !record.downloadInPanel;
    };
    const buttons = [$('download'),$('exportMore'),...panel.querySelectorAll('[data-export]')];
    exporting = true;
    buttons.forEach(button => button.disabled = true);
    $('exportMenu').hidePopover();
    report(action === 'saveAs' ? '请选择保存位置…' : '正在核对终稿…');
    try {
      if (action === 'host') {
        const reply = await callTool('get_product_image_edit_asset',{id,asset:'result',mode:'download'},45000);
        const result = await request('ui/download-file',{contents:reply.content},120000);
        report(result?.isError ? '下载未确认，可打开原件。' : 'Codex 未返回保存位置，可打开原件或另存为。');
        return;
      }
      const result = (await callTool('export_product_image_final',{id,action},['save', 'saveAs'].includes(action) ? 185000 : 30000)).structuredContent;
      const labels = {saved:'已保存终稿',opened:'已交给系统打开',revealed:'已请求系统定位文件',source:'原单终稿路径',cancelled:'已取消保存'};
      if (!Object.hasOwn(labels,result.status) || (result.status !== 'cancelled' && !result.path)) throw new Error('无法核实保存结果。');
      report(labels[result.status], result.path);
    } catch (error) {
      report((/超时|timeout/i.test(error.message) ? '保存结果未确认，请先核对文件。' : error.message) + ' 可从原对话取回终稿。','',true);
    } finally {
      exporting = false;
      buttons.forEach(button => button.disabled = false);
    }
  }
  $('closeExport').onclick = () => { $('exportMessage').hidden = true; };
  for (const [button, action] of Object.entries({download:'save',saveAs:'saveAs',openFinal:'open',revealFinal:'reveal',sourcePath:'source'})) {
    $(button).onclick = () => exportResult(action);
  }
  for (const button of document.querySelectorAll('[data-export]')) button.onclick = () => exportResult(button.dataset.export);
  $('primary').onclick = () => sendDraft();

  $('historyButton').onclick = async () => {
    await flushDraft();
    if (view === 'editor' && $('saveStatus').hasAttribute('data-error')) return notice('草稿尚未保存。请先点击左上角重试。', true);
    const dialog = $('history');
    $('historyList').textContent = '正在读取…';
    $('historyMessage').textContent = '';
    dialog.showModal();
    try {
      const [{ jobs }, saved] = await Promise.all([getJob(), callTool('product_image_draft', { action: 'list' })]);
      const drafts = saved.structuredContent.drafts.filter(d => view !== 'editor' || d.slot !== slot);
      $('historyList').replaceChildren();
      if (!jobs.length && !drafts.length) {
        $('historyList').textContent = '可用聊天中的标注单编号找回。';
        return;
      }
      for (const job of [...drafts, ...jobs]) {
        const button = document.createElement('button');
        const label = document.createElement('span');
        const status = document.createElement('span');
        button.type = 'button';
        label.textContent = job.name;
        const summary = document.createElement('small');
        const draft = job.slot !== undefined;
        summary.textContent = (job.createdAt || job.updatedAt ? new Date(job.createdAt || job.updatedAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' · ' : '') +
          (draft ? job.summary : job.annotations.find(item => item.text.trim())?.text || job.instruction || '');
        label.append(summary);
        status.textContent = draft ? '草稿' : (statuses[job.status] ?? statuses.submitted)[0];
        status.className = 'small';
        button.append(label, status);
        button.onclick = async () => {
          dialog.close();
          if (!draft) return void showRecord(job.id);
          try { if (!await restoreDraft(job.slot)) notice('这份草稿已移除。'); }
          catch (error) { notice(error.message, true); }
        };
        $('historyList').append(button);
      }
    } catch (error) {
      $('historyList').textContent = error.message;
    }
  };
  $('findForm').onsubmit = async event => {
    event.preventDefault();
    const id = $('jobLookup').value.trim();
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) {
      $('historyMessage').textContent = '请粘贴聊天里的完整标注单编号。';
      return;
    }
    $('history').close();
    void showRecord(id);
  };

  async function connect() {
    try {
      const host = await request('ui/initialize', {
        protocolVersion: '2026-01-26',
        appInfo: { name: 'product-image-annotation', version },
        appCapabilities: {},
      });
      window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} }, '*');
      setTheme(host?.hostContext?.theme);
      connected = true;
      void checkLocalVersion();
      canDownload = Boolean(host?.hostCapabilities?.downloadFile);
      controls();
      if (view !== 'empty' || change) { void flushDraft(); return; }
      if (hostId) await showRecord(hostId);
      else {
        if (await restoreDraft() || change) {
          if (view === 'editor') {
            void getJob().then(({ jobs }) => {
              if (view !== 'editor' || previousRequests.length) return;
              rememberRequests(jobs.find(sentJob));
              controls();
            }).catch(() => {}); // Suggestions are optional, even while offline.
          }
          return;
        }
        const { jobs } = await getJob();
        if (!change && view === 'empty' && jobs[0]) await showRecord(jobs[0].id);
      }
    } catch (error) {
      if (!connected) {
        notice('暂时连不上 Codex。批注还在，点击右上角重新连接。', true);
        $('reconnect').hidden = false;
        $('primary').hidden = true;
        $('historyButton').hidden = true;
      } else notice('暂时无法读取记录，请点「修图记录」重试。', true);
    }
  }

  $('reconnect').onclick = async () => {
    $('reconnect').hidden = true;
    $('historyButton').hidden = false;
    notice();
    await connect();
  };
  $('historyButton').hidden = !embedded;
  $('previewOnly').hidden = embedded;
  controls();
  if (embedded) void connect();
})();
