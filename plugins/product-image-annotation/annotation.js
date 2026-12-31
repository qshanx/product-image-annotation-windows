(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const version = '0.4.49';
  const windowsKeys = /^Win/i.test(navigator.userAgentData?.platform || navigator.platform);
  for (const id of ['primary','followSend']) $(id).setAttribute('aria-keyshortcuts', windowsKeys ? 'Control+Enter' : 'Meta+Enter');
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
  // The MCP frame and its host handshake survive the swap. The old DOM stays
  // available until the new script has synchronously mounted the same edit.
  let targetVersion, switching = false, importing = 0;
  const lifecycle = new AbortController();
  const observers = [];
  const handoff = document.currentScript?.handoff;
  function listen(target, event, callback) {
    target.addEventListener(event, e => {
      if (!switching || event === 'message') callback(e);
    }, {signal:lifecycle.signal});
  }
  function observe(element, callback) {
    const observer = new ResizeObserver(callback);
    observers.push(observer);
    observer.observe(element);
  }
  function dispose() {
    lifecycle.abort();
    clearTimeout(scopeTimer);
    clearTimeout(batchTimer);
    for (const observer of observers) observer.disconnect();
    clearTimeout(versionTimer);
    clearTimeout(saveTimer);
    clearTimeout(pollTimer);
    cancelAnimationFrame(nextFrame);
  }
  if (handoff) handoff.dispose = dispose;

  function currentEdit() {
    return {view, slot, revision, photo, annotations, references, selected, drawingTool, drawingSizes, zoom,
      instruction:$('taskText').value, left:viewport.scrollLeft, top:viewport.scrollTop, scroll:window.scrollY,
      undoStack, redoStack, draftId, previousRequests, canDownload, nextRequest,
      record, recordImages, follow:$('followText').value, target:$('followTarget').value, runSelection,
      asset:['Notes','Original','Comparison','Result'].find(key => $('show'+key).getAttribute('aria-pressed') === 'true'),
      divider:$('compareSlider').value};
  }

  function resumeEdit(state) {
    connected = true;
    canDownload = state.canDownload;
    nextRequest = state.nextRequest;
    previousRequests = state.previousRequests;
    slot = state.slot;
    revision = state.revision;
    if (state.view === 'editor') {
      Object.assign(drawingSizes, state.drawingSizes);
      storedPhoto = state.photo;
      editPhoto(state.photo, state.annotations, state.references, state.instruction);
      if (annotations[state.selected]) openNote(state.selected, false, false);
      selectTool(state.drawingTool);
      draftId = state.draftId;
      undoStack.push(...state.undoStack);
      redoStack.push(...state.redoStack);
      zoom = state.zoom;
      sizeImage();
      viewport.scrollTo(state.left, state.top);
      if (JSON.stringify(annotations) !== JSON.stringify(state.annotations) ||
          references.length !== state.references.length || $('taskText').value !== state.instruction) throw Error('批注核对失败');
      saveLabel('已保留批注');
    } else if (state.view === 'run') {
      displayRecord(state.record, state.recordImages);
      if (followDraft) {
        followDraft.dirty = true;
        $('followText').value = state.follow;
        $('followTarget').value = state.target;
      }
      showAsset(({Notes:'notes', Original:'source', Comparison:'comparison', Result:'result'})[state.asset], state.runSelection);
      $('compareSlider').value = state.divider;
      updateDivider();
    } else showEmptyCanvas();
    controls();
    window.scrollTo(0, state.scroll);
  }

  function mountUpdate(ui) {
    const parsed = new DOMParser().parseFromString(ui.template, 'text/html');
    const source = parsed.querySelector('script[src="./annotation.js"]');
    if (!source || !parsed.getElementById('canvasVersion') || parsed.scripts.length !== 1) throw Error('画布不完整。');
    source.remove();
    const oldBody = document.body, oldHead = document.head;
    const script = document.createElement('script');
    const bridge = {state:currentEdit()};
    script.handoff = bridge;
    script.textContent = ui.script;
    try {
      document.head.replaceWith(parsed.head);
      document.body.replaceWith(parsed.body);
      document.body.append(script);
      if (bridge.version !== ui.version || !bridge.activate) throw Error('新版未能加载。');
    } catch (error) {
      bridge.dispose?.();
      document.head.replaceWith(oldHead);
      document.body.replaceWith(oldBody);
      window.scrollTo(0, bridge.state.scroll);
      throw error;
    } finally {
      delete script.handoff;
    }
    dispose();
    void bridge.activate(ui.token);
    bridge.state = null;
  }

  async function acknowledge(token) {
    try {
      const count = view === 'editor' ? annotations.length : 0;
      const result = await callTool('product_image_canvas_update', {action:'commit',token});
      if (result.structuredContent?.version !== version) throw Error('画布版本未确认');
      const status = $('updateResult');
      status.textContent = '已更新至 v' + version + (count ? ' · 已保留 ' + count + ' 处批注' : '');
      setTimeout(() => { status.textContent = ''; }, 4000);
      void checkLocalVersion();
    } catch {
      notice('本页已切换，重新打开时请核对版本。');
    }
  }
  versionButton.addEventListener('click', async event => {
    if (!targetVersion) return;
    if (waitingLogo) {event.preventDefault();notice('请先使用或移除待用参考图，再切换版本。');return;}
    if (photos.length || batch.open) {event.preventDefault();notice('请先完成批量修图或移除待发图片。');return;}
    event.preventDefault();
    if (switching) return;
    if (busy || composing || gesture || adjustment || pan || pinch || importing || pendingReferences ||
        transmitting || exporting || loadingStatus || recordImages.loading || document.querySelector('dialog[open]')) {
      return notice('请先完成当前操作，再点箭头切换。');
    }
    const target = targetVersion;
    switching = true;
    clearTimeout(versionTimer);
    clearTimeout(pollTimer);
    if (versionPanel.matches(':popover-open')) versionPanel.hidePopover();
    document.body.inert = true;
    versionButton.textContent = '切换中…';
    try {
      await flushDraft();
      await followDraft?.saving;
      if ((view === 'editor' && (!revision || saveTimer || $('saveStatus').hasAttribute('data-error'))) || followDraft?.failed)
        throw Error('草稿未保存，请保存后重试。');
      if (pending.size) throw Error('正在读取画布，请稍后再试。');
      const ui = (await callTool('product_image_canvas_update', {action:'load',target}, 25000)).structuredContent;
      if (!ui?.token || ui.version !== target || !newer(ui.version)) throw Error('新版尚未就绪。');
      mountUpdate(ui);
    } catch (error) {
      switching = false;
      document.body.inert = false;
      versionButton.textContent = 'v' + version;
      notice('未切换，当前内容已保留。' + error.message, true);
      if (view === 'run') schedulePoll();
      versionTimer = setTimeout(checkLocalVersion, 30000);
    }
  });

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
    if (checking || switching || lifecycle.signal.aborted || !embedded) return;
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
      targetVersion = [running, cached].filter(newer).sort((a,b) => b.localeCompare(a,'en',{numeric:true}))[0];
      const available = Boolean(targetVersion);
      versionButton.toggleAttribute('data-update', available);
      versionButton.title = available ? '保留当前内容，切换到 v' + targetVersion : '查看更新状态';
      retryUpdate.hidden = update === 'checking' || available;
      retryUpdate.textContent = ['current','local','pending'].includes(update) ? '检查更新' : '重试';
      if (available) {
        info.textContent = '已下载 v' + targetVersion + '，点左上角箭头保留内容并切换。';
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
    } finally {
      checking = false;
      retryUpdate.disabled = false;
      if (!switching && !lifecycle.signal.aborted && info.textContent !== updateMessages.checking)
        versionTimer = setTimeout(checkLocalVersion, 30000);
    }
  }
  retryUpdate.onclick = () => checkLocalVersion(true);
  setupUpdate.onclick = async () => {
    if (setupUpdate.disabled || setupUpdate.hidden) return;
    setupUpdate.disabled = true;
    const text = '请检查商品图标注的安装来源。仅在确认是此插件的本地安装后，按 https://github.com/qshanx/product-image-annotation-' + (windowsKeys ? 'windows' : 'mac') + ' 的 README 接入官方自动更新。保留草稿、修图记录和其他插件，遇到不同来源先停止。核对来源、版本和启用状态并告诉我结果。';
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
  const maxImportBytes = 32 * 1024 * 1024;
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
    smart: '点商品内部选主体，再用涂选或擦除微调。',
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
  let waitingLogo;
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
  let requestingSplit = false;
  let draftId;
  let record;
  let recordImages = {};
  let runSelection = null;
  let transmitting = false;
  let pollTimer;
  let loadingStatus = false;
  let hostId, hostGallery = false, galleryOrigin, gallerySelection;
  let interacted = false;
  for (const event of ['pointerdown','keydown','input','paste','drop']) listen(document,event,() => { interacted = true; });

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
    if (selected !== null) openNote(null);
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
    const scene = scenePrefix.exec(instruction)?.[1];
    const missing = annotations.flatMap((item, index) => !isProtected(item) && !item.text.trim() &&
      (!instruction || (scene && !wholeImage(item))) ? [index] : []);
    const count = annotations.length;
    const edits = annotations.filter(item => !isProtected(item)).length;
    const onlyProtection = count && !edits && !scene;
    $('sceneStart').hidden = !!scene;
    $('sceneStyle').hidden = !scene;
    $('sceneStart').disabled = $('sceneStyle').disabled = busy || composing;
    if (scene) {
      $('sceneStyle').value = scene;
      if ($('sceneStyle').selectedIndex < 0) $('sceneStyle').value = '自定义';
    }
    const customEmpty = instruction === '智能场景｜自定义';
    const invalid = customEmpty || onlyProtection || (!instruction && !count) || missing.length > 0;
    $('taskLabel').textContent = scene ? '场景要求' : count ? '共用要求（选填）' : '整图要求';
    const whole = !count || annotations.some(wholeImage);
    start.hidden = !embedded || !$('reconnect').hidden || view !== 'editor';
    $('sendLabel').textContent = busy ? '发送中…' : importing || pendingReferences ? '读取中…' : !connected ? '连接中…'
      : customEmpty ? '请写场景' : scene ? missing.length ? '请填批注' : whole ? '生成场景' : '场景＋批注' : whole ? '整图发送'
      : edits > 1 && !invalid ? '发送 ' + edits + ' 处修改' : '发送';
    start.disabled = busy || importing > 0 || pendingReferences > 0 || !connected || invalid || composing || Boolean(gesture || adjustment || touchTransform || pan);
    start.title = customEmpty ? '请在自定义下方描述想要的场景。' : onlyProtection ? '请框出要修改的地方'
      : invalid ? '请先写修改要求' : scene && !whole ? '一次发送场景和全部批注' : (windowsKeys ? '发送给 Codex（Ctrl + Enter）' : '发送给 Codex（⌘ + Enter）');
    $('exportTools').hidden = $('download').hidden = !embedded || view !== 'run' || record?.status !== 'complete';
    $('prompts').disabled = busy || isProtected(annotations[selected]);
    $('followPrompts').disabled = busy || transmitting;
    const target = missing.find(index => selected === null || index > selected) ?? missing[0];
    const jump = $('missingNote');
    jump.hidden = !missing.length || count === 1;
    $('remaining').textContent = missing.length + ' 处待填';
    jump.title = missing.length ? '跳到第 ' + (target + 1) + ' 处，跳过保护区' : '';
    jump.disabled = busy;
    jump.onclick = () => { if (target !== undefined) openNote(target, true); };
    const hint = $('inputHint');
    hint.textContent = onlyProtection ? '再框出要修改的地方' : count > 1 || (count && selected === null) ? ''
      : invalid ? (count ? '修改这处' : '框选局部，或写整图要求') : whole ? '整图要求' : '修改要求';
    hint.toggleAttribute('data-required', Boolean(onlyProtection));
    $('returnNote').hidden = count !== 1 || selected !== null;
    $('quickFocus').hidden = !annotations[selected] || wholeImage(annotations[selected]);
    $('quickFocus').disabled = busy || composing;
    $('quickSplit').hidden = view !== 'editor' || !connected || !!(count || references.length || pendingReferences);
    $('quickSet').hidden=view!=='editor'||!connected||!!(count||pendingReferences);
    $('quickSet').disabled=busy||composing||importing>0||batchLocked;
    $('quickSplit').disabled = busy || composing || importing > 0 || requestingSplit;
    for (const [index, entry] of Array.from($('notes').children).entries()) {
      entry.firstElementChild.toggleAttribute('data-missing', missing.includes(index));
    }
    $('undo').disabled = busy || !undoStack.length;
    $('redo').disabled = busy || !redoStack.length;
    $('whole').disabled = busy || !!annotations.length;
    $('vecCurrent').hidden=$('vecBegin').hidden=$('beginBatch').hidden=!connected;
    $('beginBatch').textContent=photos.length?'继续批量修图 · '+photos.length+' 张':'批量修图';
    $('historyButton').disabled = busy || transmitting || importing > 0 || pendingReferences > 0 || !connected;
    $('drop').disabled = importing > 0;
    $('beginBatch').disabled = $('vecBegin').disabled = importing > 0 || Boolean(waitingLogo);
    $('newImage').hidden = view === 'empty';
    $('allResults').disabled = $('newImage').disabled = busy || transmitting || importing > 0 || pendingReferences > 0 || Boolean(gesture || adjustment || pan || touchTransform) || (embedded && !connected);
    for (const name of ['editAgain', 'editResult']) $(name).disabled = busy || transmitting;
    $('showResult').disabled = $('showComparison').disabled = !recordImages.result;
    $('previous').disabled = busy || transmitting;
    $('followText').disabled = $('followTarget').disabled = busy || transmitting;
    $('followSend').disabled = busy || transmitting || !connected || composing || !$('followText').value.trim()
      || (!$('followTarget').hidden && !$('followTarget').value);
    for (const name of ['toggleRole', 'moreButton', 'replace', 'taskText', 'noteText', 'addReference', 'removeReference', 'removeNote', 'reverse', 'size', 'angle', 'resetAngle']) $(name).disabled = busy;
    for (const button of tools) button.disabled = busy || (button.dataset.tool === 'erase' && annotations[selected]?.tool !== 'brush');
    $('adjustNote').disabled = $('moveBrush').disabled = $('doneNote').disabled = busy;
    $('addReference').disabled = busy || importing > 0 || references.length >= maxReferences;
    $('replace').disabled = busy || importing > 0 || pendingReferences > 0;
    for (const control of $('referenceCard').querySelectorAll('button,select')) control.disabled = busy;
    const targetField = $('noteInput').hidden ? $('taskText') : $('noteText');
    $('reusePrompt').hidden = !previousRequests.length || targetField.readOnly || !!targetField.value.trim();
    $('reusePrompt').disabled = busy || composing;
  }

  function show(next) {
    view = next;
    if (waitingLogo && next !== 'empty') holdLogo();
    $('editTools').hidden = next !== 'editor';
    $('compare').hidden = next !== 'run';
    $('saveStatus').hidden = true;
    $('discardDraft').hidden = !embedded || view !== 'editor';
    $('galleryBack').hidden = next !== 'editor' || !galleryOrigin || photo?.from?.id !== gallerySelection;
    if (next !== 'gallery') $('galleryGrid').replaceChildren();
    for (const name of ['empty', 'editor', 'run', 'gallery']) $(name).hidden = name !== view;
    const image = view === 'run' ? record : photo;
    $('fileName').hidden = view === 'empty' || view === 'gallery' || !image;
    $('fileName').textContent = image ? image.name + ' · ' + image.width + ' × ' + image.height : '';
    $('fileName').title = $('fileName').textContent;
    $('fileName').parentElement.title = $('fileName').textContent;
    if (view !== 'run') { clearTimeout(pollTimer); clearTimeout(batchTimer); if (pendingRecord) markSwitch(null); }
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

  async function imageFormat(file) {
    const h = String.fromCharCode(...new Uint8Array(await file.slice(0, 32).arrayBuffer()));
    if (h.startsWith('\x89PNG\r\n\x1a\n')) return 'png';
    if (h.startsWith('\xff\xd8\xff')) return 'jpeg';
    if (h.startsWith('RIFF') && h.slice(8, 12) === 'WEBP') return 'webp';
    if (h.startsWith('BM')) return 'bmp';
    if (/^GIF8[79]a/.test(h)) return 'gif';
    if (h.slice(4, 8) === 'ftyp' && h.includes('avif')) return 'avif';
    return '';
  }

  // Only the working copy crosses the MCP bridge. Keep the original file untouched.
  async function workingPhoto(file, format, width, height, limit, decoded) {
    const ratio = Math.min(1, Math.sqrt(limit / (width * height)), 16383 / Math.max(width, height));
    const surface = document.createElement('canvas');
    surface.width = Math.max(1, Math.floor(width * ratio));
    surface.height = Math.max(1, Math.floor(height * ratio));
    const bitmap = decoded || await createImageBitmap(file, {resizeWidth:surface.width, resizeHeight:surface.height, resizeQuality:'high'});
    try {
      const ctx = surface.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, 0, 0, surface.width, surface.height);
      const encode = (type, quality=.96) => new Promise(resolve => surface.toBlob(resolve, type, quality));
      let blob = await encode('image/png');
      // Try a full quality copy before reducing quality or dimensions.
      if (!blob || blob.size > maxBytes) blob = await encode('image/webp', 1);
      if (!blob || blob.size > maxBytes) blob = await encode('image/webp');
      // Very noisy photos may still be larger than the per-image transport budget.
      // Redraw from the decoded bitmap, never from an already compressed result.
      if (blob && blob.size > maxBytes) {
        const down = .94 * Math.sqrt(maxBytes / blob.size);
        surface.width = Math.max(1, Math.floor(surface.width * down));
        surface.height = Math.max(1, Math.floor(surface.height * down));
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(bitmap, 0, 0, surface.width, surface.height);
        blob = await encode('image/webp');
      }
      if (!blob || blob.size > maxBytes) throw new Error('处理后仍超过 8 MB，请先缩小图片。原文件未更改。');
      const effects = [];
      if (format === 'gif') effects.push('取首帧');
      if (surface.width !== width || surface.height !== height) effects.push('缩放');
      effects.push(blob.type === 'image/png' ? (format === 'png' ? '重新编码为 PNG' : '转 PNG') : '压缩为 WebP');
      return {url:await readImage(blob),width:surface.width,height:surface.height,
        adapted:effects.join('、') + ' · ' + surface.width + ' × ' + surface.height};
    } finally {
      bitmap.close();
      surface.width = surface.height = 0;
    }
  }

  // Some hosts block blob: previews. Avoid base64-encoding the entire input
  // just for sizing an oversized PNG. Only decode directly when IHDR fits.
  async function decodeWorkingPng(file, limit) {
    const head = new DataView(await file.slice(0, 24).arrayBuffer());
    if (head.byteLength < 24 || head.getUint32(12) !== 0x49484452) return;
    const width = head.getUint32(16), height = head.getUint32(20);
    if (!width || !height || width * height > limit || Math.max(width, height) > 16383) return;
    return createImageBitmap(file);
  }

  async function localPhoto(file, limit = maxPixels, logo = false) {
    if (!file?.size) throw new Error('图片为空，请重新选择。');
    if (file.size > maxImportBytes) throw new Error('每张图片最多 32 MB，请先缩小文件。');
    const format = await imageFormat(file);
    const native = ['png','jpeg','webp'].includes(format);
    if (logo && !native) throw new Error('LOGO 请选择 PNG、JPG 或 WebP 图片。');
    if (!format) throw new Error('请选择 PNG、JPG、WebP、BMP、AVIF 或 GIF 图片。');
    const name = file.name || '粘贴的图片';
    const data = file.type === 'image/'+format ? file : file.slice(0, file.size, 'image/'+format);
    const url = native && file.size <= maxBytes ? await readImage(data) : '';
    const image = new Image();
    const src = url || URL.createObjectURL(data);
    let decoded;
    try {
      await new Promise((resolve, reject) => {
        image.onload = resolve;
        image.onerror = async () => {
          if (url || image.src !== src) return reject(new Error('图片损坏或当前画布无法读取，请先转为 PNG 或 JPG。'));
          if (format === 'png') {
            decoded = await decodeWorkingPng(data, limit).catch(() => null);
            if (decoded) return resolve();
          }
          readImage(data).then(result => { image.src = result; }, reject);
        };
        image.src = src;
      });
      // Use browser-oriented dimensions, including any EXIF rotation.
      if (decoded) return {name, ...await workingPhoto(data, format, decoded.width, decoded.height, limit, decoded)};
      const width = image.naturalWidth, height = image.naturalHeight;
      const largeArtwork=logo||limit===maxReferencePixels;
      if (largeArtwork && width*height>100_000_000) throw new Error('图片超过 1 亿像素，请先缩小尺寸。');
      if (logo && url) return {url,name,width,height};
      if (url && width * height <= limit) {
        await image.decode();
        return {url, name, width, height};
      }
      if (largeArtwork && (logo || width*height>64_000_000))
        return {name,...await workingPhoto(data,format,width,height,4_000_000)};
      if (width * height > 64_000_000) throw new Error('图片超过 6400 万像素，请先缩小尺寸。');
      return {name, ...await workingPhoto(data, format, width, height, limit)};
    } catch (error) {
      if (error instanceof DOMException) throw new Error('图片解码失败，请先转为 PNG 或 JPG。');
      throw error;
    } finally {
      if (!url) URL.revokeObjectURL(src);
    }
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
  listen(document, 'visibilitychange', () => { if (document.hidden) void flushDraft(); });
  listen(window, 'pagehide', flushDraft);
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
    if (busy || transmitting || importing || pendingReferences || !files.length || batch.open) return;
    if (view === 'empty' && waitingLogo && files.length !== 1) return notice('已准备好参考图，请只添加一张商品主图。',true);
    if (files.length !== 1) return connected ? openBatch(files) : notice('批量修图需在 Codex 打开。',true);
    const generation = ++change;
    const label = $('drop').querySelector('strong');
    const idle = label.textContent;
    try {
      ++importing;
      label.textContent = '正在读取图片…';
      controls();
      const next = await localPhoto(files[0]);
      if (view === 'empty') await saving;
      if (generation !== change || !(await allowReplace()) || generation !== change) return;
      const ref = view === 'empty' && waitingLogo;
      editPhoto(next, [], ref ? [ref] : []);
      changed();
      if (next.adapted) notice('工作图已' + next.adapted + '，原文件未更改。');
    } catch (error) {
      if (generation === change) notice(error.message, true);
    } finally { label.textContent = idle; --importing; controls(); }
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

  const vector = $('vector');
  const stage = $('vecStage');
  let sourceLogo, drawing, vectorBusy=false;
  let vectorReceipt;
  function savedVector(receipt) {
    vectorReceipt = receipt;
    $('vecReceipt').hidden = !receipt;
    $('vecPath').textContent = receipt?.path || '';
    $('vecSaved').textContent = receipt ? '已保存 · ' + receipt.path.split(/[/\\]/).pop() : '';
    if (receipt) requestAnimationFrame(() => $('vecReceipt').scrollIntoView({block:'nearest'}));
  }
  async function openSavedVector(action) {
    if (!vectorReceipt || vectorBusy) return;
    vectorLock(true);
    try {
      await callTool('open_product_vector',{token:vectorReceipt.token, action},15000);
      vectorMessage('');
    } catch (e) { vectorMessage(e.message,true); }
    finally { vectorLock(false); }
  }
  $('vecReveal').onclick = () => openSavedVector('reveal');
  $('vecOpen').onclick = () => openSavedVector('open');
  $('vecCopy').onclick = async () => {
    const receipt = vectorReceipt;
    if (!receipt) return;
    try { await navigator.clipboard.writeText(receipt.path); }
    catch {
      if (receipt !== vectorReceipt) return;
      const range = document.createRange();
      range.selectNodeContents($('vecPath'));
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      try { if (!document.execCommand('copy')) throw Error(); }
      catch { return vectorMessage('已选中路径，请按 ⌘C 或 Ctrl+C 复制。'); }
      getSelection().removeAllRanges();
    }
    if (receipt === vectorReceipt) vectorMessage('路径已复制。');
  };
  function holdLogo(ref) {
    waitingLogo = ref;
    $('waitingLogo').hidden = !ref;
    if (ref) $('waitingPreview').src = ref.url;
    else $('waitingPreview').removeAttribute('src');
    controls();
  }
  $('waitingRemove').onclick = () => holdLogo();
  $('vecUse').onclick = async () => {
    if (!drawing || vectorBusy || busy || pendingReferences || importing) return;
    if (view === 'editor' && references.length >= maxReferences)
      return vectorMessage('每单最多 4 张参考图，请先移除一张。',true);
    const generation = change;
    vectorLock(true);
    vectorMessage('正在生成参考图…');
    try {
      const name = sourceLogo.name.replace(/\.[^.]*$/,'') + '-矢量.svg';
      const ref = await designReference(new File([drawing.svg],name,{type:'image/svg+xml'}));
      if (generation !== change) return vectorMessage('商品已切换，请重新选择。',true);
      ref.purpose = 'LOGO';
      if (view === 'editor' && photo) {
        references.push(ref);
        renderReference();
        changed();
        notice('已添加为参考图 ' + references.length + '，可点击缩略图修改用途。');
      } else {
        if (view === 'run') {
          if (record) rememberRequests(record);
          ++change;
          showEmptyCanvas();
        }
        holdLogo(ref);
      }
      vector.close();
    } catch (e) { vectorMessage(e.message,true); }
    finally { vectorLock(false); }
  };

  function vectorMessage(text, error=false) {
    $('vecMsg').textContent=text;
    $('vecMsg').toggleAttribute('data-error',error);
  }
  let sampling=false, reviewIndex=-1, sampleStart;
  function imageBox() {
    const width=$('vecImg').clientWidth,height=$('vecImg').clientHeight;
    const scale=Math.min(width/drawing.width,height/drawing.height);
    return {scale,x:(width-drawing.width*scale)/2,y:(height-drawing.height*scale)/2};
  }
  function showSpot(center=false) {
    const r=drawing?.review?.[reviewIndex],ring=$('vecRing');
    ring.hidden=!r || sampling;
    if(ring.hidden)return;
    const box=imageBox(),x=box.x+(r.x+.5)*box.scale,y=box.y+(r.y+.5)*box.scale;
    ring.style.left=x+'px';ring.style.top=y+'px';
    if(center) {
      stage.scrollLeft=x-stage.clientWidth/2;
      stage.scrollTop=y-stage.clientHeight/2;
    }
  }
  function vectorView(mode) {
    for(const b of $('vecTabs').children)b.setAttribute('aria-pressed',String(mode===b.dataset.mode));
    $('vecImg').src = mode==='src' ? sourceLogo.url : mode==='svg'
      ? 'data:image/svg+xml;base64,'+btoa(drawing.svg) : 'data:image/png;base64,'+drawing.diff;
    if(mode!=='src')sampling=false;
    $('vecSample').textContent=sampling?'取消取色':'取原色';
    $('vecSample').setAttribute('aria-pressed',String(sampling));
    stage.toggleAttribute('data-sample',sampling);
    const ratio=drawing.changed/drawing.pixels*100;
    const edited=drawing.inks.some((v,i)=>v!==drawing.original[i]);
    const spots=drawing.review||[],spot=spots[reviewIndex];
    $('vecInspect').hidden=!spots.length || sampling;
    $('vecInspect').textContent=spot?'下一处 '+(reviewIndex+1)+'/'+spots.length:'定位疑点';
    $('vecCheck').toggleAttribute('data-warning',!sampling && !edited && (ratio>3 || spots.length>0));
    const hint=mode==='diff'?'红色为通道差超过 24，橙色为局部偏色，蓝色为疑似断线。':
      edited?'颜色已锁定，差异含调色。':drawing.adaptive?'已拟合色层，改渐变色会替换为实色。':drawing.lossy?'压缩图颜色为估算值。':'';
    const risk=spot?(spot.kind?'检查圈内线条是否断开。':'检查圈内颜色。'):
      spots.length?'请定位复核细线和颜色。':edited?'':'请放大核对细节。';
    const sampleHint=drawing.inkGroups.some(g=>g.before)
      ? '点击原图实色区域取色，已统一的颜色会整组更新。'
      : '点击原图实色区域，将对应色层锁定为该像素的颜色。';
    $('vecCheck').textContent=sampling?sampleHint:
      '差异 '+ratio.toFixed(2)+'%。'+hint+risk;
    showSpot();
  }
  $('vecSample').onclick=()=>{
    sampling=!sampling;
    vectorMessage('');
    vectorView(sampling?'src':'svg');
  };
  $('vecInspect').onclick=()=>{
    reviewIndex=(reviewIndex+1)%drawing.review.length;
    stage.setAttribute('data-large','');
    $('vecZoom').textContent='还原';
    vectorView('svg');
    showSpot(true);
  };
  new ResizeObserver(()=>showSpot()).observe(stage);
  function setVectorInk(index,ink) {
    const inks=drawing.inks.slice();
    inks[index]=ink;
    const groups=drawing.inkGroups.map(group=>{
      if(!group.indices.includes(index))return group;
      if(!group.before)return {...group,picked:index};
      for(const i of group.indices)inks[i]=ink;
      return group;
    });
    return convertLogo(sourceLogo,inks,{groups});
  }
  function toggleInkGroup(group,ink) {
    const inks=drawing.inks.slice();
    const before=group.before?null:group.indices.map(i=>inks[i]);
    const groups=drawing.inkGroups.map(g=>g===group?{...g,before}:g);
    group.indices.forEach((i,n)=>{inks[i]=group.before?group.before[n]:ink;});
    return convertLogo(sourceLogo,inks,{groups});
  }
  async function pickSourceInk(event) {
    if(!sampling || vectorBusy || !sampleStart || Math.hypot(event.clientX-sampleStart.x,event.clientY-sampleStart.y)>4)return;
    const img=$('vecImg'),rect=img.getBoundingClientRect(),box=imageBox();
    const x=Math.floor((event.clientX-rect.left-box.x)/box.scale);
    const y=Math.floor((event.clientY-rect.top-box.y)/box.scale);
    if(x<0 || y<0 || x>=drawing.width || y>=drawing.height)return;
    const current=drawing;
    try {
      // Identify the underlying path even if two inks were set to the same RGB.
      let id=0;
      const map=new Image();
      map.src='data:image/svg+xml;base64,'+btoa(current.svg.replace(/fill="(?:#[a-f0-9]{6}|url\(#r\d+\))"/gi,()=>
        'fill="rgb('+(++id*18)+',0,0)"'));
      await Promise.all([map.decode(),img.decode()]);
      if(!sampling || current!==drawing || vectorBusy || !vector.open)return;
      const ctx=document.createElement('canvas').getContext('2d',{willReadFrequently:true});
      function pixel(src) {
        ctx.clearRect(0,0,1,1);
        ctx.drawImage(src,-x,-y,drawing.width,drawing.height);
        return ctx.getImageData(0,0,1,1).data;
      }
      const layer=pixel(map),color=pixel(img),index=layer[0]/18-1;
      if(layer[3]!==255 || !current.inks[index] || color[3]!==255) {
        return vectorMessage('请点在实色区域内部，避开边缘和透明处。',true);
      }
      const ink='#'+Array.from(color.slice(0,3),v=>v.toString(16).padStart(2,'0')).join('').toUpperCase();
      if(await setVectorInk(index,ink))vectorMessage('已锁定原图颜色 '+ink+'，保存时沿用。');
    } catch {vectorMessage('暂时无法取色，请点击下方色块直接修改。',true);}
  }
  stage.onclick=pickSourceInk;
  function vectorUpdate() {
    reviewIndex=-1;sampling=false;
    $('vecWork').hidden=false;
    $('vecPick').hidden=true;
    $('vecMeta').textContent=(drawing.scaled||sourceLogo.adapted?'工作图 ':'')+drawing.width+' × '+drawing.height+' · '+
      (drawing.gradients?.length?'矢量路径＋渐变':new Set(drawing.inks).size+' 色 · 纯路径');
    const actions=$('vecGroups');
    actions.replaceChildren();
    if(drawing.inkGroups.length)actions.append('全图');
    for(const group of drawing.inkGroups) {
      const ink=drawing.inks[group.picked??group.target];
      const button=document.createElement('button'),swatch=document.createElement('span');
      swatch.style.backgroundColor=ink;
      button.dataset.group=group.name;
      button.toggleAttribute('data-merged',!!group.before);
      button.append(swatch,(group.before?'撤销统一':'统一')+group.name);
      button.title=group.before?'恢复统一前的'+group.name+'，其他颜色不变':
        '将全图 '+group.indices.length+' 个色层统一为 '+ink+'，也可先取原色或调整色块';
      button.onclick=()=>toggleInkGroup(group,ink);
      actions.append(button);
    }
    const colors=$('vecColors');
    colors.replaceChildren();
    drawing.inks.forEach((ink,i)=>{
      const group=drawing.inkGroups.find(g=>g.before && g.indices.includes(i));
      if(group && i!==group.indices[0])return;
      const label=document.createElement('label');
      const input=document.createElement('input');
      input.type='color';
      input.value=ink;
      input.setAttribute('aria-label','调整颜色 '+ink);
      const locked=!!group || ink!==drawing.original[i];
      label.toggleAttribute('data-locked',locked);
      label.title=group?'已统一'+group.name+'，调整或取色会同步更新全图 '+group.indices.length+' 个色层':
        locked?'已锁定 '+ink+'，原色 '+drawing.original[i]:'调整颜色，保留路径';
      if(group)label.dataset.group=group.name;
      label.append(input,group?group.name+' '+ink:ink);
      colors.append(label);
      input.onchange=()=>{
        const color=input.value;
        input.value=ink;
        void setVectorInk(i,color);
      };
    });
    if(drawing.inks.some((v,i)=>v!==drawing.original[i]) || drawing.inkGroups.some(g=>g.before || g.picked!==undefined)) {
      const reset=document.createElement('button');
      reset.textContent='还原颜色';
      reset.onclick=()=>convertLogo(sourceLogo,drawing.original);
      colors.append(reset);
    }
    vectorView('svg');
  }
  function vectorLock(lock) {
    vectorBusy=lock;
    for (const field of vector.querySelectorAll('button,input,select'))field.disabled=lock;
  }
  async function convertLogo(input,inks,{format,groups}={}) {
    if(vectorBusy || !input) return;
    vectorLock(true);
    savedVector();
    vectorMessage(format?'正在保存…':'正在提取轮廓，核对原图…');
    try {
      const logo=input instanceof File ? await localPhoto(input,4000000,true) : input;
      const args={name:logo.name,inks,format,digest:format?drawing.digest:undefined};
      if(logo.from)args.from=logo.from;
      else args.source=encoded(logo.url);
      const result=(await callTool('vectorize_product_logo',args,120000)).structuredContent;
      if(format){
        savedVector(result);
        vectorMessage('');
        return;
      }
      if(logo!==sourceLogo){
        stage.removeAttribute('data-large');
        $('vecZoom').textContent='放大 4×';
      }
      sourceLogo={...logo,url:result.originalUrl || logo.url};
      drawing={...result,inkGroups:groups??result.inkGroups??[]};
      vectorUpdate();
      vectorMessage('');
      return true;
    } catch (e) {
      if (input!==sourceLogo && !format) {
        drawing=sourceLogo=null;
        $('vecImg').removeAttribute('src');
        $('vecWork').hidden=true;
        $('vecPick').hidden=false;
      }
      vectorMessage(e.message,true);
    } finally { vectorLock(false); }
  }
  function vectorFiles(files) {
    if(files.length!==1)return vectorMessage('请一次选一张 LOGO。',true);
    void convertLogo(files[0]);
  }
  function openVector(input) {
    if(busy || transmitting || importing || pendingReferences || vector.open) return;
    if(!connected)return notice('请在 Codex 内打开正式画布。',true);
    moreMenu.hidePopover();
    $('exportMenu').hidePopover();
    vectorMessage('');
    vector.showModal();
    if(input)void convertLogo(input);
  }
  $('vecPick').onclick=$('vecChange').onclick=fileInput('vecFile',vectorFiles);
  $('vecBegin').onclick=()=>openVector();
  $('vecCurrent').onclick=()=>openVector(photo);
  $('vecFinal').onclick=()=>openVector({name:record.name,from:{id:record.id,asset:'result'}});
  $('vecClose').onclick=()=>vector.close();
  vector.oncancel=e=>{if(vectorBusy)e.preventDefault();};
  vector.onclose=()=>{
    savedVector();
    drawing=sourceLogo=null;
    sampling=false;reviewIndex=-1;sampleStart=null;
    $('vecImg').removeAttribute('src');
    $('vecWork').hidden=true;
    $('vecPick').hidden=false;
  };
  for(const b of $('vecTabs').children)b.onclick=()=>vectorView(b.dataset.mode);
  $('vecFormat').onchange=()=>{ savedVector(); $('vecSave').textContent='保存 '+$('vecFormat').value;vectorMessage(''); };
  $('vecSave').onclick=()=>convertLogo(sourceLogo,drawing.inks,{format:$('vecFormat').value.toLowerCase()});
  $('vecZoom').onclick=()=>{
    const large=stage.toggleAttribute('data-large');
    reviewIndex=-1;
    showSpot();
    if(drawing.review?.length)vectorView($('vecTabs').querySelector('[aria-pressed=true]').dataset.mode);
    $('vecZoom').textContent=large?'还原':'放大 4×';
    stage.scrollLeft=(stage.scrollWidth-stage.clientWidth)/2;
    stage.scrollTop=(stage.scrollHeight-stage.clientHeight)/2;
  };
  stage.onpointerdown=e=>{
    sampleStart={x:e.clientX,y:e.clientY};
    if(!stage.hasAttribute('data-large') || e.button!==0)return;
    stage.setPointerCapture(e.pointerId);
    const x=stage.scrollLeft+e.clientX,y=stage.scrollTop+e.clientY;
    stage.onpointermove=m=>{stage.scrollLeft=x-m.clientX;stage.scrollTop=y-m.clientY;};
    stage.onlostpointercapture=()=>{stage.onpointermove=null;};
  };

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

  const designKind = file => /\.(svg|pdf|ai|psd)$/i.exec(file.name)?.[1].toLowerCase() ||
    ({'application/pdf':'pdf','image/svg+xml':'svg','image/vnd.adobe.photoshop':'psd'})[file.type];
  const pagePicker = $('designPages');
  function chooseDesignPage(name, first, render) {
    const number = $('designNumber'), preview = $('designPreview'), status = $('designStatus');
    let current = first, selected, loading = false;
    $('designName').textContent = name;
    number.max = $('designTotal').textContent = first.pages;
    function refresh() {
      preview.src = current.url;
      number.value = current.page;
      $('designPrev').disabled = loading || current.page === 1;
      $('designNext').disabled = loading || current.page === first.pages;
      number.disabled = $('designAccept').disabled = loading;
      status.textContent = loading ? '正在读取…' : current.width + ' × ' + current.height;
      $('designAccept').textContent = '使用第 ' + current.page + ' 页';
    }
    async function go(page) {
      if (loading) return;
      if (!Number.isInteger(page) || page < 1 || page > first.pages || page === current.page) return refresh();
      loading = true;
      refresh();
      try {
        const next = await render(page);
        if (pagePicker.open && pagePicker.onclose === close) current = next;
      } catch (e) {
        if (pagePicker.onclose === close) {
          loading = false;
          refresh();
          status.textContent = e.message;
          $('designAccept').disabled = true;
        }
        return;
      }
      loading = false;
      if (pagePicker.onclose === close) refresh();
    }
    let finish;
    const result = new Promise(resolve => { finish = resolve; });
    function close() {
      preview.removeAttribute('src');
      number.onchange = number.onkeydown = pagePicker.onclose = null;
      for (const id of ['designPrev','designNext','designCancel','designAccept']) $(id).onclick = null;
      finish(selected);
    }
    pagePicker.onclose = close;
    number.onchange = () => go(number.valueAsNumber);
    number.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); void go(number.valueAsNumber); } };
    $('designPrev').onclick = () => go(current.page - 1);
    $('designNext').onclick = () => go(current.page + 1);
    $('designCancel').onclick = () => pagePicker.close();
    $('designAccept').onclick = () => { if (!loading) { selected = current; pagePicker.close(); } };
    refresh();
    pagePicker.showModal();
    return result;
  }

  async function designReference(file) {
    if (!file.size || file.size > maxImportBytes) throw Error('请选择非空且不超过 32 MB 的设计稿。');
    const kind = designKind(file);
    let token;
    const send = (action, args) => callTool('product_design_reference', {action,token,...args}, 35000);
    const render = async page => {
      const response = await send('render',{page});
      return {...response.structuredContent, url:imageUrl(response)};
    };
    try {
      const block = 3 * 1024 * 1024;
      for (let offset=0; offset<file.size; offset+=block) {
        const data = encoded(await readImage(file.slice(offset,offset+block)));
        const response = await send('append',{kind,offset,data});
        token = response.structuredContent.token;
        if (response.structuredContent.size !== Math.min(file.size,offset+block)) throw Error('设计稿未传完整，请重试。');
      }
      const first = await render(1);
      const pic = first.pages > 1 ? await chooseDesignPage(file.name,first,render) : first;
      if (!pic) return;
      const suffix = first.pages > 1 ? ' · 第 ' + pic.page + ' 页' : '';
      return {name:file.name + suffix, url:pic.url, width:pic.width, height:pic.height,
        adapted:kind === 'psd' ? '读取 PSD 合成图' : '渲染 ' + kind.toUpperCase() + suffix};
    } finally {
      if (token) void send('close',{}).catch(() => {});
    }
  }

  function addReferences(files, replace) {
    if (view !== 'editor' || busy || importing || !files.length) return;
    const generation = change;
    ++pendingReferences;
    controls();
    referenceQueue = referenceQueue.then(async () => {
      if (generation !== change || view !== 'editor') return;
      if (!replace && references.length + files.length > maxReferences) throw new Error('每单最多 4 张参考图，请减少数量后再添加。');
      if (replace && files.length !== 1) throw new Error('请一次更换一张参考图。');
      const next = [];
      for (const file of files) {
        const design = designKind(file);
        if (design) {
          if (referenceDialog.open) $('refError').hidden = true;
          else notice('正在本机读取 ' + design.toUpperCase() + '…');
        }
        const ref = design ? await designReference(file) : await localPhoto(file, maxReferencePixels);
        if (!ref) { referenceError(); return; }
        next.push({...ref, purpose:''});
      }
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
      const notes = next.filter(ref => ref.adapted).map(ref => ref.adapted);
      if (notes.length && !referenceDialog.open) notice('参考图已' + notes.join('，') + '，原文件未更改。');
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
    $('refImageName').textContent = ref.name + (ref.adapted ? ' · 已' + ref.adapted : '');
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
  listen(window, 'dragover', event => {
    if (!filesDragged(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = busy ? 'none' : 'copy';
    document.body.toggleAttribute('data-drag', !busy);
  });
  listen(window, 'dragleave', event => {
    if (!event.relatedTarget) document.body.removeAttribute('data-drag');
  });
  listen(window, 'drop', event => {
    if (!filesDragged(event)) return;
    event.preventDefault();
    document.body.removeAttribute('data-drag');
    if (splitDialog.open || pagePicker.open || $('detailViewer').open || $('tradeDialog').open) return;
    const files = [...event.dataTransfer.files];
    if (vector.open) vectorFiles(files);
    else if (batch.open) void addBatch(files);
    else if (view === 'editor' && (files.some(designKind) || referenceDialog.open ||
             event.target.closest?.('#referenceCard,#addReference'))) addReferences(files,editingRef);
    else if (files.some(designKind)) notice('设计稿用作参考图，请先打开一张商品主图。',true);
    else void choose(files);
  });
  listen(window, 'paste', event => {
    if (pagePicker.open) return;
    if (event.target.closest?.('dialog') && !referenceDialog.open && !batch.open && !vector.open) return;
    const data = event.clipboardData;
    const files = [...(data?.files ?? [])].filter(file => !file.type || file.type.startsWith('image/') || designKind(file));
    if (!files.length) {
      for (const item of data?.items ?? []) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
    }
    if (!files.length) {
      if (vector.open) return;
      if (view === 'editor' && (/^https?:\/\/\S+$/i.test(data?.getData('text/plain').trim()) ||
          data?.getData('text/uri-list') || /<img\b/i.test(data?.getData('text/html')))) {
        if (!event.target.closest?.('textarea,input')) event.preventDefault();
        referenceError('请复制图片本身或粘贴截图，不能用网页链接添加参考图。');
      }
      return;
    }
    event.preventDefault();
    if (vector.open) vectorFiles(files);
    else if (batch.open) void addBatch(files);
    else if (view === 'editor' && photo) addReferences(files, editingRef);
    else if (view === 'empty' && files.some(designKind)) notice('设计稿用作参考图，请先打开一张商品主图。',true);
    else if (view === 'empty') void choose(files);
    else if (view === 'run') notice('请先点「修改原批注」或「重新框选」，再粘贴参考图。');
  });

  function editPhoto(next, items = [], extras = [], instruction = '') {
    ++change;
    // Replacing a final must not reuse the slot keyed to the previous result.
    if (slot && slot === photo?.from?.id && (next.from?.id !== slot || next.from.asset !== 'result')) {
      slot = randomId();
      revision = '';
      storedPhoto = undefined;
    }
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
    if (!$('brushTip').hidden) positionBrushTip(after);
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
  }

  function scale(factor, event) {
    if (gesture || adjustment || touchTransform || pan) return;
    zoom = clamp(zoom * factor, 1, 12);
    sizeImage(event);
    changed(180);
  }

  $('quickFocus').onmousedown=e=>e.preventDefault();
  $('quickFocus').onclick=$('focusNote').onclick=()=>{
    const continueWriting=document.activeElement===$('noteText');
    const item=annotations[selected];
    if(!item || !photo || gesture || adjustment || pan || touchTransform)return;
    if ($('notePanel').matches(':popover-open')) $('notePanel').hidePopover();
    const points=item.tool==='rectangle'?corners.map(c=>cornerOf(frameOf(item),c)):
      item.tool==='arrow'?[item.points[1]]:item.tool==='brush'?
        [item,...(item.strokes||[])].filter(line=>!line.erase).flatMap(line=>line.points):item.points;
    let x0=1,x1=0,y0=1,y1=0;
    for(const [x,y] of points){
      x0=Math.min(x0,x);x1=Math.max(x1,x);y0=Math.min(y0,y);y1=Math.max(y1,y);
    }
    const sheet=$('sheet'),diameter=item.diameter||0;
    const w=Math.max(.02,x1-x0,diameter),h=Math.max(.02,y1-y0,diameter);
    const factor=Math.min(viewport.clientWidth/(sheet.clientWidth*w),viewport.clientHeight/(sheet.clientHeight*h))*.60;
    zoom=clamp(zoom*factor,1,8);
    sizeImage();
    const box=sheet.getBoundingClientRect(), port=viewport.getBoundingClientRect();
    viewport.scrollLeft+=box.left-port.left+(x0+x1)*box.width/2-viewport.clientWidth/2;
    viewport.scrollTop+=box.top-port.top+(y0+y1)*box.height/2-viewport.clientHeight/2;
    if(!continueWriting)viewport.focus({preventScroll:true});
    changed(150);
  };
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
  observe(viewport, () => sizeImage());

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
  // Convert a connected foreground component into editable horizontal brush runs.
  // Keeping the existing shape means the eraser, protection, undo and MCP masks all agree.
  function smartRegion(image, seed) {
    const scale = Math.min(1, 512 / Math.max(image.naturalWidth, image.naturalHeight));
    const w = Math.round(image.naturalWidth * scale), h = Math.round(image.naturalHeight * scale);
    if (w < 8 || h < 8) throw Error('图片过窄，请改用框选。');
    const work = document.createElement('canvas');
    work.width = w;
    work.height = h;
    const ctx = work.getContext('2d');
    ctx.drawImage(image, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;
    const color = i => [0,1,2,3].map(c => data[4*i+c]);
    const edge = [];
    for (let x=0; x<w; x++) edge.push(color(x),color((h-1)*w+x));
    for (let y=1; y<h-1; y++) edge.push(color(y*w),color(y*w+w-1));
    const bg = [0,1,2,3].map(c => edge.map(p=>p[c]).sort((a,b)=>a-b)[edge.length>>1]);
    const dist = (i,ref) => Math.max(Math.abs(data[4*i]-ref[0]),Math.abs(data[4*i+1]-ref[1]),Math.abs(data[4*i+2]-ref[2]));
    const flat = bg[3] < 32 || edge.filter(p=>p.every((v,c)=>Math.abs(v-bg[c])<26)).length > edge.length*.76;
    if (!flat && !seed) throw Error('背景较复杂，请点选商品或选择整图。');
    const start = seed && Math.min(h-1,Math.floor(seed[1]*h))*w + Math.min(w-1,Math.floor(seed[0]*w));
    const ref = seed && color(start);
    const mask = new Uint8Array(w*h);
    for (let i=0; i<mask.length; i++) {
      mask[i] = data[4*i+3] > 45 && (flat ? bg[3]<32 || dist(i,bg)>33 : dist(i,ref)<48);
    }
    const queue = new Int32Array(w*h);
    let largest = [];
    function flood(i) {
      let end=0;
      function visit(j) { if (mask[j]) { mask[j]=0; queue[end++]=j; } }
      visit(i);
      for (let k=0; k<end; k++) {
        const j = queue[k];
        if (j%w) visit(j-1);
        if (j%w<w-1) visit(j+1);
        if (j>=w) visit(j-w);
        if (j+w<w*h) visit(j+w);
      }
      if (end>largest.length) largest = queue.slice(0,end);
    }
    if (seed) flood(start);
    else for (let i=0; i<mask.length; i++) if (mask[i]) flood(i);
    if (largest.length < Math.max(12,seed ? 0 : w*h*.01) || largest.length > w*h*.94)
      throw Error('轮廓不明确，请点击商品内部，或改用框选。');
    mask.fill(0);
    for (const i of largest) mask[i]=1;
    const lines = [];
    const unit = n => Math.round(n*100000)/100000;
    for (let y=0; y<h; y++) {
      for (let x=0; x<w; x++) {
        if (!mask[y*w+x]) continue;
        const left=x;
        while (x+1<w && mask[y*w+x+1]) x++;
        const v=unit((y+.5)/h);
        lines.push({points:[[unit((left+.5)/w),v],[unit((x+.5)/w),v]],diameter:unit(1.23/w),erase:false});
      }
    }
    if (lines.length>3200) throw Error('轮廓太复杂，请改用框选。');
    const [first,...strokes]=lines;
    return {tool:'brush',scanRows:lines.length,scanHeight:h,points:first.points,diameter:first.diameter,strokes,text:''};
  }

  function pickSubject(event) {
    try {
      const region = smartRegion($('photo'),imagePoint(event));
      if (JSON.stringify([...annotations,region]).length>440000) throw Error('选区过多，请减少笔画。');
      addNote(region);
    } catch (error) { notice(error.message,true); }
  }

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
    // Fill adjacent scanlines on a shared pixel grid to avoid translucent stripes.
    if(region.scanRows) {
      layer.globalCompositeOperation='source-over';
      const rows=[region,...(region.strokes||[])];
      const grid=region.scanHeight || Math.round(1.23*height/(region.diameter*width));
      const dy=height/grid;
      const origin=region.points[0][1]*height;
      for (const line of rows.slice(0,region.scanRows)) {
        const [[x,y],[end]]=line.points;
        // Quantise a shared boundary once, including after a drag or a resize.
        const row=Math.round((y*height-origin)/dy);
        const boundary=n=>Math.round(origin+(n-.5)*dy);
        const top=boundary(row);
        layer.fillRect(x*width-dy/2,top,(end-x)*width+dy,boundary(row+1)-top);
      }
      rows.slice(region.scanRows).forEach(stroke);
    } else {
      stroke(region);
      region.strokes?.forEach(stroke);
    }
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
    const { points } = region;
    const size = region.diameter * width;
    const center = points[region.tool === 'arrow' ? 1 : 0];
    if (region.tool !== 'arrow' && points.length > 1) {
      target.beginPath();
      target.moveTo(points[0][0] * width, points[0][1] * height);
      for (let i = 1; i < points.length; i++) target.lineTo(points[i][0] * width, points[i][1] * height);
      target.lineCap = target.lineJoin = 'round';
      target.lineWidth = size;
      target.stroke();
    }
    target.beginPath();
    target.arc(center[0] * width, center[1] * height, size / 2, 0, 2 * Math.PI);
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

  function imagePoint(event, box = canvas.getBoundingClientRect()) {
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

  // In the side panel the selection and view controls share one line.
  function dockControls() {
    for (const panel of [$('notes'), $('notePanel')]) {
      if (panel.matches(':popover-open')) panel.hidePopover();
    }
    if (narrow.matches) {
      $('viewTools').prepend($('noteNav'));
      $('canvasSize').after($('peek'));
    } else {
      $('composer').before($('noteNav'));
      $('viewTools').prepend($('peek'));
    }
  }
  narrow.addEventListener('change', dockControls, {signal:lifecycle.signal});
  dockControls();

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
    $('sizeField').title = $('sizeLabel').textContent;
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
    // Read the sheet once before writing any marker positions during a drag.
    const { clientWidth, clientHeight } = $('sheet');
    const bounds = { clientWidth, clientHeight };
    for (const [i, marker] of [...$('markers').children].entries()) {
      if (annotations[i]) placeMarker(marker, annotations[i], occupied, bounds);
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
    const width = frame && $('sheet').clientWidth;
    for (const handle of $('targetHandles').children) {
      const index = Number(handle.dataset.point);
      let x, y;
      if (!frame) [x, y] = item.points[index];
      else if (index === 4) {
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
          handle.hidden = 2 * (index % 2 ? frame.w : frame.h) * width / photo.width < 54;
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
    $('angleField').hidden = item?.tool !== 'rectangle' || wholeImage(item);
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

  // Open above the controls in the narrow editor and below them in the inspector.
  for (const id of ['summaryToggle', 'adjustNote']) {
    const button = $(id);
    const panel = button.popoverTargetElement;
    panel.onbeforetoggle = event => {
      const opening = event.newState === 'open';
      button.setAttribute('aria-expanded', String(opening));
      if (!opening) {
        if (id === 'summaryToggle') highlight(null);
        return;
      }
      const box = button.getBoundingClientRect();
      const above = box.top > innerHeight - box.bottom;
      panel.style.top = above ? 'auto' : box.bottom + 5 + 'px';
      panel.style.bottom = above ? innerHeight - box.top + 5 + 'px' : 'auto';
      panel.style.maxHeight = Math.max(box.top, innerHeight - box.bottom) - 16 + 'px';
      panel.style.left = 'clamp(8px,' + box.left + 'px,100vw - var(--panel-width) - 8px)';
    };
  }

  function noteDescription(item) {
    if (isProtected(item)) return protectionLabel;
    const instruction = $('taskText').value.trim();
    return item.text.trim() || (instruction && (!scenePrefix.test(instruction) || wholeImage(item)) ? '共用 · ' + instruction : '待填修改要求');
  }

  $('returnNote').onclick = () => openNote(0, true);

  function highlight(index) {
    highlighted = index;
    Array.from($('markers').children).forEach((marker, i) => marker.toggleAttribute('data-highlight', i === index));
    redrawSoon();
  }

  function renderNotes() {
    highlighted = null;
    paintMarkers();
    const notes = $('notes');
    if (notes.matches(':popover-open')) notes.hidePopover();
    if ($('notePanel').matches(':popover-open')) $('notePanel').hidePopover();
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
    $('noteCount').textContent = item ? (selected + 1) + ' / ' + annotations.length : '批注 ' + annotations.length + ' 处';
    $('summaryToggle').setAttribute('aria-label', item ? '当前批注 ' + (selected + 1) + '，共 ' + annotations.length + ' 处，查看列表' : '查看全部批注');
    $('summaryToggle').hidden = !multi;
    $('summaryToggle').title = item ? '当前第 ' + (selected + 1) + ' 处，共 ' + annotations.length + ' 处。查看全部批注' : '查看全部批注';
    $('noteNav').toggleAttribute('data-selected', Boolean(item));
    $('noteNav').toggleAttribute('data-multi', multi);
    $('noteNav').toggleAttribute('data-protected', isProtected(item));
    $('adjustNote').hidden = !item;
    $('adjustNote').title = item ? '调整第 ' + (selected + 1) + ' 处或删除选区' : '';
    const slot = item ? $('noteSize') : $('canvasSize');
    if ($('sizeField').parentElement !== slot) slot.append($('sizeField'));
    $('sharedSummary').hidden = !item || !$('taskText').value.trim();
    const scene = scenePrefix.test($('taskText').value.trim());
    $('sharedSummary').textContent = (scene ? '' : '共用要求 · ') + $('taskText').value.trim();
    $('taskPanel').hidden = Boolean(item);
    $('taskText').placeholder = annotations.length ? '共用要求，应用到所有修改处' : '写下整图要求，或按 / 选提示词';
    $('noteInput').hidden = !item;
    $('sheet').toggleAttribute('data-protect', isProtected(item));
    $('toggleRole').hidden = item?.tool !== 'rectangle' || wholeImage(item);
    $('toggleRole').textContent = isProtected(item) ? '改为修改' : '设为保护';
    $('toggleRole').setAttribute('aria-pressed', String(isProtected(item)));
    $('noteText').readOnly = isProtected(item);
    $('noteText').tabIndex = isProtected(item) ? -1 : 0;
    $('reverse').hidden = item?.tool !== 'arrow';
    if (item?.tool !== 'brush' && ['erase', 'moveBrush'].includes(drawingTool)) selectTool('brush');
    $('moveBrush').hidden = item?.tool !== 'brush';
    $('doneLabel').textContent = item?.tool === 'brush' ? '另起' : '共用';
    $('doneDetail').textContent = item?.tool === 'brush' ? '一处' : '要求';
    $('doneNote').title = item?.tool === 'brush' ? '另起一处涂选' : '填写共用要求';
    $('doneNote').hidden = !item || (item.tool !== 'brush' && !$('sharedSummary').hidden);
    if (item) {
      $('noteLabel').textContent = wholeImage(item) ? '整图修改说明' : '区域 ' + (selected + 1) + ' 的修改说明';
      $('noteText').value = isProtected(item) ? (!scene && annotations.every(isProtected) ? '已保护，请再框出要修改的地方' : protectionLabel) : item.text;
      $('noteText').placeholder = annotations.length > 1 ? '第 ' + (selected + 1) + ' 处想怎么改？' : '这处想怎么改？';
    }
    paintHandles(item);
    positionMarkers();
    syncSize();
    controls();
    drawOverlay();
  }

  function openNote(index, center = false, focus = true) {
    if (busy) return;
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
    $('notePanel').hidePopover();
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
  listen(window, 'blur', () => {
    peek(false);
    stopPan();
    holdingSpace = false;
    setPan();
    finishHandle(true);
  });

  let brushPoint;
  function positionBrushTip(box) {
    const tip = $('brushTip');
    tip.style.inset = '0 auto auto 0';
    tip.style.translate = brushPoint[0] * box.width + 'px ' + brushPoint[1] * box.height + 'px';
    tip.style.width = $('size').value + 'px';
    tip.hidden = false;
  }
  canvas.addEventListener('pointermove', event => {
    if (touchTransform || pan || adjustment || event.pointerType === 'touch') return;
    canvas.toggleAttribute('data-move', drawingTool === 'moveBrush' || (!gesture && hitRectangle(event) !== -1));
    if (drawingTool !== 'brush' && drawingTool !== 'erase') return;
    const box = canvas.getBoundingClientRect();
    brushPoint = imagePoint(event, box);
    positionBrushTip(box);
  });
  canvas.addEventListener('pointerleave', () => { $('brushTip').hidden = true; });

  canvas.addEventListener('pointerdown', event => {
    if (busy || gesture || adjustment || touchTransform || event.button !== 0 || drawingTool === 'pan') return;
    if (drawingTool === 'smart') return pickSubject(event);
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
  listen(window, 'keyup', event => {
    if (event.code === 'Space') { holdingSpace = false; setPan(); }
  });
  listen(window, 'keydown', event => {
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
      !document.querySelector('dialog[open]') && !document.querySelector(':popover-open')) {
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
      if (event.key !== 'Enter' || (windowsKeys ? !event.ctrlKey || event.metaKey : !event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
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

  listen(window, 'message', event => {
    if (event.source !== window.parent || event.data?.jsonrpc !== '2.0') return;
    const { id, result, error, method, params } = event.data;
    if (method === 'ui/notifications/host-context-changed') setTheme(params?.theme);
    const incoming = method === 'ui/notifications/tool-result' ? params?.structuredContent
      : method === 'ui/notifications/tool-input' && params?.arguments?.view === 'gallery' ? params.arguments : null;
    if (incoming?.id && !interacted && !hostId) {
      hostId = incoming.id;
      hostGallery = incoming.view === 'gallery';
      if (connected && !busy && (hostGallery || (!change && view === 'empty'))) void openHostResult();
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

  // Only reuse immutable images after getJob has checked this panel's order.
  // Cap retained data URLs; never cache status, drafts or download responses.
  const recentImages = new Map(), readingImages = new Map();
  let previewChars = 0;
  function recordPreview(id, asset, index) {
    const key = id + '/' + asset + '/' + (index ?? 0);
    if (recentImages.has(key)) {
      const value = recentImages.get(key);
      recentImages.delete(key);
      recentImages.set(key, value);
      return value;
    }
    if (readingImages.has(key)) return readingImages.get(key);
    const read = preview(id, asset, index).then(url => {
      const limit = 12 * 1024 * 1024;
      if (url.length > limit) return url;
      while (previewChars + url.length > limit || recentImages.size >= 20) {
        const first = recentImages.keys().next().value;
        previewChars -= recentImages.get(first).length;
        recentImages.delete(first);
      }
      recentImages.set(key, url);
      previewChars += url.length;
      return url;
    }).finally(() => readingImages.delete(key));
    readingImages.set(key, read);
    return read;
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
    if (items.length===1 && items[0].scanRows && !items[0].strokes?.some(s=>s.erase)) {
      const pixels=target.getImageData(0,0,mask.width,mask.height).data;
      let before=0,prev=0;
      for(let y=0;y<mask.height;y++) {
        let filled=0;
        for(let x=0;x<mask.width;x++) if(pixels[(y*mask.width+x)*4+3])filled++;
        if(!prev && Math.min(before,filled)>5) throw Error('智能选区出现断行，请重新选择主体。');
        before=prev;prev=filled;
      }
    }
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
      entry.failed = false;
      entry.revision = saved.revision;
    }).catch(() => { entry.failed = true; if (followDraft === entry) notice('续修草稿未保存，请核对是否有其他画布打开了这单。',true); });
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

  async function transmit(retry=false) {
    if (transmitting || view !== 'run' || record.status !== (retry?'failed':'prepared') || record.dispatchPending) return;
    const id = record.id;
    transmitting = true;
    clearTimeout(pollTimer);
    renderRecord();
    notice('正在发送到当前对话…');
    try {
      const current = (await callTool('claim_product_image_edit_send', retry?{id,retry:true}:{id})).structuredContent;
      if (record?.id !== id || view !== 'run') return;
      if (current?.id !== id) throw new Error('暂时无法核对这单的状态。');
      record = current;
      if (!current.send || (!retry && current.status !== 'prepared')) {
        notice('已核对原单，没有重复发送。');
        return;
      }
      const joint = current.mode === 'scene-local';
      const note=current.annotations[0], order=note?.setPlan?.trade&&note.batchIds;
      const text = order ? [
        '使用 $product-image-annotation:product-image-workbench 继续本套外贸商品。首单 '+order[0]+'。',
        order.indexOf(id)<=note.setPlan.labels.indexOf('使用场景') ? '只重试单号 '+id+'，先 read_product_image_edit 核对原图与近景，带 parts 复读，已有终稿请跳过。使用内置 ImageGen 后逐一验收，finish_product_image_edit 传 inspectionId 与 partResults。':'本张是本地合成图，不得调用生图。',
        '其他单不重新生成。白底和场景均已完成时用首单调用 compose_trade_set。若仍缺图请指出缺项。'
      ].join('\n') : [
        '请用 $product-image-annotation:product-image-workbench 执行商品图修改。标注单 ' + id + '。',
        '调用 read_product_image_edit 读取本单要求和底图。已有终稿就直接展示，否则用当前对话的内置 ImageGen 生成一张候选图。',
        joint ? '场景和批注一次生成。使用 referenced_image_paths 中的干净全图和全部参考图，按整图坐标落实每条要求，保护区原位保留，keepProduct=false。'
          : '只换环境且同角度不透明商品传 keepProduct=true。',
        '先读单看底图和近景，按实物带 parts 再读同一单，拿到 inspectionId 和部件清单后再生成。按顺序核对候选，finish_product_image_edit 传 inspectionId 和 partResults，放大复核终稿后只展示这份终稿。',
        '确认无法完成时，调用 set_product_image_edit_status 标记 failed 并给出具体原因。',
        ...(current.references?.length ? [
          '此单共 ' + current.references.length + ' 张参考图，按 read_product_image_edit 返回的 referenced_image_paths 原样传入同一次内置 ImageGen 调用，包含底图和每张参考图。无法全部传入请报错，勿省略。',
          ...current.references.map((ref, i) => '参考图 ' + (i + 1) + '：' + (ref.purpose || '按本单说明对照商品细节')),
        ] : []),
        ...(current.instruction ? [(joint ? '场景要求：' : '共用要求：') + current.instruction] : []),
        ...current.annotations.map((item, i) => (i + 1) + '. ' + (isProtected(item) ? protectionLabel : item.text.trim() || '按共用要求修改')),
      ].join('\n');
      const response = await request('ui/message', {
        role: 'user', content: [{ type: 'text', text }],
        _meta: { 'openai/message': { target: 'active', send: true } },
      });
      if (response?.isError) {
        const latest = await getJob(id);
        if (record?.id !== id || view !== 'run') return;
        record = latest.status === 'prepared' || retry && ['submitted','processing'].includes(latest.status)
          ? (await callTool('set_product_image_edit_status', { id, status: 'failed', reason: '对话未接收消息，可恢复原批注后再发。', onlyIfPrepared: !retry })).structuredContent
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
        if (record?.id === id && (record.status === 'prepared'||retry)) notice(error.message + ' 请先核对聊天，画布不会自动重发。', true);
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

  const batch = $('batch');
  let photos = [], batchLocked = false, batchLoading = false;
  function batchMessage(text, error=false) {
    $('batchHint').textContent = text;
    $('batchHint').toggleAttribute('data-error',error);
  }
  function batchState() {
    const count=photos.length;
    const locked=batchLoading || batchLocked;
    $('batchSend').disabled=locked || !connected || count<2 || !$('batchText').value.trim();
    $('batchSend').textContent=batchLocked?'发送中…':count>1?'发送 '+count+' 张':'批量发送';
    $('batchClose').disabled=locked;
    $('batchAdd').disabled=locked || count>=4;
    $('batchText').disabled=locked;
    $('recentPhotos').disabled=locked;
    $('batchGrid').inert=$('batchHistory').inert=locked;
    for (const b of $('batchHistory').children) b.setAttribute('aria-pressed',String(photos.some(p=>p.from?.id===b.dataset.id)));
  }
  function batchButton(text,title,fn) {
    const b=document.createElement('button');
    b.type='button';
    b.textContent=text;
    b.title=title;
    b.setAttribute('aria-label',title);
    b.onclick=fn;
    return b;
  }
  function renderBatch() {
    $('batchGrid').replaceChildren(...photos.map((p,i)=>{
      const frame=document.createElement('figure');
      const preview=document.createElement('canvas');
      const width=preview.width=preview.height=480;
      const ctx=preview.getContext('2d');
      const factor=width/Math.max(p.width,p.height);
      const w=Math.round(p.width*factor),h=Math.round(p.height*factor);
      const left=(width-w)/2,top=(width-h)/2;
      ctx.drawImage(p.img,left,top,w,h);
      if (p.region) {
        const layer=document.createElement('canvas');
        layer.width=w; layer.height=h;
        drawRegion(layer.getContext('2d'),p.region);
        const tint=layer.getContext('2d');
        tint.globalCompositeOperation='source-in';
        tint.fillStyle='rgba(0,205,151,.40)';
        tint.fillRect(0,0,w,h);
        ctx.drawImage(layer,left,top);
      }
      const name='第 '+(i+1)+' 张';
      preview.setAttribute('aria-label',name+' '+p.name);
      function select(seed) {
        try {
          p.region=smartRegion(p.img,seed);
          renderBatch();
        } catch(e){batchMessage(e.message,true);}
      }
      preview.onclick=e=>{
        const x=(e.offsetX*width/preview.clientWidth-left)/w, y=(e.offsetY*width/preview.clientHeight-top)/h;
        if (x>=0 && y>=0 && x<1 && y<1) select([x,y]);
      };
      const actions=document.createElement('figcaption');
      const smart=batchButton('选主体',name+'选主体',()=>select());
      const whole=batchButton('整图',name+'整图',()=>{p.region=null;renderBatch();});
      smart.setAttribute('aria-pressed',String(!!p.region));
      whole.setAttribute('aria-pressed',String(!p.region));
      actions.append(String(i+1),smart,whole);
      const remove=batchButton('×','移除'+name,()=>{photos.splice(i,1);renderBatch();});
      remove.className='removeBatch';
      frame.append(preview,remove,actions);
      return frame;
    }));
    batchMessage(photos.length<2?'再添加 '+(2-photos.length)+' 张商品图':'绿色为修改范围，未选则修改整图');
    batchState();
  }
  async function addBatch(inputs) {
    if(batchLoading || batchLocked || !inputs.length) return;
    if(photos.length+inputs.length>4) return batchMessage('每批最多 4 张，请分批添加。',true);
    batchLoading=true; batchState();
    batchMessage('正在读取图片…');
    try {
      const next=[];
      for(const item of inputs) {
        const p=item instanceof File?await localPhoto(item):item;
        const img=new Image();
        img.src=p.url;
        await img.decode();
        next.push({...p,img});
      }
      photos.push(...next);
      renderBatch();
      const adapted = next.filter(p=>p.adapted);
      if (adapted.length) batchMessage(adapted.length+' 张已适配，原文件未更改。'+adapted.map(p=>p.adapted).join('，'));
    } catch(e){batchMessage(e.message,true);}
    finally {batchLoading=false;batchState();}
  }
  async function openBatch(files=[]) {
    if (busy || transmitting || importing || batch.open || !connected || pendingReferences) return;
    if (view==='editor') {
      await flushDraft();
      if ($('saveStatus').hasAttribute('data-error')) return notice('请先保存草稿。',true);
    }
    $('batchHistory').hidden=true;
    batch.showModal();
    renderBatch();
    await addBatch(files);
  }
  $('beginBatch').onclick=()=>openBatch();
  $('batchClose').onclick=()=>batch.close();
  batch.onclose=()=>{controls();$('batchHistory').replaceChildren();};
  batch.oncancel=e=>{if(batchLocked || batchLoading)e.preventDefault();};
  $('batchText').oninput=batchState;
  $('batchAdd').onclick=fileInput('batchFiles',addBatch);
  $('recentPhotos').onclick=async()=>{
    const list=$('batchHistory');
    if(!list.hidden){list.hidden=true;return;}
    list.replaceChildren();
    list.hidden=false;
    const marker=document.createElement('span');
    marker.textContent='读取中…';
    list.append(marker);
    try {
      const {jobs}=await getJob();
      if(!marker.isConnected)return;
      if(!jobs.length){marker.textContent='暂无记录';return;}
      for(const job of jobs) {
        if(!marker.isConnected || list.hidden || !batch.open) return;
        const url=await preview(job.id,'source');
        const image=new Image();
        image.src=url;
        image.alt=job.name;
        const b=batchButton('','原图 '+job.name+' '+job.id.slice(0,6),()=>{
          const index=photos.findIndex(p=>p.from?.id===job.id);
          if(index>=0){photos.splice(index,1);renderBatch();}
          else void addBatch([{name:job.name,width:job.width,height:job.height,url,from:{id:job.id,asset:'source'}}]);
        });
        b.dataset.id=job.id;
        b.append(image);list.append(b);batchState();
      }
    } catch(e){batchMessage(e.message,true);}
    finally {if(list.children.length>1)marker.remove();}
  };

  // Estimate separate products on a plain background. Coordinates refer to the
  // whole source, not the resized preview. The user can adjust every suggestion.
  function colorName(r,g,b) {
    const top=Math.max(r,g,b), bottom=Math.min(r,g,b), d=top-bottom;
    if(top<42 || d<Math.max(16,top*.14)) return top<64?'黑色':top>216?'白色':'灰色';
    const h=(360+60*(top===r?(g-b)/d:top===g?2+(b-r)/d:4+(r-g)/d))%360;
    if(h<13 || h>=345) return bottom>125?'粉色':'红色';
    if(h<43) return top<185?'棕色':'橙色';
    if(h<69) return '黄色';
    if(h<166) return '绿色';
    if(h<194) return '青色';
    if(h<252) return '蓝色';
    return h<307?'紫色':'粉色';
  }
  function suggestProducts(image) {
    const factor=Math.min(1,480/Math.max(image.naturalWidth,image.naturalHeight));
    const canvas=document.createElement('canvas');
    const w=canvas.width=Math.max(1,Math.round(image.naturalWidth*factor));
    const h=canvas.height=Math.max(1,Math.round(image.naturalHeight*factor));
    const ctx=canvas.getContext('2d');
    ctx.fillStyle='white';ctx.fillRect(0,0,w,h);ctx.drawImage(image,0,0,w,h);
    const data=ctx.getImageData(0,0,w,h).data;
    const rgb=i=>[data[i*4],data[i*4+1],data[i*4+2]];
    const at=(x,y)=>rgb(Math.min(w-1,Math.floor(x*w))+w*Math.min(h-1,Math.floor(y*h)));
    const edge=[];
    for(let x=0;x<w;x++)edge.push(rgb(x),rgb((h-1)*w+x));
    for(let y=1;y<h-1;y++)edge.push(rgb(y*w),rgb((y+1)*w-1));
    const bg=[0,1,2].map(k=>edge.map(p=>p[k]).sort((a,b)=>a-b)[edge.length>>1]);
    const suggestions=[];
    const colors={suggestions,at};
    if(edge.filter(p=>p.every((v,k)=>Math.abs(v-bg[k])<24)).length<edge.length*.82)return colors;
    const mask=new Uint8Array(w*h), queue=new Int32Array(w*h);
    for(let i=0;i<mask.length;i++)mask[i]=Math.max(Math.abs(data[4*i]-bg[0]),Math.abs(data[4*i+1]-bg[1]),Math.abs(data[4*i+2]-bg[2]))>35;
    const objects=[];
    for(let i=0;i<mask.length;i++){
      if(!mask[i])continue;
      let n=0,left=w,right=0,top=h,bottom=0;
      const push=j=>{if(mask[j]){mask[j]=0;queue[n++]=j;}};
      push(i);
      for(let k=0;k<n;k++){
        const j=queue[k],x=j%w,y=Math.floor(j/w);
        left=Math.min(left,x);right=Math.max(right,x);top=Math.min(top,y);bottom=Math.max(bottom,y);
        if(x)push(j-1);if(x+1<w)push(j+1);if(y)push(j-w);if(y+1<h)push(j+w);
      }
      if(n<w*h*.004 || right-left<w*.026 || bottom-top<h*.03)continue;
      const bins=new Map();
      for(let j=0;j<n;j+=Math.max(1,Math.floor(n/1200))){
        const pixel=queue[j],key=colorName(...rgb(pixel));
        if(!bins.has(key))bins.set(key,[]);
        bins.get(key).push(pixel);
      }
      const [name,pixels]=[...bins].sort((a,b)=>b[1].length-a[1].length)[0];
      const dist=p=>(p%w-(left+right)/2)**2+(Math.floor(p/w)-(top+bottom)/2)**2;
      const center=pixels.reduce((a,b)=>dist(a)<dist(b)?a:b);
      objects.push({n,x:(center%w+.5)/w,y:(Math.floor(center/w)+.5)/h,name,rgb:rgb(center)});
    }
    objects.sort((a,b)=>b.n-a.n);
    for(const obj of objects){
      if(obj.n<objects[0].n*.17)break;
      if(!suggestions.some(a=>a.name===obj.name && Math.hypot(...obj.rgb.map((v,k)=>v-a.rgb[k]))<52))suggestions.push(obj);
    }
    suggestions.sort((a,b)=>Math.floor(a.y*4)-Math.floor(b.y*4)||a.x-b.x);
    return colors;
  }

  const splitDialog=$('colorSplit');
  let splitTargets=[], splitSample, splitSource;
  const splitChanges=[];
  function changeColors(index, added) {
    if (batchLocked) return;
    if (added) splitTargets.splice(index,0,added);
    else splitTargets.splice(index,1);
    renderSplit();
  }
  $('splitUndo').onclick=()=>{
    if(batchLocked || !splitChanges.length)return;
    const {index,removed}=splitChanges.pop();
    changeColors(index,removed);
  };
  $('quickSplit').onclick=async()=>{
    if(requestingSplit || busy || composing || splitDialog.open || !photo)return;
    const generation=change;
    requestingSplit=true;
    controls();
    try {
      const {overrides=[]}=(await callTool('product_image_prompts',{action:'list'})).structuredContent;
      if(generation!==change || document.querySelector('dialog[open]') || view!=='editor')return;
      const chosen=overrides.find(item=>item.id==='split-colors') || presets.find(item=>item.id==='split-colors');
      openColorSplit(chosen.text,$('taskText'));
    } catch {
      if(generation===change)notice('未能读取拆色要求，请重试或打开常用提示词。',true);
    } finally {requestingSplit=false; controls();}
  };
  const splitLimit=8;
  function splitHint(text,error=false){
    $('splitHint').textContent=text;
    $('splitHint').classList.toggle('error',error);
  }
  function splitState(){
    const n=splitTargets.length;
    const names=splitTargets.map(t=>t.name.trim().toLocaleLowerCase());
    const duplicates=names.map((name,i)=>name && names.indexOf(name)!==names.lastIndexOf(name) ? i+1 : null).filter(Boolean);
    const duplicate=duplicates.length>0;
    $('splitUndo').hidden=!splitChanges.length;
    $('splitCount').textContent=n?'已选 '+n+' 色 · 一色一张':'一色一张';
    $('splitCount').hidden=n===0;
    if(!$('splitText').value.trim())$('splitRules').open=true;
    [...$('splitNames').querySelectorAll('input')].forEach((input,i)=>{
      input.setAttribute('aria-invalid',String(!names[i] || duplicates.includes(i+1)));
    });
    if(!batchLocked){
      if(n>splitLimit)splitHint('一次最多 8 色，请移除本次不拆的颜色。',true);
      else if(duplicate)splitHint('第 '+duplicates.join('、')+' 项同名，请改名或移除。',true);
      else if(names.includes(''))splitHint('请补充色名。',true);
      else if(!$('splitText').value.trim())splitHint('请写下每张图的要求。',true);
      else splitHint(n<2?'请在图中点选不同颜色的商品，每色点一次。':'核对色名和位置。点图补选，用 × 移除多选。');
    }
    $('splitSend').disabled=batchLocked || n<2 || n>splitLimit || names.includes('') || !!duplicate || !$('splitText').value.trim();
    $('splitSend').textContent=batchLocked?'发送中…':n<2?'至少选两色':'发送 '+n+' 张';
    $('splitBody').inert=batchLocked;
    $('splitClose').disabled=batchLocked;
  }
  function renderSplit(){
    const marks=$('splitMarks'),list=$('splitNames');
    marks.replaceChildren();list.replaceChildren();
    splitTargets.forEach((target,i)=>{
      const row=document.createElement('div'),field=document.createElement('input');
      field.value=target.name;field.maxLength=16;field.setAttribute('aria-label','第 '+(i+1)+' 张颜色');
      field.oninput=()=>{target.name=field.value;splitState();};
      const dot=batchButton(i+1,'编辑第 '+(i+1)+' 张颜色',()=>field.select());
      dot.style.left='clamp(13px,'+target.x*100+'%,100% - 13px)';
      dot.style.top='clamp(13px,'+target.y*100+'%,100% - 13px)';
      const highlight=()=>{
        const on=row.matches(':focus-within,:hover')||dot.matches(':focus-visible,:hover');
        for(const elem of [dot,row])elem.toggleAttribute('data-active',on);
      };
      for(const elem of [dot,row]){
        elem.onmouseenter=elem.onmouseleave=elem.onfocusin=elem.onfocusout=()=>queueMicrotask(highlight);
      }
      field.onkeydown=e=>{
        if(e.key!=='Enter'||e.isComposing||e.keyCode===229)return;
        e.preventDefault();
        const next=list.children[i+1]?.querySelector('input');
        if(next)next.select();else field.blur();
      };
      const swatch=document.createElement('span');swatch.textContent=i+1;
      swatch.style.borderBottomColor='rgb('+target.rgb.join(',')+')';
      row.append(swatch,field,batchButton('×','移除第 '+(i+1)+' 张',()=>{
        splitChanges.push({index:i,removed:target});
        changeColors(i);
      }));
      marks.append(dot);list.append(row);
    });
    splitState();
  }
  function openColorSplit(text,field){
    if(view!=='editor'||field!==$('taskText')||annotations.length||references.length||pendingReferences){
      notice('拆色需要未标注、无参考图的合图。请用「新修一张」导入，当前内容已保留。',true);
      return;
    }
    if(!connected||batchLocked||busy||transmitting||importing||!photo){notice('画布还未就绪，请稍后重试。',true);return;}
    const image=$('photo');
    if(!image.complete||!image.naturalWidth){notice('图片还在读取，请稍后重试。');return;}
    splitSource=photo;
    splitChanges.length=0;
    $('splitPhoto').src=photo.url;
    $('splitStage').style.aspectRatio=photo.width+'/'+photo.height;
    $('splitStage').style.width='min(100%, '+(photo.width/photo.height*34)+'dvh)';
    const requirements=[text,field.value.trim()].filter(Boolean).join('\n');
    $('splitText').value=requirements;
    $('splitRules').open=!!field.value.trim();
    const {suggestions,at}=suggestProducts(image);
    splitSample=at;
    splitTargets=suggestions.length>16?[]:suggestions;
    renderSplit();splitDialog.showModal();
  }
  $('splitPhoto').onclick=e=>{
    if(batchLocked)return;
    if(splitTargets.length>=splitLimit)return splitHint('一次最多 8 色，请先移除不需要的颜色。',true);
    const b=e.currentTarget.getBoundingClientRect();
    const x=Math.max(0,Math.min(1,(e.clientX-b.left)/b.width)),y=Math.max(0,Math.min(1,(e.clientY-b.top)/b.height));
    const rgb=splitSample(x,y);
    splitChanges.push({index:splitTargets.length});
    changeColors(splitTargets.length,{x,y,rgb,name:colorName(...rgb)});
  };
  $('splitClose').onclick=()=>splitDialog.close();
  splitDialog.oncancel=e=>{if(batchLocked)e.preventDefault();};
  splitDialog.onclose=()=>{splitSource=splitSample=null;splitTargets=[];splitChanges.length=0;$('splitPhoto').removeAttribute('src');};
  $('splitText').oninput=splitState;
  $('splitSend').onclick=async()=>{
    if(batchLocked||$('splitSend').disabled||photo!==splitSource)return;
    const text=$('splitText').value.trim(), labels=splitTargets.map(t=>t.name.trim());
    const rows=splitTargets.map(({x,y},i)=>({
      ...photo, name:labels[i]+'-'+photo.name,
      instruction:'本单只输出一张图，仅保留中心约在原图左起 '+Math.round(x*100)+'%、上起 '+Math.round(y*100)+'% 的'+labels[i]+'单品。以原图实物色为准。统一正方形白底，商品最长边占画幅约 80%。\n'+text
    }));
    if(rows.some(r=>r.instruction.length>1000)){$('splitRules').open=true;return splitHint('合并后的要求超过 1000 字，请精简后发送。',true);}
    await sendBatch(rows,text,labels);
  };

  const setDialog=$('imageSet');
  const setTypes={
    '白底主图':'纯白背景，商品完整居中，保留自然接触阴影。',
    '使用场景':'按实物用途搭建一个生活场景，完整展示商品，背景自然虚化。',
    '局部细节':'选择一处清晰可见的工艺或连接部位，近距离放大，保留真实纹理。',
    '卖点展示':'通过构图展示一个原图可见的特点，不添加未经提供的文案或性能参数。',
    '尺寸示意':'正视商品，标注线放在商品外。只用用户提供的实测数值；如果要求英寸，厘米除以 2.54 后保留两位小数并标 "。缺少尺寸时只标英文方向，不写数值、单位或占位符。',
    '标志丝印':'按标志原稿加印，核对字形、方向、工艺和产品表面受光。未指定颜色时用原色，禁止额外文字。',
    '组合首图':'仅用本套白底、场景和丝印终稿排版，1000 × 1000 纯白背景，不增加文字、边框或装饰。',
    '自定义':'仅按这一张的补充要求构图。'
  };
  // 1688 仅在空白页导入。链接和响应正文不拼入模型要求。
  {
    const dlg=$('tradeDialog'),url=$('trURL'),find=$('trFind'),submit=$('trSubmit');
    const selected=new Map(), previews=new Map();
    let info,group,logo='',saving=false,previewId=0,lookup=0,selection=0,logoId=0;
    let previewQueue=Promise.resolve();
    const num=k=>Number($(k).value);
    const err=s=>{$('trError').textContent=s||''};
    const send=(action,args)=>callTool('trade_product_set',{action,...args},action==='make'?270000:40000).then(r=>r.structuredContent);
    function update(){
      const n=selected.size,a=num('trWidth'),b=num('trHeight'),d=num('trDepth'),len=$('trCommon').value.length;
      const long=$('trSize').value==='long',length=num('trLength');
      $('trLong').hidden=!long;$('trBox').hidden=long;
      $('trDegrees').hidden=$('trAngle').value!=='custom';
      const labels=[...selected.keys()].map(i=>group.items[i].color+' · 白底').concat('使用场景',$('trMethod').value==='单色丝印'?'丝印效果':$('trMethod').value+'效果','英文尺寸','展示首图');
      const previous=$('trTarget').selectedOptions[0]?.textContent;
      $('trTarget').replaceChildren(...labels.map((x,i)=>new Option(x,String(i))));
      $('trTarget').selectedIndex=labels.includes(previous)?labels.indexOf(previous):labels.length-1;
      $('trLimit').textContent=len+' / 1000';
      $('trPrimary').textContent=n?'主款 · '+group.items[selected.keys().next().value].color:'请选择款式';
      $('trHint').textContent=long?(length>0?'LENGTH  '+(length/2.54).toFixed(2)+'"':'请输入确认的长度，其他尺寸不推测。'):a&&b?'请看实拍确认单位和方向 · '+[a,b,d].filter(Boolean).map(x=>(x/2.54).toFixed(2)+'"').join(' × '):'请根据实物补充宽和高，未提供的厚度留空。';
      $('trCost').textContent=n+' 张白底 + 场景、印花、尺寸、首图 · 调用生图 '+(n+1)+' 次';
      submit.textContent='生成 '+(n+4)+' 张';
      submit.disabled=saving||!n||!logo||len>1000||(long?!(length>0&&length<=10000):!(a>0&&b>0)||d<0||[a,b,d].some(k=>k>10000))||(!$('trDegrees').hidden&&(!$('trDegrees').value||Math.abs(num('trDegrees'))>360))||[...selected.keys()].some(i=>!previews.has(i));
    }
    async function toggle(i,btn){
      if(saving)return;
      const was=selected.delete(i);
      if(!was){
        if(selected.size>=16)return err('一次最多选 16 款，请按批次生成。');
        selected.set(i,btn);
      }
      err();btn.setAttribute('aria-pressed',String(!was));update();
      const key=++previewId, item=was?selected.keys().next().value:i;
      $('trShown').textContent='';if(item===undefined){$('trPhoto').removeAttribute('src');return}
      const epoch=selection;
      try{
        if(!previews.has(item)){
          $('trShown').textContent='正在读取实拍…';
          // The backend serves one request at a time. Start each timeout only at the front of the queue.
          const work=previewQueue.then(async()=>{
            if(epoch!==selection||!dlg.open||!selected.has(item)||previews.has(item))return;
            const {thumb}=await send('preview',{token:info.token,group:num('trGroup'),indices:[item]});
            if(epoch===selection)previews.set(item,'data:image/jpeg;base64,'+thumb);
          });
          previewQueue=work.catch(()=>{});
          await work;
        }
        if(epoch===selection&&key===previewId&&previews.has(item)){
          $('trPhoto').src=previews.get(item);$('trShown').textContent='预览 · '+group.items[item].color;
        }
      }catch(e){
        if(epoch===selection&&selected.has(item)&&!previews.has(item)){
          // Keep failed selections visible and block incomplete submission.
          if(key===previewId){$('trPhoto').removeAttribute('src');$('trShown').textContent='读取失败，请重选'}
          err(group.items[item].color+' · '+e.message);
        }
      }finally{if(epoch===selection)update()}
    }
    function chooseGroup(){
      ++previewId;++selection;
      $('trPhoto').removeAttribute('src');
      group=info.groups[num('trGroup')];
      selected.clear();previews.clear();
      ['trWidth','trHeight','trDepth'].forEach((k,i)=>$(k).value=group.dims[i]||'');
      const list=$('trChoices');
      list.replaceChildren(...group.items.map((v,i)=>{
        const btn=document.createElement('button');
        btn.textContent=v.color;btn.title=v.name;btn.setAttribute('aria-pressed','false');btn.onclick=()=>toggle(i,btn);return btn;
      }));
      const pen=/圆珠笔|签字笔|钢笔|中性笔/.test(info.title);
      $('trSize').value=pen?'long':'box';$('trLength').value='';
      $('trPosition').value=pen?'笔杆中部':'正面居中';
      if(group.items.length<=16){for(const btn of list.children)btn.click();const key=previewId;previewQueue.then(()=>{if(key===previewId&&previews.has(0)){$('trPhoto').src=previews.get(0);$('trShown').textContent='预览 · '+group.items[0].color}})}
      else list.firstElementChild.click();
    }
    // Only transfer the product number, title, and variant names/photos to the local tool.
    // The selected page stays inert. Do not load scripts, forms, page cookies or session data.
    async function savedOffer(file){
      if(file.size>12*1024*1024||!/\.(?:html?|json)$/i.test(file.name))throw Error('请选择 12 MB 内的助手 JSON 或详情页 HTML。');
      const bytes=await file.arrayBuffer();
      const head=new TextDecoder().decode(bytes.slice(0,4096));
      const doc=new TextDecoder(/<meta[^>]*charset=["' ]*gb(2312|k|18030)/i.test(head)?'gb18030':'utf-8').decode(bytes);
      const id=doc.match(/"offerId"\s*:\s*"?(\d{6,18})"?(?=\s*[,}])/);
      const title=doc.match(/"offerTitle"\s*:\s*("(?:[^"\\]|\\.)*")/);
      const start=doc.search(/"skuProps"\s*:\s*\[/);
      if(!id||start<0)throw Error('请保存能正常显示颜色与规格的商品详情页，验证页无法导入。');
      const first=doc.indexOf('[',start);
      let depth=0,quoted=false;
      for(let i=first;i<doc.length&&i-first<2*1024*1024;i++){
        const c=doc[i];
        if(quoted&&c==='\\'){i++;continue}
        if(c==='"')quoted=!quoted;
        if(quoted)continue;
        if(c==='[')depth++;
        if(c===']'&&--depth===0){
          const props=JSON.parse(doc.slice(first,i+1));
          const skuProps=props.filter(p=>Array.isArray(p?.value)).map(p=>({value:p.value.filter(v=>v?.imageUrl).slice(0,350).map(v=>({name:String(v.name||'').slice(0,95),imageUrl:String(v.imageUrl).split(/[?#]/)[0]}))}));
          return JSON.stringify({offerId:id[1],offerTitle:title?JSON.parse(title[1]).slice(0,90):'1688 商品',skuProps});
        }
      }
      throw Error('没有读到完整款式，请重新保存商品页。');
    }
    async function inspect(file){
      if(!connected||saving||find.disabled)return;
      const v=url.value.trim(),id=++lookup;
      if(!v)return url.focus();
      find.disabled=true;find.textContent='读取中…';
      try{
        const res=file?await send('saved',{url:v,page:await savedOffer(file)}):await send('lookup',{url:v});
        if(id!==lookup||view!=='empty'||url.value.trim()!==v)return;
        info=res;err();notice();$('trResume').hidden=true;
        logo='';$('trLogo').hidden=true;$('trUpload').textContent='＋ 上传 LOGO';$('trCommon').value='';
        $('trTitle').textContent=(file?'已保存的商品页 · ':'')+info.title;
        $('trGroup').replaceChildren(...info.groups.map((g,i)=>new Option(g.spec+' · '+g.items.length+' 款',String(i))));
        $('trTarget').replaceChildren();
        dlg.showModal();chooseGroup();
      }catch(e){
        if(url.value.trim()!==v)return;
        $('trResume').hidden=!/^https:\/\/detail\.1688\.com\/offer\/\d{6,18}\.html(?:[?#]\S*)?$/i.test(v);
        notice(e instanceof SyntaxError?'款式数据不完整，请重新保存商品页。':e.message,true);
      }
      finally{find.disabled=false;find.textContent='五项设置'}
    }
    const auto=$('trAuto');
    let handed='',watchTimer;
    lifecycle.signal.addEventListener('abort',()=>clearTimeout(watchTimer),{once:true});
    // Follow only the newly submitted offer while its original canvas is idle.
    // The normal job view takes over polling after the last member is saved.
    function followOffer(offer,since,revision){
      clearTimeout(watchTimer);
      const current=()=>!lifecycle.signal.aborted&&view==='empty'&&change===revision&&handed===offer&&Date.now()-since<1800000;
      async function check(delay){
        if(!current())return;
        if(!document.hidden&&!document.querySelector('dialog[open]')){
          try{
            const {jobs}=await getJob();
            const last=jobs.find(job=>{
              const note=job.annotations[0];
              return job.createdAt>=since&&job.name.startsWith('1688-'+offer+'-')&&
                note?.setPlan?.trade&&note.batchIds.at(-1)===job.id&&['submitted','processing','complete'].includes(job.status);
            });
            if(!current())return;
            if(last&&!document.querySelector('dialog[open]')){
              const note=last.annotations[0];
              return void showRecord(note.batchIds[note.setPlan.returnIndex]);
            }
          }catch{ /* a temporary disconnect must not resubmit the message */ }
        }
        if(current())watchTimer=setTimeout(()=>check(Math.min(delay*2,30000)),delay);
      }
      watchTimer=setTimeout(()=>check(2500),1500);
    }
    auto.onclick=async()=>{
      if(!connected||auto.disabled||find.disabled||saving)return;
      const matches=[...url.value.matchAll(/(?:^|[\s(（【「《，,：:])https?:\/\/(?:detail\.|detail\.m\.|m\.)1688\.com\/offer\/(\d{6,18})\.html(?=$|[?#\s)）】」》，,。])/gi)];
      const id=/^\d{6,18}$/.test(url.value.trim())?url.value.trim():matches.length===1?matches[0][1]:'';
      if(!id){notice('请粘贴一个 1688 商品详情链接或商品编号。',true);url.focus();return}
      if(id===handed)return notice('已交给当前对话，请查看对话中的进度。');
      auto.disabled=find.disabled=url.disabled=true;
      auto.textContent='提交中…';
      const since=Date.now(),revision=change;
      try{
        const text='请直接在当前聊天用 prepare_1688_trade_set 按外贸模板制作整套图，自动包含全部配色与五金款。仅补印刷工艺、位置、方向、LOGO 颜色、产品尺寸，复用已授权的标志。先核对款式图，缺项一次问齐，资料齐全后直接生成并逐张交付，无需打开画布。商品链接 https://detail.1688.com/offer/'+id+'.html';
        handed=id;
        const response=await request('ui/message',{role:'user',content:[{type:'text',text}],_meta:{'openai/message':{target:'active',send:true}}});
        if(!response||response.isError)throw Error();
        followOffer(id,since,revision);
        notice('已交给当前对话。缺项在聊天里补充，结果会回到这里。');
      }catch{
        handed='';notice('未确认对话收到链接，请先核对聊天记录，再决定是否重试。',true);
      }finally{auto.disabled=find.disabled=url.disabled=false;auto.textContent='自动套图'}
    };
    find.onclick=()=>inspect();
    url.oninput=()=>{$('trResume').hidden=true;clearTimeout(watchTimer);handed='';};
    $('trPick').onclick=()=>$('trPage').click();
    $('trPage').onchange=e=>{const file=e.target.files[0];e.target.value='';if(file)void inspect(file)};
    url.onkeydown=e=>{if(!e.isComposing&&e.key==='Enter'){e.preventDefault();auto.click()}};
    listen(window,'paste',e=>{
      if(view!=='empty'||document.querySelector('dialog[open]')||saving||find.disabled)return;
      const link=e.clipboardData?.getData('text/plain').trim();
      if(e.target===url||!/^https:\/\/detail\.1688\.com\/offer\/\d+\.html(?:[?#]\S*)?$/i.test(link))return;
      e.preventDefault();url.value=link;url.oninput();url.focus();
    });
    $('trClose').onclick=()=>{if(!saving)dlg.close()};
    dlg.oncancel=e=>{if(saving)e.preventDefault()};
    $('trGroup').onchange=chooseGroup;
    for(const k of ['trWidth','trHeight','trDepth','trCommon','trSize','trLength','trAngle','trDegrees','trMethod','trPosition'])$(k).oninput=update;
    $('trUpload').onclick=()=>$('trFile').click();
    dlg.onclose=()=>{++selection;++logoId};
    $('trFile').onchange=e=>{
      const file=e.target.files[0];e.target.value='';
      if(file)void loadLogo(file);
    };
    listen(dlg,'drop',e=>{
      if(!filesDragged(e))return;
      e.preventDefault();e.stopPropagation();document.body.removeAttribute('data-drag');
      if(saving)return;
      if(e.dataTransfer.files.length!==1)return err('请一次拖入一张 SVG 或 PNG 标志。');
      void loadLogo(e.dataTransfer.files[0]);
    });
    async function loadLogo(file){
      if(saving||!dlg.open)return;
      const id=++logoId;
      logo='';$('trLogo').hidden=true;$('trUpload').textContent='＋ 上传 LOGO';err();update();
      const objectURL=URL.createObjectURL(file);
      try{
        if(file.size>2500000||!/\.(svg|png)$/i.test(file.name))throw Error('请上传 2.5 MB 以内的透明底 SVG 或 PNG。');
        const img=new Image();img.src=objectURL;await img.decode();
        if(id!==logoId||!dlg.open)return;
        const cv=document.createElement('canvas'),s=Math.min(1024/img.naturalWidth,1024/img.naturalHeight);
        cv.width=Math.max(1,Math.round(s*img.naturalWidth));cv.height=Math.max(1,Math.round(s*img.naturalHeight));
        const ctx=cv.getContext('2d');ctx.drawImage(img,0,0,cv.width,cv.height);
        const png=cv.toDataURL();logo=png.split(',')[1];$('trLogo').src=png;$('trLogo').hidden=false;$('trUpload').textContent='更换 LOGO';
      }catch(e){if(id===logoId)err(e.message||'请核对文件格式。')}
      finally{URL.revokeObjectURL(objectURL);if(id===logoId)update()}
    }
    submit.onclick=async()=>{
      if(saving||submit.disabled)return;
      saving=true;err();const controls=[...dlg.querySelectorAll('button,input,textarea,select')];
      controls.forEach(k=>k.disabled=true);
      const progress=$('trCost');progress.textContent='核对原图和印花，正在建单…';
      let ticket;
      try{
        ticket=await send('make',{token:info.token,group:num('trGroup'),indices:[...selected.keys()],logo,
          ink:$('trInk').value,process:$('trMethod').value,position:$('trPosition').value,
          angle:$('trAngle').value==='custom'?num('trDegrees'):num('trAngle'),
          ...($('trSize').value==='long'?{length:num('trLength')}:{width:num('trWidth'),height:num('trHeight'),depth:num('trDepth')}),target:num('trTarget'),common:$('trCommon').value});
        const {ids,count,labels}=ticket;
        const text=['请用 $product-image-annotation:product-image-workbench 执行外贸套图。以下 '+count+' 张各调用内置 ImageGen 一次。每张 read_product_image_edit 后逐张检查原图与近景，带 parts 复读，独立生成，检查后用 inspectionId 和 partResults 调用 finish_product_image_edit。白底款对齐第一张构图。已有终稿跳过。',
          ...ids.slice(0,count).map((id,i)=>labels[i]+' '+id),
          '未完成的单据标记失败并说明原因，禁止改画已完成单。全部通过后用第一条单号调用 compose_trade_set，沿用所选工艺、位置与方向，生成印花、尺寸和首图。列出每个独立文件的下载链接，只展示指定的第 '+(ticket.target+1)+' 张。'].join('\n');
        const response=await request('ui/message',{role:'user',content:[{type:'text',text}],_meta:{'openai/message':{target:'active',send:true}}});
        if(response?.isError){
          await Promise.allSettled(ids.map(id=>callTool('set_product_image_edit_status',{id,status:'failed',reason:'本次提交未被对话接收，请先核对聊天。',onlyIfPrepared:true})));
        }
        if(!response||response.isError)throw Error('未确认对话接收，请核对记录，避免重复发送。');
        await Promise.allSettled(ids.map(id=>setStatus(id,'submitted')));
        dlg.close();await showRecord(ids[ticket.target]);
        url.value='';logo='';$('trLogo').hidden=true;$('trUpload').textContent='＋ 上传 LOGO';$('trCommon').value='';
      }catch(e){err(e.message)}
      finally{saving=false;controls.forEach(k=>k.disabled=false);update();if(ticket)submit.disabled=true}
    };
  }


  const setPresets=['白底主图','使用场景','局部细节','卖点展示','尺寸示意','使用场景','局部细节','卖点展示','使用场景'];
  const printSet=['白底主图','使用场景','标志丝印','尺寸示意','组合首图'];
  const isLogo=ref=>/logo|标志|商标|徽标|徽章|印花/i.test(ref.purpose);
  const singleArtwork=list=>list.length===1 && !list[0].purpose?.trim();
  let setSource, setRows=[], setChosen, setInitialText, suggestTemplate;
  const setHint=(text,error=false)=>{
    $('setHint').textContent=text;
    $('setHint').toggleAttribute('data-error',error);
  };
  function setState(){
    const n=setRows.length, length=$('setText').value.length;
    const missing=setRows.some(r=>r.kind==='自定义'&&!r.extra.trim());
    const cover=setRows.findIndex(r=>r.kind==='组合首图');
    const print=setRows.some(r=>r.kind==='标志丝印');
    const invalid=cover>=0 && (cover!==n-1 || !['白底主图','使用场景'].every(k=>setRows.some(r=>r.kind===k)));
    const issue=length>1000?'共用要求超过 1000 字，请精简。':missing?'请补充自定义图片的要求。':
      print&&!references.length?'请先添加标志参考图。':
      print&&!singleArtwork(references)&&!references.some(isLogo)?'请先在画布把标志参考图的用途设为 LOGO。':invalid?'组合首图请放在最后，并保留白底主图和使用场景。':n<2?'请至少选择 2 张。':'';
    $('setSourceHint').textContent=references.length?(print?(singleArtwork(references)?'本张参考图仅用于丝印。':'标志仅用于丝印，其他参考图按用途使用。'):'已带入 '+references.length+' 张参考图，按用途使用。'):'每张都用这张原图，保留当前草稿';
    $('setCount').textContent=length+' / 1000';
    $('setCount').toggleAttribute('data-error',length>1000);
    for(const field of setDialog.querySelectorAll('button,textarea,select,input'))field.disabled=batchLocked;
    $('setAdd').disabled=batchLocked||n>=9;
    $('setSend').disabled=batchLocked||!!issue;
    $('setSend').textContent=batchLocked?'正在提交…':'生成 '+n+' 张';
    if(!batchLocked)setHint(issue||(cover>=0?'最后用本套成图合成 1000 × 1000 首图。':'一次提交，分别生成 '+n+' 张 PNG。'),!!issue);
  }
  function setOptions(){
    $('setReturn').replaceChildren(...setRows.map((r,i)=>new Option('第 '+(i+1)+' 张 · '+r.kind,String(i),false,r===setChosen)));
    setState();
  }
  function drawSet(){
    $('setRows').replaceChildren(...setRows.map((r,i)=>{
      const line=document.createElement('div'),num=document.createElement('span'),kind=document.createElement('select'),extra=document.createElement('input');
      const label='第 '+(i+1)+' 张';
      num.textContent=String(i+1).padStart(2,'0');
      for(const key of Object.keys(setTypes))kind.add(new Option(key,key));
      kind.value=r.kind;
      kind.setAttribute('aria-label',label+'用途');
      extra.setAttribute('aria-label',label+'补充要求');
      extra.value=r.extra;extra.maxLength=180;
      const coverField=()=>{
        const cover=r.kind==='组合首图';
        extra.readOnly=cover;
        if(cover)extra.placeholder='由本套成图自动排版';
        else extra.placeholder=r.kind==='自定义'?'这张要怎么拍？':'补充要求（选填）';
      };
      coverField();
      kind.onchange=()=>{
        if(kind.value==='组合首图'&&r.extra.trim()){kind.value=r.kind;return setHint('请先保留或清空本张补充要求。',true);}
        r.kind=kind.value;$('setTemplate').value='';coverField();setOptions();
      };
      extra.oninput=()=>{r.extra=extra.value;setState();};
      line.append(num,kind,extra,batchButton('×','删除'+label,()=>{
        suggestTemplate=false;setRows.splice(i,1);
        if(setChosen===r)setChosen=setRows[0];
        $('setTemplate').value='';drawSet();
      }));
      return line;
    }));
    setOptions();
  }
  function useTemplate(){
    const n=Number($('setTemplate').value);
    const next=($('setTemplate').value==='brand'?printSet:setPresets.slice(0,n)).map((kind,i)=>({kind,extra:setRows[i]?.kind===kind?setRows[i].extra:''}));
    if(setRows.some((r,i)=>r.extra&&!next[i]?.extra)){
      $('setTemplate').value='';return setHint('有已填写的单张要求，请手动增减图片以保留内容。',true);
    }
    setChosen=next[setRows.indexOf(setChosen)]||next[0];setRows=next;drawSet();
  }
  function suggestSet(){
    if (!suggestTemplate) return;
    const brief=$('setText').value;
    const print=references.some(isLogo) || (singleArtwork(references) &&
      /^\s*\d+[.、．]\s*[^\n]*(?:丝印|印标)/m.test(brief) && /^\s*\d+[.、．]\s*[^\n]*首图/m.test(brief));
    const next=print?'brand':'3';
    if (setRows.length && $('setTemplate').value===next) return;
    $('setTemplate').value=next;
    useTemplate();
  }
  $('setRows').addEventListener('input',()=>{suggestTemplate=false;});
  $('setTemplate').onchange=()=>{suggestTemplate=false;useTemplate();};
  $('setAdd').onclick=()=>{
    if(setRows.length>=9)return;
    suggestTemplate=false;
    const insert=setRows.length-Number(setRows.at(-1)?.kind==='组合首图');
    setRows.splice(insert,0,{kind:'自定义',extra:''});setChosen??=setRows[0];
    $('setTemplate').value='';drawSet();$('setRows').children[insert].querySelector('input').focus();
  };
  $('setText').oninput=()=>{suggestSet();setState();};
  $('setReturn').onchange=()=>{suggestTemplate=false;setChosen=setRows[Number($('setReturn').value)];};
  $('setClose').onclick=()=>setDialog.close();
  setDialog.oncancel=e=>{if(batchLocked)e.preventDefault();};
  $('quickSet').onclick=()=>{
    if(!photo||busy||batchLocked||setDialog.open)return;
    $('setRefs').replaceChildren(...references.map(ref=>{
      const img=document.createElement('img');img.src=ref.url;img.alt=ref.purpose||ref.name;img.title=img.alt;return img;
    }));
    $('setRefs').hidden=!references.length;
    if(setSource!==photo){
      setSource=photo;setRows=[];setChosen=undefined;
      $('setPhoto').src=photo.url;$('setName').textContent=photo.name;
      setInitialText=$('taskText').value;
      suggestTemplate=true;
      $('setText').value=setInitialText;
    } else if($('setText').value===setInitialText){
      $('setText').value=setInitialText=$('taskText').value;
    }
    suggestSet();setDialog.showModal();setState();
  };
  $('setSend').onclick=async()=>{
    if(batchLocked||$('setSend').disabled||photo!==setSource||!setChosen)return;
    const plan={labels:setRows.map(r=>r.kind),returnIndex:setRows.indexOf(setChosen)};
    const rows=setRows.map(({kind,extra},i)=>{
      const same=setRows.filter(r=>r.kind===kind);
      const variant=same.length>1?'同类中的第 '+(same.indexOf(setRows[i])+1)+' 张，'+['以正面为主','换一处环境或部位','换一个使用情境或近景'][same.indexOf(setRows[i])%3]+'，构图与其余图片有区别。':'';
      return {...photo,region:null,goal:kind+'。'+setTypes[kind]+variant+(extra.trim()?' 本张要求优先：'+extra.trim():'')};
    });
    await sendBatch(rows,$('setText').value.trim(),null,plan);
  };
  let setExporting=false;
  $('setSave').onclick=async()=>{
    if(setExporting||$('setSave').disabled||!record)return;
    const id=record.id;
    setExporting=true;$('setSave').disabled=true;
    $('setReceipt').textContent='正在核对每张终稿…';
    try{
      const saved=(await callTool('export_product_image_final',{id,action:'saveSet'},90000)).structuredContent;
      if(record?.id===id)$('setReceipt').textContent='已保存 '+saved.count+' 张 PNG 到下载文件夹 · '+saved.folder;
    }catch(e){if(record?.id===id)$('setReceipt').textContent=e.message;}
    finally{setExporting=false;if(view==='run')batchTabs(record);}
  };

  // One active conversation message carries all claimed orders. Never retry an uncertain dispatch.
  $('batchSend').onclick=async()=>{
    if(batchLocked || batchLoading || $('batchSend').disabled) return;
    await sendBatch(photos,$('batchText').value.trim());
  };
  async function sendBatch(rows,instruction,labels,plan) {
    const target=plan?.returnIndex??0;
    const message=plan ? setHint : labels ? splitHint : batchMessage;
    const state=plan ? setState : labels ? splitState : batchState;
    const close=()=>{
      if(plan){setDialog.close();setSource=null;$('setPhoto').removeAttribute('src');}
      else if(labels)splitDialog.close();
      else {photos=[];$('batchText').value='';$('batchGrid').replaceChildren();batch.close();}
    };
    batchLocked=true;state();
    const ids=rows.map(()=>randomId());
    const prepared=[];

    let attempted=false, failure='';
    try {
      if(labels||plan){
        await flushDraft();
        if ($('saveStatus').hasAttribute('data-error') || photo!==(plan?setSource:splitSource)) throw Error('原稿未保存，请返回画布确认。');
      }
      const refs=plan?await stageReferences(references):[];
      if(plan?.labels.includes('标志丝印') && singleArtwork(refs))refs[0].purpose='LOGO';
      for (const [i,p] of rows.entries()) {
        message('正在保存第 '+(i+1)+' 张…');
        const note=p.region || {tool:'rectangle',points:[[0,0],[1,1]],text:''};
        const args={id:ids[i],name:p.name,instruction:labels?p.instruction:instruction,
          annotations:JSON.stringify([{...note,batchIds:ids,...(plan?{setPlan:plan,text:p.goal}:{}),...(labels?{batchLabels:labels}:{})}])};
        if(plan && refs.length && plan.labels[i]!=='组合首图'){
          args.references=refs.filter(ref=>!isLogo(ref)||!plan.labels.includes('标志丝印')||plan.labels[i]==='标志丝印');
        }
        if((labels||plan) && i>0)args.from={id:ids[0],asset:'source'};
        else if(p.from)args.from=p.from;
        else args.source=encoded(p.url);
        if(p.region)args.mask=await exportMask([note],p);
        const saved=(await callTool('prepare_product_image_edit',args,45000)).structuredContent;
        if(saved?.id!==ids[i] || saved.status!=='prepared') throw Error('请到修图记录核对已有单据。');
        prepared.push(saved.id);
      }
      for (const id of ids) {
        const job=(await callTool('claim_product_image_edit_send',{id})).structuredContent;
        if (!job?.send || job.id!==id) throw Error('投递状态有变化，请到修图记录核对。');

      }
      const text=plan ? [
        '请用 $product-image-annotation:product-image-workbench 执行一键套图。同一商品，分别生成 '+ids.length+' 张独立 PNG。仅“组合首图”允许合成本套成图。只把第 '+(target+1)+' 张回传画布，不要逐张打开画布。',
        ...ids.map((id,i)=>'第 '+(i+1)+' 张 · '+plan.labels[i]+' 标注单 '+id),
        '按清单逐单 read_product_image_edit。若返回 composeCover，等前面各张完成后直接用 id 调 finish_product_image_edit 合成首图，无需另生图。其余单看原图和近景，带 parts 复读，再用每单的 referenced_image_paths 和 imagePrompt 调内置 ImageGen。核实每张后用 inspectionId 和 partResults 调用 finish_product_image_edit。已有终稿跳过，失败单单独标记 failed 后继续。最后列出所有终稿下载链接，仅展示指定的一张。'
      ].join('\n') : ['请批量修改以下 '+ids.length+' 张商品图。共用要求：'+instruction,
        ...ids.map((id,i)=>'第 '+(i+1)+' 张'+(labels?'（只保留'+labels[i]+'单品）':'')+'标注单 '+id),
        '逐单调用 read_product_image_edit，分别用各单干净底图调用内置 ImageGen 各生成一张，勿拼图。检查商品结构、材质、文字和边缘后逐单调用 finish_product_image_edit，返回各自下载链接。已有终稿跳过，失败单调用 set_product_image_edit_status 标记 failed，继续其他单。'].join('\n');
      attempted=true;
      const response=await request('ui/message',{role:'user',content:[{type:'text',text}],_meta:{'openai/message':{target:'active',send:true}}});
      if(response?.isError){attempted=false;throw Error('对话未接收批量请求。');}
      if(!response)throw Error('投递未确认，请先核对当前对话。');
      await Promise.allSettled(ids.map(id=>setStatus(id,'submitted')));
      close();
      await showRecord(ids[target]);
      // A split keeps the composite draft. A new edit should not overwrite it.
      if((labels||plan) && view==='run' && record?.id===ids[target]){
        slot=randomId();revision='';storedPhoto=undefined;draftId=undefined;
      }
    } catch(e){
      if(!attempted) {
        await Promise.allSettled(prepared.map(id=>callTool('set_product_image_edit_status',{id,status:'failed',onlyIfPrepared:true,reason:'批量投递中断，未发往对话。'})));
        failure=e.message;
      } else {
        close();
        await showRecord(ids[target]);
        notice('投递未确认，请核对对话和修图记录，不会自动重发。',true);
      }
    } finally {batchLocked=false;state();if(failure)message(failure,true);}
  }

  let batchTimer;
  function batchTabs(job) {
    clearTimeout(batchTimer);
    if(view!=='run'||record?.id!==job.id)return;
    const {batchIds:ids,batchLabels,setPlan:plan}=job.annotations[0]||{},bar=$('batchBar');
    const labels=plan?.labels||batchLabels;
    const isSet=plan&&ids.includes(job.id);
    const updateSet=()=>{
      if(!isSet||record?.id!==job.id||view!=='run')return;
      const done=Array.from(bar.children).filter(b=>b.dataset.done).length;
      $('setProgress').hidden=false;
      $('setSummary').textContent='套图 '+done+'/'+ids.length+' · 回传第 '+(plan.returnIndex+1)+' 张';
      $('setSave').disabled=done!==ids.length||setExporting;
      $('setRetry').hidden=record.status!=='failed';
      $('setRetry').disabled=transmitting||busy;
    };
    bar.hidden=!Array.isArray(ids)||!ids.includes(job.id)||ids.length>(plan?.trade?20:isSet?9:splitLimit);
    if(bar.hidden)return;
    const owner=JSON.stringify([ids,labels]);
    if(bar.dataset.owner!==owner){
      bar.dataset.owner=owner;
      bar.replaceChildren(...ids.map((id,i)=>{
        const label=labels?.[i] || '第 '+(i+1)+' 张';
        const button=batchButton(label,'查看第 '+(i+1)+' 张'+(labels?.[i]?' '+labels[i]:''),()=>{
          if(busy||transmitting)return;
          if(record?.id===id){
            if(pendingRecord){++change;markSwitch(null);notice();}
          }else void showRecord(id);
        });
        button.dataset.id=id;
        return button;
      }));
    }
    const active=bar.children[ids.indexOf(job.id)];
    if(active.getAttribute('aria-current')!=='true'){
      for(const button of bar.children)button.setAttribute('aria-current',String(button===active));
      bar.scrollLeft=active.offsetLeft-bar.offsetLeft-(bar.clientWidth-active.offsetWidth)/2;
    }
    const watches=ids.map(async(id,i)=>{
      const button=bar.children[i];
      if(button.dataset.done)return false;
      const label=labels?.[i] || i+1;
      try{
        const item=id===record.id?record:await getJob(id);
        if(!button.isConnected || record?.id!==job.id || view!=='run')return false;
        const composing=plan?.trade&&i>plan.labels.indexOf('使用场景')&&item.status==='submitted';
        button.textContent=(isSet?(i+1)+' ':'')+label+' · '+(item.status==='complete'?'已完成':composing?'待合成':statuses[item.status]?.[0]||'待核实');
        if(item.status==='complete')button.dataset.done='1';
        if(item.status==='failed')return false;
        return id!==job.id&&!button.dataset.done;
      }catch{
        if(button.isConnected && record?.id===job.id) button.textContent=label+' · 待核实';
        return id!==job.id;
      }
    });
    updateSet();
    Promise.all(watches).then(active=>{
      updateSet();
      if(active.some(Boolean)&&record?.id===job.id&&view==='run'&&!document.hidden&&bar.dataset.key===job.id+job.status)
        batchTimer=setTimeout(()=>batchTabs(record),4000);
    });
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
    const pending=q?.parts?.filter(p=>p.status!=='符合'||p.weaker).length;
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
        state.textContent=(part.weaker && part.status==='符合'?'细节变弱':part.status)+' ›';
        row.append(state);
        row.toggleAttribute('data-check',part.status!=='符合'||Boolean(part.weaker));
        row.disabled=!recordImages.result;
        row.onclick=async()=>{
          $('detailNext').hidden=false;
          await inspectDetail(false,4,true);
          if(detail.open && record?.id===orderId) focusDetail(index);
        };
        parts.append(row);
      }
    }
    $('qualityTitle').textContent=prefix+' '+width+' × '+height+' · '+(q?.composed?'由本套终稿合成':q?.changed==null?'暂无完整质检':!q.visible?'改动较弱，请对比':
      pending ? pending+' 项需复核' : q.trade ? q.trade : weak ? weak+' 处细节建议复核' : lock?.applied?'主体内部沿用原图':lock?'原件未合成，请比对':q.parts?.length?q.parts.length+' 项部件核对' : q.outside===null?'查看质检':q.outside===0?'选区外未变':'请复核选区外');
    $('qualityDetails').textContent=q?.composed?'白底排版，未单独生图。请检查商品比例、印标和留白。':(q?.imprint?(q.imprint.applied?'终稿已按印面轮廓还原徽章原稿，请放大复核。':'未识别到完整的同色圆形印面，保留生成图。'):'')+(lock?(lock.applied?
      (lock.trim?'改色带之外的商品内部沿用':lock.joint?'框外商品内部沿用':'主体内部沿用')+(lock.scaled?'等比例缩放后的':'')+'原图，'+(lock.trim?'改色带、':lock.joint?'修改区、':'')+'边缘与阴影沿用场景图。':
      lock.reason+'，保留模型回图。'):'')+(width!==record.width||height!==record.height?'原图 '+record.width+' × '+record.height+'，按成图尺寸对比。':'')+
      (q?.changed==null?'本单没有完整逐像素报告。':'变化 '+q.changed+' 像素。'+
      (q.outside===null?'':'选区外变化 '+q.outside+' 像素。')+(q.protectedPixels?'保护区变化 '+q.protectedChanges+' 像素。':''))+
      (recordImages.result&&!full?'画布为适屏预览。点「查看细节」读取原尺寸，下载保留完整 PNG。':'')+(weak?'原图有 '+weak+' 处边缘变弱，可能受位置或光线影响，请点「查看细节」核对。':'请复核文字、材质和颜色。')+
      (q?.review?(q.imprint?' 生成图核对 · ':' 图像核对 · ')+q.review:'');
  }

  function renderRecord() {
    $('browseResults').hidden = record?.status !== 'complete';
    const q=record.quality;
    $('quality').hidden=record.status!=='complete';
    $('quality').toggleAttribute('data-warning',!q || (!q.visible && !q.composed) || q.parts?.some(p=>p.status!=='符合'||p.weaker) || Boolean(q.landmarks?.some(p=>p.weaker)));
    qualityLabel();
    if (record.annotations[0]?.batchIds && $('batchBar').dataset.key!==record.id+record.status) {
      $('batchBar').dataset.key=record.id+record.status;
      batchTabs(record);
    }

    const batch=record.annotations[0];
    const toCompose=record.status==='submitted'&&batch?.setPlan?.trade&&batch.batchIds.indexOf(record.id)>batch.setPlan.labels.indexOf('使用场景');
    const [label, details] = toCompose ? ['等待合成','白底图和使用场景完成后，自动合成丝印、尺寸和展示首图。']
      : statuses[record.status] ?? ['状态待核实', '请刷新状态。'];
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
    $('follow').hidden = !recordImages.result || record.status !== 'complete' || record.annotations.every(isProtected);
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
      const image = await recordPreview(id, 'result');
      if (recordImages !== images || view !== 'run') return;
      images.result = image;
      $('follow').hidden = record.annotations.every(isProtected);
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

  // Large results use a light overview. Only the detail dialog needs the
  // lossless file. Keep at most this order's two images until it closes.
  const detailAssets = new Map();
  async function fullAsset(id, asset, key) {
    const cacheKey = id + '/' + asset;
    if (detailAssets.has(cacheKey)) return detailAssets.get(cacheKey);
    const pieces = [];
    let offset = 0, total;
    do {
      const r = (await callTool('get_product_image_edit_asset', {id, asset, mode:'detail', offset})).structuredContent;
      if (key !== inspection || record?.id !== id) return;
      if (!Number.isSafeInteger(r?.size) || r.size > 72 * 1024 * 1024 || (total && r.size !== total) ||
          r.offset !== offset || !r.data || !Number.isSafeInteger(r.next) || r.next <= offset || r.next > r.size)
        throw Error('原尺寸文件读取不完整');
      total = r.size;
      pieces.push(r.data);
      offset = r.next;
    } while (offset < total);
    const url='data:image/png;base64,'+pieces.join('');
    detailAssets.set(cacheKey, url);
    return url;
  }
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
    const label=source?'原图':'终稿',id=record.id;
    const active=()=>key===inspection && view==='run' && record?.id===id;
    let actual=url;
    if(!url.startsWith('data:image/png;')){
      $('detailHeading').textContent='正在读取原尺寸'+label+'…';
      if(!detail.open)detail.showModal();
      try { actual=await fullAsset(id,source?'source':'result',key); }
      catch { actual=url; }
    }
    if(!active() || !actual)return;
    img.src=actual;
    try { await img.decode(); }
    catch {
      if(active()){ if(detail.open)detail.close(); notice('无法打开细节，请重新打开本单。',true); }
      return;
    }
    if(!active())return;
    $('detailHeading').textContent=label+(actual.startsWith('data:image/png;')?'':'预览（原尺寸未载入）')+' · '+img.naturalWidth+' × '+img.naturalHeight;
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
    $('partHint').textContent=spot.label ? [spot.label,spot.weaker?'终稿细节变弱，请对比原图':'',spot.basis>1?'参考图 '+(spot.basis-1):'',spot.fact].filter(Boolean).join(' · ') : spot.weaker ? '这里的边缘变弱，请对比原图。' : '';
    aimAt(spot.x,spot.y);
  }
  $('detailNext').onclick=()=>focusDetail(focusIndex+1);
  $('detailClose').onclick=()=>detail.close();
  detail.onclose=()=>{inspection++;detailAssets.clear();dragDetail=null;$('detailPhoto').removeAttribute('src');};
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
  observe($('runImage'), sizeResult);

  function displayRecord(next, images) {
    ++change;
    $('setProgress').hidden=true;
    $('setReceipt').textContent='';
    $('batchBar').hidden=true;
    $('batchBar').dataset.key='';
    if (!next.annotations[0]?.batchIds) $('batchBar').dataset.owner='';
    $('quality').open=false;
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
    $('runInstruction').textContent = (scenePrefix.test(next.instruction) ? '场景要求：' : next.annotations.some(wholeImage) ? '整图要求：' : '共用要求：') + (next.instruction || '');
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

  let pendingRecord;
  function markSwitch(request) {
    pendingRecord = request;
    const switching = Boolean(request);
    $('run').setAttribute('aria-busy', String(switching));
    for (const button of $('batchBar').children)
      button.toggleAttribute('data-opening', button.dataset.id === request?.id);
    for (const target of [$('run').querySelector('.layout'), $('exportTools'), $('exportMessage'), $('compare')])
      target.inert = switching;
  }

  async function showRecord(id) {
    if (pendingRecord?.id === id && pendingRecord.generation === change) return;
    const generation = ++change;
    const request = {id, generation};
    const switching = view === 'run' && record?.id !== id;
    if (switching) markSwitch(request);
    const delay = setTimeout(() => {
      if (generation === change) notice('正在找回标注单…');
    }, 250);
    try {
      const previous = followDraft;
      if (switching && previous?.dirty) {
        await previous.saving;
        if (generation !== change) return;
        if (previous.failed) throw Error('续修草稿未保存，仍停在原图。请核对后重试。');
      }
      const job = await getJob(id);
      if (generation !== change) return;
      if (!job?.id || job.id !== id) throw new Error('找不到这条标注单。');
      const [source, result, extras] = await Promise.all([
        recordPreview(id, 'source'),
        job.status === 'complete' ? recordPreview(id, 'result') : undefined,
        Promise.all((job.references ?? []).map(async (ref, index) => ({
          ...ref, url:await recordPreview(id, 'reference', index), index, from:id,
        }))),
      ]);
      if (generation !== change) return;
      displayRecord(job, { source, result, references: extras });
      notice();
    } catch (error) {
      if (generation === change) notice(error.message, true);
    } finally {
      clearTimeout(delay);
      if (pendingRecord === request) markSwitch(null);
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
  $('retrySend').onclick = ()=>transmit();
  $('setRetry').onclick = ()=>transmit(true);
  listen(document, 'visibilitychange', () => {
    if (!document.hidden) {
      void refreshRecord();
      if(view==='run' && record?.annotations[0]?.batchIds)batchTabs(record);
    }
  });

  function openHostResult() {
    return hostGallery ? showGallery(hostId) : showRecord(hostId);
  }

  async function showGallery(id) {
    if (busy || transmitting || importing || pendingReferences || gesture || adjustment) return;
    busy = true;
    controls();
    try {
      if (view === 'editor') {
        await flushDraft();
        if ($('saveStatus').hasAttribute('data-error') || saveTimer) return;
      }
      if (view === 'run' && followDraft?.dirty) {
        await followDraft.saving;
        if (followDraft.failed) throw Error('续修草稿未保存，请先重试。');
      }
      ++change; // Stop an in-flight default draft or history restore before it can replace the requested set.
      const job = await getJob(id);
      const note = job.annotations[0] || {};
      const batch = note.batchIds;
      const ids = Array.isArray(batch) && batch.includes(id) && batch.length <= 20 ? batch : [id];
      const labels = note.setPlan?.labels || note.batchLabels || [];
      galleryOrigin = id;
      const generation = ++change;
      show('gallery');
      notice();
      $('galleryCount').textContent = ids.length + ' 张';
      const grid = $('galleryGrid');
      grid.replaceChildren();
      const cells = ids.map((key,i) => {
        const card = document.createElement('figure'), caption = document.createElement('figcaption');
        const img = document.createElement('img'), label = document.createElement('span');
        const title = labels[i] || (ids.length === 1 ? '终稿' : '成图');
        label.textContent = (i+1) + ' · ' + title;
        label.title = title;
        img.alt = title;
        const button = document.createElement('button');
        button.type = 'button';
        button.disabled = true;
        button.textContent = '载入中…';
        button.setAttribute('aria-label','修改这张 · 第 '+(i+1)+' 张 '+title);
        caption.append(label,button);
        card.append(img,caption);
        grid.append(card);
        async function load() {
          try {
            const item = key === id ? job : await getJob(key);
            if (item.id !== key || item.status !== 'complete') throw Error('这张图还未完成。');
            const url = imageUrl(await callTool('get_product_image_edit_asset',{id:key,asset:'result',mode:'thumbnail'}));
            if (generation !== change) return;
            img.src = url;
            await img.decode();
            button.textContent = '修改这张';
            button.onclick = () => editFinal(item, label.textContent, button);
          } catch (error) {
            button.textContent = '重新加载';
            button.title = error.message;
            button.setAttribute('aria-label','重新加载第 '+(i+1)+' 张');
            button.onclick = () => showGallery(id);
          }
          button.disabled = false;
        }
        return load;
      });
      // Bound concurrent reads even for a large batch. Each card works as soon as it loads.
      const worker = async () => {
        while (generation === change && cells.length) await cells.shift()();
      };
      void Promise.all([worker(),worker(),worker()]);
      window.scrollTo(0,0);
      grid.children[ids.indexOf(gallerySelection)]?.scrollIntoView({block:'nearest'});
    } catch (error) { notice(error.message,true); }
    finally { busy = false; controls(); }
  }

  async function editFinal(job, label, button) {
    if (busy || view !== 'gallery') return;
    busy = true;
    button.setAttribute('aria-busy','true');
    button.textContent = '正在打开…';
    controls();
    const generation = change;
    try {
      gallerySelection = job.id;
      $('editingName').textContent = label;
      // Use the order ID as a private draft slot. Saving a different card must never replace it.
      if (await restoreDraft(job.id) || change !== generation) return;
      const url = await recordPreview(job.id,'result');
      if (generation !== change) return;
      slot = job.id;
      revision = '';
      storedPhoto = undefined;
      editPhoto({url, ...resultDimensions(job), name:job.name, from:{id:job.id,asset:'result'}});
    } catch (error) { notice(error.message,true); }
    finally {
      button.removeAttribute('aria-busy');
      button.textContent = '修改这张';
      busy = false;
      controls();
    }
  }
  $('allResults').onclick = () => showGallery(galleryOrigin);
  $('browseResults').onclick = () => showGallery(record.id);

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
    }, useResult ? [] : current.annotations.map(item=>{
      if(!item.setPlan)return item;
      const {setPlan,batchIds,...single}=item;
      return single;
    }), recordImages.references.map(ref => ({...ref})), useResult ? '' : current.instruction);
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
      $('copyId').textContent = windowsKeys ? '已选中，按 Ctrl+C' : '已选中，按 ⌘C';
    }
  };
  $('editAgain').onclick = () => keepEditing(false);
  $('editResult').onclick = () => keepEditing(true);

  const presets = [
    {id:'split-colors',name:'拆单品颜色',text:'先确定合图中的所有颜色单品，再按颜色分别生成独立商品图，每张只保留一个颜色。各图商品角度、方向、画面占比和留白一致，保留原色、结构、材质和图案，完整居中，使用干净白底。'},
    {id:'clarity',name:'修复清晰度',text:'提高清晰度，修复模糊边缘和噪点，保持商品结构、原始色彩、文字与材质真实。'},
    {id:'cutout',name:'商品抠图',text:'抠出完整商品，背景透明，保留真实轮廓、镂空和半透明边缘，去掉杂边。'},
    {id:'watermark',name:'去水印',text:'仅去除画面中的水印，按周围纹理和光影自然补全，保留商品本身的商标、印花和文字。'},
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
    if (key === 'split-colors') {
      if (picker.open) picker.close();
      openColorSplit(text, field);
      return;
    }
    const original = field.value;
    const insert = original.trim() ? original.trimEnd() + '\n' + text : text;
    if (insert.length > field.maxLength) {
      if (!picker.open) picker.showModal();
      return promptFeedback('合并后超过 1000 字，请先精简当前要求。', true);
    }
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
    $('promptHeading').textContent = item?.preset ? '编辑内置提示词' : item ? '编辑常用提示词' : '新增常用提示词';
    $('promptName').value = item?.name ?? '';
    $('promptBody').value = item?.text ?? text;
    $('deletePrompt').hidden = !item || !!item.preset;
    $('resetPrompt').hidden = !item?.preset;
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
    const render = (items, editable = false) => {
      const rank = item => {
        const position = recentPrompts.indexOf(item.id || item.name);
        return position < 0 ? Infinity : position;
      };
      if (!reusing) items.sort((a, b) => rank(a) - rank(b));
      const filter = () => {
        const query = search.value.trim().toLocaleLowerCase();
        for (const row of $('promptList').children) row.hidden = !row.dataset.search.includes(query);
      };
      search.oninput = filter;
      $('promptList').replaceChildren(...items.map(item => {
        const row = document.createElement('div');
        row.dataset.search = [item.name, item.text, item.preset?.name, item.id === 'split-colors' ? '拆分单品' : ''].join(' ').toLocaleLowerCase();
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
        if (item.id && editable) {
          const edit = document.createElement('button');
          edit.className = 'quiet';
          edit.textContent = '编辑';
          edit.setAttribute('aria-label', '编辑' + item.name);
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
      const {items, overrides = []} = (await callTool('product_image_prompts',{action:'list'})).structuredContent;
      const builtins = presets.map(preset => ({...(overrides.find(item => item.id === preset.id) || preset), preset}));
      if (requestId === promptRequest) render([...items, ...builtins], true);
    } catch {
      if (requestId !== promptRequest) return;
      render(presets);
      promptFeedback('无法读取本机常用提示词，请重新打开。',true);
    }
  }

  async function changePrompt(action) {
    if (writingPrompt) return;
    const item = editingPrompt;
    if (item?.preset && $('promptName').value.trim() === item.preset.name && $('promptBody').value.trim() === item.preset.text) {
      if (!item.revision) return listPrompts();
      action = 'remove';
    }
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
  $('resetPrompt').onclick = () => {
    $('promptName').value = editingPrompt.preset.name;
    $('promptBody').value = editingPrompt.preset.text;
    promptFeedback('已填回默认内容，保存后生效。');
  };
  $('promptEditor').oninput = () => {
    promptFeedback('');
    $('deletePrompt').textContent = '删除';
  };
  $('promptEditor').onsubmit = event => { event.preventDefault(); void changePrompt(editingPrompt ? 'update' : 'create'); };
  $('deletePrompt').onclick = () => {
    if ($('deletePrompt').textContent === '确认删除') void changePrompt('remove');
    else $('deletePrompt').textContent = '确认删除';
  };

  let exporting = false;
  async function exportResult(action) {
    if (exporting || pendingRecord || view !== 'run' || record?.status !== 'complete') return;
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
      const result = (await callTool('export_product_image_final',{id,action},action === 'saveAs' ? 185000 : 30000)).structuredContent;
      const labels = {saved:'已保存终稿',opened:'已交给系统打开',revealed:'已请求系统定位文件',source:'原单终稿路径',cancelled:'已取消保存'};
      if (!Object.hasOwn(labels,result.status) || (result.status !== 'cancelled' && !result.path)) throw new Error('无法核实保存结果。');
      const {width,height}=resultDimensions(record);
      report(labels[result.status]+(result.status==='saved'?' · PNG '+width+' × '+height:''),result.path);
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

  $('historyButton').title = '查看修图记录和草稿';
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
      if (hostId) await openHostResult();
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
        if (!change && view === 'empty' && jobs[0]) {
          const note=jobs[0].annotations[0];
          await showRecord(note.setPlan?note.batchIds[note.setPlan.returnIndex]:jobs[0].id);
        }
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
  if (handoff) {
    resumeEdit(handoff.state);
    handoff.version = version;
    handoff.activate = acknowledge;
  } else if (embedded) void connect();
})();
