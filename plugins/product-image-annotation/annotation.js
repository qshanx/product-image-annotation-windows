(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const embedded = window.parent !== window;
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
  const drawingSizes = { arrow: 40, brush: 24 };
  const narrow = matchMedia('(max-width: 610px)');
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const statuses = {
    prepared: ['已保存', '发送状态待确认。可以先看聊天是否已收到这单。'],
    submitted: ['已发给 Codex', '等候 Codex 读取这单的原图和批注。'],
    processing: ['Codex 正在处理', 'Codex 已读取素材，生成过程可在当前对话里查看。'],
    complete: ['终稿已就绪', '可对比修改前后、下载，或在成图上继续标注。'],
    failed: ['本次未完成', '可恢复原批注，调整后再发。'],
  };
  const hints = {
    rectangle: '拖框圈住要改的细节，边缘留一点余量。',
    brush: '涂过哪里，就改哪里。',
    arrow: '点一下目标，或把箭尖拖向要改的位置。',
    pan: '拖动查看细节，也可用双指移动。',
  };
  let photo;
  let reference;
  let annotations = [];
  let selected = null;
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
  let reopenedRun = false;
  let transmitting = false;
  let pollTimer;
  let loadingStatus = false;
  let hostId;

  function notice(text = '', error = false) {
    $('notice').textContent = text;
    $('notice').hidden = !text;
    $('notice').toggleAttribute('data-error', error);
  }

  function controls() {
    const start = $('primary');
    const instruction = $('taskText').value.trim();
    const missing = instruction ? -1 : annotations.findIndex(item => !item.text.trim());
    const needsText = !instruction && !annotations.length;
    const whole = !annotations.length || annotations.some(wholeImage);
    start.hidden = !embedded || !$('reconnect').hidden || view === 'empty' || (view === 'run' && record?.status !== 'complete');
    start.textContent = view === 'run' ? '下载终稿' : busy ? '正在发送…' : whole ? '整图发送' : '发送给 Codex';
    if (view === 'editor' && !busy) {
      if (!connected) start.textContent = '连接中…';
      else if (missing !== -1) start.textContent = '填写第 ' + (missing + 1) + ' 处';
      else if (needsText) start.textContent = '写修改要求';
    }
    start.disabled = busy || (view === 'editor' && (!connected || Boolean(gesture || adjustment || touchTransform)));
    start.title = view === 'editor' && missing !== -1 ? '跳到尚未填写的批注' : '';
    $('undo').disabled = busy || !undoStack.length;
    $('redo').disabled = busy || !redoStack.length;
    $('whole').disabled = busy || !!annotations.length;
    $('historyButton').disabled = busy || transmitting || !connected;
    for (const name of ['newImage', 'editAgain', 'editResult']) $(name).disabled = busy || transmitting;
    $('showResult').disabled = $('showComparison').disabled = !recordImages.result;
    for (const name of ['moreButton', 'replace', 'taskText', 'noteText', 'addReference', 'removeReference', 'removeNote', 'reverse', 'size']) $(name).disabled = busy;
    for (const button of tools) button.disabled = busy;
  }

  function show(next) {
    view = next;
    for (const name of ['empty', 'editor', 'run']) $(name).hidden = name !== view;
    const image = view === 'run' ? record : photo;
    $('fileName').hidden = view === 'empty' || !image;
    $('fileName').textContent = image ? image.name + ' · ' + image.width + ' × ' + image.height : '';
    $('fileName').title = $('fileName').textContent;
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

  function allowReplace() {
    if (view !== 'editor' || (!reference && !annotations.length && !$('taskText').value.trim())) return Promise.resolve(true);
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
      if (generation !== change || !(await allowReplace()) || generation !== change) return;
      editPhoto(next);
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
  $('drop').onclick = $('newImage').onclick = chooseFile;
  const moreMenu = $('moreMenu');
  $('replace').onclick = () => { moreMenu.hidePopover(); chooseFile(); };
  moreMenu.addEventListener('beforetoggle', event => {
    if (event.newState !== 'open') return;
    const button = $('moreButton').getBoundingClientRect();
    moreMenu.style.top = button.bottom + 5 + 'px';
    moreMenu.style.right = Math.max(10, innerWidth - button.right) + 'px';
    moreMenu.style.left = 'auto';
    moreMenu.style.bottom = 'auto';
  });
  $('addReference').onclick = fileInput('referenceUpload', async ([file]) => {
    if (view !== 'editor' || busy) return;
    const generation = change;
    try {
      const extra = await localPhoto(file, maxReferencePixels);
      if (generation !== change || view !== 'editor' || busy) return;
      reference = extra;
      draftId = undefined;
      renderReference();
      notice();
    } catch (error) {
      if (generation === change) notice(error.message, true);
    }
  });
  $('removeReference').onclick = () => {
    reference = undefined;
    draftId = undefined;
    renderReference();
  };

  function renderReference() {
    $('referenceCard').hidden = !reference;
    $('addReference').hidden = Boolean(reference);
    if (reference) {
      $('referenceThumb').src = reference.url;
      $('referenceName').textContent = reference.name;
      $('referenceName').title = reference.name;
    } else $('referenceThumb').removeAttribute('src');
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
    if (event.target.closest?.('textarea,input,dialog')) return;
    const files = [...(event.clipboardData?.files ?? [])].filter(file => !file.type || file.type.startsWith('image/'));
    if (!files.length) return;
    event.preventDefault();
    void choose(files);
  });

  function editPhoto(next, items = [], extra, instruction = '') {
    ++change;
    photo = next;
    reference = extra;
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
    syncSize();
    drawOverlay();
    placeNotePanel();
  }

  function scale(factor, event) {
    if (gesture || adjustment || touchTransform) return;
    zoom = clamp(zoom * factor, 1, 12);
    sizeImage(event);
  }

  $('zoomIn').onclick = () => scale(1.35);
  $('zoomOut').onclick = () => scale(1 / 1.35);
  $('fit').onclick = () => scale(1 / zoom);
  viewport.addEventListener('wheel', event => {
    if (!(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
    scale(Math.exp(-clamp(delta, -100, 100) / 280), event);
  }, { passive: false });
  new ResizeObserver(() => sizeImage()).observe(viewport);

  function drawRegion(target, region) {
    const { width, height } = target.canvas;
    const points = region.points.map(([x, y]) => [x * width, y * height]);
    const [first, end] = points;
    if (region.tool === 'rectangle') {
      target.fillRect(first[0], first[1], end[0] - first[0], end[1] - first[1]);
      return;
    }
    const size = region.diameter * width;
    const center = region.tool === 'arrow' ? end : first;
    if (region.tool === 'brush' && end) {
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

  function drawArrow(region) {
    if (region.tool !== 'arrow') return;
    const [[x, y], [tipX, tipY]] = region.points.map(([u, v]) => [u * canvas.width, v * canvas.height]);
    const length = Math.hypot(tipX - x, tipY - y);
    if (!length) return;
    const stroke = Math.max(2, 2 * canvas.width / $('sheet').clientWidth);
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
    context.clearRect(0, 0, canvas.width, canvas.height);
    const items = gesture ? [...annotations, gesture] : annotations;
    items.forEach((item, index) => {
      context.strokeStyle = context.fillStyle = index === selected || item === gesture ? '#08c9946e' : '#0ebd9148';
      if (wholeImage(item)) {
        context.strokeStyle = '#079c72';
        context.lineWidth = 4;
        context.strokeRect(2, 2, canvas.width - 4, canvas.height - 4);
      } else {
        drawRegion(context, item);
        if (index === selected && item.tool === 'rectangle') {
          const [[x, y], [u, v]] = item.points;
          context.strokeStyle = '#08775b';
          context.lineWidth = Math.max(1, 1.5 * canvas.width / $('sheet').clientWidth);
          context.strokeRect(x * canvas.width, y * canvas.height, (u - x) * canvas.width, (v - y) * canvas.height);
        }
      }
    });
    items.forEach(drawArrow);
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
    return [clamp((event.clientX - box.left) / box.width, 0, 1), clamp((event.clientY - box.top) / box.height, 0, 1)];
  }

  function anchor(item) {
    const [first, last] = item.points;
    if (item.tool === 'rectangle') return [Math.min(first[0], last[0]), Math.min(first[1], last[1])];
    return first;
  }

  function setPan() {
    viewport.toggleAttribute('data-pan', holdingSpace || drawingTool === 'pan');
  }

  function selectTool(tool) {
    drawingTool = tool;
    for (const button of tools) button.setAttribute('aria-pressed', String(button.dataset.tool === tool));
    $('hint').textContent = hints[tool];
    $('sizeField').hidden = !Object.hasOwn(drawingSizes, tool);
    setPan();
    syncSize();
  }
  for (const button of tools) button.onclick = () => selectTool(button.dataset.tool);

  function syncSize() {
    const item = annotations[selected];
    const relevant = item && (item.tool === drawingTool || (item.tool === 'point' && drawingTool === 'arrow'));
    $('sizeLabel').textContent = relevant ? '选中范围' : '范围';
    if ($('sizeField').hidden) return;
    $('size').value = relevant ? clamp(Math.round(item.diameter * $('sheet').clientWidth), 6, 120) : drawingSizes[drawingTool];
  }

  $('size').oninput = () => {
    const item = annotations[selected];
    drawingSizes[drawingTool] = Number($('size').value);
    if (!item || (item.tool !== drawingTool && !(item.tool === 'point' && drawingTool === 'arrow'))) return;
    if (resizingNote !== item) {
      remember();
      resizingNote = item;
    }
    item.diameter = Math.min(1, Number($('size').value) / $('sheet').clientWidth);
    draftId = undefined;
    paintMarkers();
    drawOverlay();
  };
  $('size').onchange = () => { resizingNote = undefined; };

  function remember(snapshot = annotations) {
    undoStack.push(structuredClone(snapshot));
    if (undoStack.length > 40) undoStack.shift();
    redoStack.length = 0;
    draftId = undefined;
    controls();
  }

  function undoOrRedo(from, to) {
    if (busy || gesture || adjustment || touchTransform || !from.length || view !== 'editor') return;
    const previousLength = annotations.length;
    to.push(structuredClone(annotations));
    annotations = from.pop();
    if (annotations.length !== previousLength || !annotations[selected]) selected = null;
    noteEditing = false;
    draftId = undefined;
    renderNotes();
  }
  $('undo').onclick = () => undoOrRedo(undoStack, redoStack);
  $('redo').onclick = () => undoOrRedo(redoStack, undoStack);

  function wholeImage(item) {
    if (item.tool !== 'rectangle') return false;
    const [[x, y], [u, v]] = item.points;
    return Math.min(x, u) === 0 && Math.max(x, u) === 1 && Math.min(y, v) === 0 && Math.max(y, v) === 1;
  }

  function addNote(item, focus = true) {
    if (annotations.length >= maxNotes) return notice('每单最多 8 处批注。', true);
    if (annotations.some(wholeImage) || (wholeImage(item) && annotations.length)) return notice('整图和局部请分开提交。', true);
    remember();
    annotations.push({ ...item, text: '' });
    notice();
    openNote(annotations.length - 1, false, focus);
  }

  $('whole').onclick = event => {
    moreMenu.hidePopover();
    addNote({ tool: 'rectangle', points: [[0, 0], [1, 1]] }, event.pointerType !== 'touch');
  };

  function placeMarker(marker, item) {
    let [u, v] = anchor(item);
    let offset = u < .08 ? '+ 23px' : '- 22px';
    if (item.tool === 'point') {
      const [x] = item.points[0];
      const direction = x < .74 ? 1 : -1;
      u = x + direction * item.diameter / 2;
      offset = direction > 0 ? '+ 14px' : '- 14px';
    }
    marker.style.left = 'clamp(12px,calc(' + u * 100 + '% ' + offset + '),calc(100% - 12px))';
    marker.style.top = 'clamp(12px,' + v * 100 + '%,calc(100% - 12px))';
  }

  function paintMarkers() {
    const markers = $('markers');
    markers.replaceChildren();
    annotations.forEach((item, index) => {
      const marker = document.createElement('button');
      marker.type = 'button';
      marker.className = 'marker';
      marker.textContent = String(index + 1);
      marker.setAttribute('aria-label', '批注 ' + (index + 1));
      marker.setAttribute('aria-pressed', String(selected === index));
      placeMarker(marker, item);
      marker.onclick = event => openNote(index, false, event.pointerType !== 'touch');
      markers.append(marker);
    });
  }

  const handleNames = {
    rectangle: ['调整框选起点', '调整框选对角'],
    arrow: ['移动箭尾', '移动箭尖'],
    point: ['移动选区中心'],
    brush: ['移动涂选范围'],
  };

  function placeHandles(item) {
    for (const handle of $('targetHandles').children) {
      const [x, y] = item.points[Number(handle.dataset.point)];
      handle.style.left = 'clamp(4px,' + x * 100 + '%,calc(100% - 4px))';
      handle.style.top = 'clamp(4px,' + y * 100 + '%,calc(100% - 4px))';
    }
  }

  function refreshSelection(item) {
    const marker = $('markers').children[selected];
    if (marker) placeMarker(marker, item);
    placeHandles(item);
    placeNotePanel();
    redrawSoon();
  }

  function moveHandle(item, original, index, dx, dy) {
    if (item.tool === 'brush') {
      const xs = original.map(point => point[0]);
      const ys = original.map(point => point[1]);
      const x = clamp(dx, -Math.min(...xs), 1 - Math.max(...xs));
      const y = clamp(dy, -Math.min(...ys), 1 - Math.max(...ys));
      return original.map(([u, v]) => [clamp(u + x, 0, 1), clamp(v + y, 0, 1)]);
    }
    const at = [clamp(original[index][0] + dx, 0, 1), clamp(original[index][1] + dy, 0, 1)];
    const other = original[1 - index];
    if (item.tool === 'rectangle') {
      for (const [axis, pixels] of [photo.width, photo.height].entries()) {
        const step = 1 / pixels;
        at[axis] = original[index][axis] < other[axis]
          ? Math.min(at[axis], Math.max(0, other[axis] - step))
          : Math.max(at[axis], Math.min(1, other[axis] + step));
      }
    }
    if (item.tool === 'arrow' && Math.hypot((at[0] - other[0]) * photo.width, (at[1] - other[1]) * photo.height) < 2) return item.points;
    return original.map((point, i) => i === index ? at : point);
  }

  function finishHandle(cancel = false) {
    if (!adjustment) return;
    const { item, points, snapshot } = adjustment;
    adjustment = undefined;
    if (cancel) item.points = points;
    else if (item.points.some(([x, y], i) => x !== points[i][0] || y !== points[i][1])) remember(snapshot);
    refreshSelection(item);
    controls();
  }

  function paintHandles(item) {
    const handles = $('targetHandles');
    handles.replaceChildren();
    if (!item || wholeImage(item)) return;
    handleNames[item.tool].forEach((name, index) => {
      const handle = document.createElement('button');
      handle.type = 'button';
      handle.className = 'handle';
      handle.dataset.point = index;
      handle.setAttribute('aria-label', name);
      handle.title = name;
      handle.onpointerdown = event => {
        if (busy || event.button !== 0 || touchTransform || adjustment) return;
        event.preventDefault();
        handle.setPointerCapture(event.pointerId);
        adjustment = { id: event.pointerId, x: event.clientX, y: event.clientY, item, points: item.points, snapshot: structuredClone(annotations) };
        controls();
      };
      handle.onpointermove = event => {
        if (adjustment?.id !== event.pointerId) return;
        const box = canvas.getBoundingClientRect();
        const { x, y, points } = adjustment;
        item.points = moveHandle(item, points, index, (event.clientX - x) / box.width, (event.clientY - y) / box.height);
        refreshSelection(item);
      };
      handle.onpointerup = event => {
        if (adjustment?.id !== event.pointerId) return;
        handle.onpointermove(event);
        finishHandle();
      };
      handle.onlostpointercapture = event => {
        if (adjustment?.id === event.pointerId) finishHandle(true);
      };
      handle.onkeydown = event => {
        const delta = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
        if (!delta || busy || adjustment || touchTransform) return;
        event.preventDefault();
        const step = event.shiftKey ? 10 : 1;
        const next = moveHandle(item, item.points, index, delta[0] * step / photo.width, delta[1] * step / photo.height);
        if (next.some(([x, y], i) => x !== item.points[i][0] || y !== item.points[i][1])) {
          remember();
          item.points = next;
          refreshSelection(item);
        }
      };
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
    if (!docking) return;
    const visible = window.visualViewport;
    const top = visible?.offsetTop ?? 0;
    const bottom = top + (visible?.height ?? innerHeight);
    const box = $('sheet').getBoundingClientRect();
    const edge = viewport.getBoundingClientRect();
    const [[, y], end] = item.points;
    const focus = item.tool === 'arrow' ? end[1] : item.tool === 'rectangle' ? (y + end[1]) / 2 : y;
    const target = box.top + focus * box.height;
    const height = panel.offsetHeight;
    const aboveTarget = target > bottom - height - 34 && target > top + height + 22;
    panel.style.setProperty('--keyboard-inset', Math.max(0, innerHeight - bottom) + 'px');
    panel.style.setProperty('--dock-top', Math.max(top + 8, Math.min(edge.top + 8, target - height - 16)) + 'px');
    panel.toggleAttribute('data-top', aboveTarget);
  }
  viewport.addEventListener('scroll', placeNotePanel);
  window.addEventListener('resize', placeNotePanel);
  new ResizeObserver(placeNotePanel).observe($('notePanel'));
  window.visualViewport?.addEventListener('resize', placeNotePanel);
  window.visualViewport?.addEventListener('scroll', placeNotePanel);

  function noteDescription(item) {
    return item.text.trim() || ($('taskText').value.trim() ? '使用共用要求' : '填写修改说明');
  }

  function renderNotes() {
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
      button.onclick = () => openNote(index, true);
      entry.append(button);
      notes.append(entry);
    });
    const item = annotations[selected];
    $('noteCount').value = !annotations.length || annotations.some(wholeImage) ? '整图' : String(annotations.length) + ' 处';
    $('noNotes').hidden = Boolean(annotations.length);
    notes.hidden = Boolean(item && annotations.length === 1);
    $('sharedSummary').hidden = !item || !$('taskText').value.trim();
    $('sharedSummary').textContent = '共用要求 · ' + $('taskText').value.trim();
    $('taskPanel').hidden = Boolean(item);
    $('taskLabel').textContent = annotations.length ? '共用要求（选填）' : '整图要求';
    $('taskText').placeholder = annotations.length ? '例如，保持原来的颜色和材质' : '例如，换成白底，保留自然阴影';
    $('notePanel').hidden = !item;
    $('reverse').hidden = item?.tool !== 'arrow';
    if (item) {
      $('noteLabel').textContent = wholeImage(item) ? '整图修改说明' : '区域 ' + (selected + 1) + ' 的修改说明';
      $('noteText').value = item.text;
    }
    paintHandles(item);
    syncSize();
    placeNotePanel();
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
      const tool = { point: 'arrow', arrow: 'arrow', brush: 'brush' }[item.tool];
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
    if (item && focus) $('noteText').focus({ preventScroll: true });
  }

  $('noteText').oninput = () => {
    if (selected === null) return;
    if (!noteEditing) {
      remember();
      noteEditing = true;
    }
    const item = annotations[selected];
    item.text = $('noteText').value;
    draftId = undefined;
    const button = $('notes').children[selected].firstElementChild;
    button.lastElementChild.textContent = button.title = noteDescription(item);
    controls();
  };
  $('noteText').onblur = () => { noteEditing = false; };
  $('taskText').oninput = () => {
    draftId = undefined;
    annotations.forEach((item, index) => {
      const button = $('notes').children[index].firstElementChild;
      button.lastElementChild.textContent = button.title = noteDescription(item);
    });
    controls();
  };
  $('sharedSummary').onclick = () => { openNote(null); $('taskText').focus(); };
  $('doneNote').onclick = () => { openNote(null); viewport.focus({ preventScroll: true }); };
  $('removeNote').onclick = () => {
    remember();
    annotations.splice(selected, 1);
    $('doneNote').click();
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
    viewport.toggleAttribute('data-panning', true);
  }, true);
  viewport.addEventListener('pointermove', event => {
    if (pan?.id === event.pointerId) viewport.scrollTo(pan.x - event.clientX, pan.y - event.clientY);
  });
  viewport.addEventListener('lostpointercapture', event => {
    if (pan?.id === event.pointerId) {
      pan = undefined;
      viewport.removeAttribute('data-panning');
    }
  });

  canvas.addEventListener('pointerdown', event => {
    if (busy || gesture || adjustment || touchTransform || event.button !== 0 || drawingTool === 'pan') return;
    if (annotations.length >= maxNotes) return notice('每单最多 8 处批注。', true);
    viewport.focus({ preventScroll: true });
    selected = null;
    renderNotes();
    canvas.setPointerCapture(event.pointerId);
    const at = imagePoint(event);
    const diameter = Math.min(1, Number($('size').value) / $('sheet').clientWidth);
    gesture = {
      id: event.pointerId, tool: drawingTool, diameter,
      points: drawingTool === 'brush' ? [at] : [at, at],
    };
    redrawSoon();
    controls();
  });

  function moveGesture(event) {
    if (gesture?.id !== event.pointerId) return;
    const end = imagePoint(event);
    if (gesture.tool !== 'brush') gesture.points[1] = end;
    else if (gesture.points.length < 1500) gesture.points.push(end);
    else gesture.points[1499] = end;
    redrawSoon();
  }
  canvas.addEventListener('pointermove', moveGesture);
  canvas.addEventListener('pointerup', event => {
    if (gesture?.id !== event.pointerId) return;
    moveGesture(event);
    const { tool, points, diameter } = gesture;
    gesture = undefined;
    const [first, end] = points;
    const box = canvas.getBoundingClientRect();
    const dx = end ? Math.abs(end[0] - first[0]) * box.width : 0;
    const dy = end ? Math.abs(end[1] - first[1]) * box.height : 0;
    const focus = event.pointerType !== 'touch';
    if (tool === 'arrow' && Math.hypot(dx, dy) < 5) addNote({ tool: 'point', points: [end], diameter }, focus);
    else if (tool !== 'rectangle' || (dx >= 2 && dy >= 2)) addNote({ tool, points, diameter }, focus);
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
    if (view === 'editor' && selected !== null && event.key === 'Escape' && !event.isComposing &&
      !document.querySelector('dialog[open]') && !moreMenu.matches(':popover-open')) {
      event.preventDefault();
      $('doneNote').click();
      return;
    }
    if (!(event.ctrlKey || event.metaKey) || event.target.closest?.('textarea,input,dialog')) return;
    const key = event.key.toLowerCase();
    if (view !== 'editor' || !['z', 'y'].includes(key)) return;
    event.preventDefault();
    if (key === 'y' || event.shiftKey) $('redo').click();
    else $('undo').click();
  });
  $('noteText').addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
      event.preventDefault();
      $('doneNote').click();
    }
  });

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
      if (connected && view === 'empty' && !busy) void showRecord(hostId);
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

  async function preview(id, asset) {
    const response = await callTool('get_product_image_edit_asset', { id, asset, mode: 'preview' });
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

  async function exportMask() {
    const mask = document.createElement('canvas');
    mask.width = photo.width;
    mask.height = photo.height;
    const target = mask.getContext('2d');
    target.strokeStyle = target.fillStyle = '#fff';
    annotations.forEach(item => drawRegion(target, item));
    const blob = await new Promise(resolve => mask.toBlob(resolve, 'image/png'));
    if (!blob || blob.size > maxBytes) throw new Error('选区保存失败，请减少选区复杂度再试。');
    return encoded(await readImage(blob));
  }

  async function sendDraft() {
    if (!connected || $('primary').disabled) return;
    const instruction = $('taskText').value.trim();
    if (!instruction) {
      if (!annotations.length) return $('taskText').focus();
      const missing = annotations.findIndex(item => !item.text.trim());
      if (missing !== -1) return openNote(missing, true);
    }
    const items = annotations.length ? annotations : [{ tool: 'rectangle', points: [[0, 0], [1, 1]], text: '' }];
    const whole = items.length === 1 && wholeImage(items[0]);
    busy = true;
    controls();
    notice('正在保存标注单…');
    try {
      draftId ??= randomId();
      const id = draftId;
      const args = { id, name: photo.name, annotations: JSON.stringify(items), instruction };
      if (!whole) args.mask = await exportMask();
      if (photo.forceNew) args.forceNew = true;
      if (photo.from) args.from = photo.from;
      else args.source = encoded(photo.url);
      if (reference?.from) args.referenceFrom = reference.from;
      else if (reference) { args.reference = encoded(reference.url); args.referenceName = reference.name; }
      const saved = (await callTool('prepare_product_image_edit', args, 45_000)).structuredContent;
      if (saved?.reused && saved.status === 'complete') {
        displayRecord(saved, { source: photo.url, reference: reference?.url });
        notice('已找回同样要求的终稿。');
        return;
      }
      if (saved?.id !== id) throw new Error('Codex 未确认保存标注单。');
      displayRecord({
        id, name: photo.name, width: photo.width, height: photo.height, annotations: structuredClone(items), instruction,
        referenceName: reference?.name, status: saved.status, createdAt: Date.now(),
      }, { source: photo.url, reference: reference?.url });
      if (saved.status === 'prepared') await transmit();
      else await refreshRecord();
    } catch (error) {
      notice(error.message, true);
    } finally {
      busy = false;
      controls();
      if (view === 'run') { renderRecord(); schedulePoll(); }
    }
  }

  async function transmit() {
    if (transmitting || view !== 'run') return;
    const id = record.id;
    transmitting = true;
    renderRecord();
    notice('正在发送到当前对话…');
    try {
      // Recheck before a manual retry in case delivery succeeded after timeout.
      if (reopenedRun || !busy) {
        const latest = await getJob(id);
        if (record?.id !== id || view !== 'run') return;
        if (!latest?.id) throw new Error('暂时无法核对这单的状态。');
        record = latest;
        if (!reopenedRun && latest.status !== 'prepared') {
          notice('这单已有处理记录，无需重发。');
          return;
        }
        if (['complete', 'failed'].includes(latest.status)) {
          notice();
          return;
        }
      }
      const current = record;
      const text = [
        '请用 $product-image-annotation:product-image-workbench 执行商品图修改。标注单 ' + id + '。',
        '调用 read_product_image_edit 读取本单要求和裁片。已有终稿就直接展示，否则用当前对话的内置 ImageGen 生成一张候选图。',
        '核对修改和保留项，调用 finish_product_image_edit，回写同一单并在当前聊天附上下载链接。',
        '确认无法完成时，调用 set_product_image_edit_status 标记 failed 并给出具体原因。',
        ...(current.instruction ? ['共用要求：' + current.instruction] : []),
        ...current.annotations.map(({ text }, i) => (i + 1) + '. ' + (text.trim() || '按共用要求修改')),
      ].join('\n');
      const response = await request('ui/message', {
        role: 'user', content: [{ type: 'text', text }],
        _meta: { 'openai/message': { target: 'active', send: true } },
      });
      if (response?.isError) throw new Error('Codex 尚未确认收到了这条消息。');
      if (record?.id !== id || view !== 'run') return;
      reopenedRun = false;
      if (record.status === 'prepared') record = { ...record, status: 'submitted' };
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
      if (record?.id === id && view === 'run') notice(error.message + ' 请先核对聊天，再决定是否重发。', true);
    } finally {
      transmitting = false;
      if (view === 'run') renderRecord();
      schedulePoll();
    }
  }

  function schedulePoll() {
    clearTimeout(pollTimer);
    if (view !== 'run' || ['failed', 'complete'].includes(record?.status) || document.hidden) return;
    pollTimer = setTimeout(refreshRecord, record?.status === 'prepared' ? 2500 : 1200);
  }

  function renderRecord() {
    const [label, details] = statuses[record.status] ?? statuses.submitted;
    const canResume = reopenedRun && ['submitted', 'processing'].includes(record.status);
    $('runStatus').textContent = canResume ? '本单尚未回图' : label;
    $('runStatus').dataset.state = record.status;
    $('runDetail').textContent = canResume ? '原图和批注已找回。如果原对话已停止运行，可继续这一单。'
      : record.status === 'failed' && record.reason ? record.reason : details;
    $('retrySend').hidden = record.status !== 'prepared' && !canResume;
    $('retrySend').disabled = transmitting || busy;
    $('retrySend').textContent = canResume ? '继续这单' : '重新发送';
    $('retrySend').classList.toggle('primary', canResume);
    $('compare').hidden = record.status !== 'complete';
    $('editResult').hidden = record.status !== 'complete';
    $('refreshRun').hidden = record.status === 'complete';
    $('runRef').hidden = !recordImages.reference;
    if (recordImages.reference) $('runRefImage').src = recordImages.reference;
    else $('runRefImage').removeAttribute('src');
    controls();
    if (record.status === 'complete' && !recordImages.result) void updateResultPreview(record.id);
  }

  async function updateResultPreview(id) {
    if (recordImages.loading) return;
    const images = recordImages;
    images.loading = true;
    try {
      const image = await preview(id, 'result');
      if (recordImages !== images || view !== 'run') return;
      images.result = image;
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

  function showAsset(asset) {
    const split = asset === 'comparison';
    const display = split ? 'result' : asset;
    if (!recordImages[display] || (split && !recordImages.source)) return;
    $('runPhoto').src = recordImages[display];
    $('runPhoto').alt = display === 'result' ? '本单修改终稿' : '本单原图';
    $('comparison').hidden = !split;
    if (split) $('comparisonOriginal').src = recordImages.source;
    else $('comparisonOriginal').removeAttribute('src');
    $('showOriginal').setAttribute('aria-pressed', String(asset === 'source'));
    $('showComparison').setAttribute('aria-pressed', String(split));
    $('showResult').setAttribute('aria-pressed', String(asset === 'result'));
    controls();
  }

  function sizeResult() {
    if (view !== 'run' || !record) return;
    const box = $('runImage');
    const scale = Math.min(box.clientWidth / record.width, box.clientHeight / record.height);
    $('runSheet').style.width = record.width * scale + 'px';
    $('runSheet').style.height = record.height * scale + 'px';
  }

  function updateDivider() {
    const slider = $('compareSlider');
    $('comparison').style.setProperty('--split', slider.value + '%');
    slider.setAttribute('aria-valuetext', '左侧原图 ' + slider.value + '%');
  }
  $('showOriginal').onclick = () => showAsset('source');
  $('showComparison').onclick = () => showAsset('comparison');
  $('showResult').onclick = () => showAsset('result');
  $('compareSlider').oninput = updateDivider;
  new ResizeObserver(sizeResult).observe($('runImage'));

  function displayRecord(next, images, reopened = false) {
    ++change;
    record = next;
    recordImages = images;
    reopenedRun = reopened;
    $('runId').textContent = next.id;
    $('runInstruction').hidden = !next.instruction;
    $('runInstruction').textContent = (next.annotations.some(wholeImage) ? '整图要求：' : '共用要求：') + (next.instruction || '');
    $('runNotes').hidden = !next.annotations.some(item => item.text.trim());
    $('runNotes').replaceChildren(...next.annotations.map(({ text }) => {
      const item = document.createElement('li');
      item.textContent = text.trim() || '按共用要求修改';
      return item;
    }));
    show('run');
    $('compareSlider').value = 50;
    updateDivider();
    sizeResult();
    showAsset(images.result ? 'result' : 'source');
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
      const [source, result, extra] = await Promise.all([
        preview(id, 'source'),
        job.status === 'complete' ? preview(id, 'result') : undefined,
        job.referenceName ? preview(id, 'reference') : undefined,
      ]);
      if (generation !== change) return;
      displayRecord(job, { source, result, reference: extra }, true);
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
      if (latest.status === 'prepared' && record.status === 'submitted') return;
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
    if (record?.id !== current.id || view !== 'run') return;
    editPhoto({
      url, width: current.width, height: current.height, name: current.name, from: { id: current.id, asset },
      forceNew: !useResult && current.status === 'complete',
    }, useResult ? [] : current.annotations, current.referenceName && {
      url: recordImages.reference, name: current.referenceName, from: current.id,
    }, useResult ? '' : current.instruction);
    if (!useResult) notice('已恢复这单的原图和批注。');
  }
  $('editAgain').onclick = () => keepEditing(false);
  $('editResult').onclick = () => keepEditing(true);

  async function download() {
    if (!canDownload || !record.downloadInPanel) {
      return notice('可从当前 Codex 回复中的下载链接保存全尺寸 PNG。');
    }
    $('primary').disabled = true;
    try {
      const reply = await callTool('get_product_image_edit_asset', { id: record.id, asset: 'result', mode: 'download' }, 45_000);
      const result = await request('ui/download-file', { contents: reply.content }, 120_000);
      notice(result?.isError ? '下载未确认，可重试或使用 Codex 回复里的链接。' : '已请求保存终稿。');
    } catch (error) {
      notice(error.message, true);
    } finally {
      controls();
    }
  }
  $('primary').onclick = () => view === 'run' ? download() : sendDraft();

  $('historyButton').onclick = async () => {
    const dialog = $('history');
    $('historyList').textContent = '正在读取…';
    $('historyMessage').textContent = '';
    dialog.showModal();
    try {
      const { jobs } = await getJob();
      $('historyList').replaceChildren();
      if (!jobs.length) {
        $('historyList').textContent = '可用聊天中的标注单编号找回。';
        return;
      }
      for (const job of jobs) {
        const button = document.createElement('button');
        const label = document.createElement('span');
        const status = document.createElement('span');
        button.type = 'button';
        label.textContent = job.name;
        const summary = document.createElement('small');
        summary.textContent = new Date(job.createdAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' · ' +
          (job.annotations.find(item => item.text.trim())?.text || job.instruction || '');
        label.append(summary);
        status.textContent = (statuses[job.status] ?? statuses.submitted)[0];
        status.className = 'small';
        button.append(label, status);
        button.onclick = async () => {
          dialog.close();
          if (await allowReplace()) void showRecord(job.id);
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
    if (await allowReplace()) void showRecord(id);
  };

  async function connect() {
    try {
      const host = await request('ui/initialize', {
        protocolVersion: '2026-01-26',
        appInfo: { name: 'product-image-annotation', version: '0.4.5' },
        appCapabilities: {},
      });
      window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} }, '*');
      setTheme(host?.hostContext?.theme);
      connected = true;
      canDownload = Boolean(host?.hostCapabilities?.downloadFile);
      controls();
      if (view !== 'empty' || change) return;
      if (hostId) await showRecord(hostId);
      else {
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
