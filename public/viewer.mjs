const maxZoom = 6;
const screenHeights = ['720', '1080', '1440'];
const screenHeightKey = 'codex-screen-height';

function nextEvent(target, name, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const listeners = new AbortController();
    const finish = (callback, result) => {
      listeners.abort();
      signal.removeEventListener('abort', cancelled);
      callback(result);
    };
    const cancelled = () => finish(reject, signal.reason);
    target.addEventListener(name, () => finish(resolve), {signal: listeners.signal});
    target.addEventListener('error', () => finish(reject, new Error('Flux vidéo illisible.')), {signal: listeners.signal});
    signal.addEventListener('abort', cancelled, {once: true});
  });
}

async function playScreenVideo(video, url, mime, signal) {
  const source = new MediaSource();
  const objectUrl = URL.createObjectURL(source);
  const stream = new AbortController();
  const abort = () => stream.abort();
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, {once: true});
  const warmup = setTimeout(abort, 12_000);
  video.addEventListener('error', abort, {once: true, signal: stream.signal});
  video.addEventListener('loadeddata', () => {
    clearTimeout(warmup);
    void video.play().catch(() => {});
  }, {once: true, signal: stream.signal});
  try {
    const opened = nextEvent(source, 'sourceopen', stream.signal);
    video.src = objectUrl;
    await opened;
    const buffer = source.addSourceBuffer(mime);
    const response = await fetch(url, {signal: stream.signal});
    if (!response.ok || !response.body) throw new Error('Flux H.264 indisponible.');
    const reader = response.body.getReader();
    while (true) {
      const {value, done} = await reader.read();
      if (done) throw new Error('Le flux H.264 a pris fin.');
      buffer.appendBuffer(value);
      await nextEvent(buffer, 'updateend', stream.signal);
      if (!buffer.buffered.length) continue;
      const end = buffer.buffered.end(buffer.buffered.length - 1);
      if (end - video.currentTime > 4) video.currentTime = end - 1;
      if (video.currentTime - buffer.buffered.start(0) > 10) {
        buffer.remove(0, video.currentTime - 8);
        await nextEvent(buffer, 'updateend', stream.signal);
      }
    }
  } finally {
    clearTimeout(warmup);
    abort();
    signal.removeEventListener('abort', abort);
    if (video.src === objectUrl) {
      video.removeAttribute('src');
      video.load();
    }
    URL.revokeObjectURL(objectUrl);
  }
}

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}

function button(text, label) {
  const control = node('button', 'viewer-button', text);
  control.type = 'button';
  control.setAttribute('aria-label', label);
  return control;
}

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

export function openViewer(media, label) {
  const isVideo = media.kind === 'video';
  const live = media.kind === 'screen';
  const name = label || (isVideo ? 'Vidéo' : 'Image');
  const dialog = node('dialog', 'media-viewer');
  dialog.setAttribute('aria-label', name);
  const header = node('header', 'viewer-bar');
  const close = button('×', 'Fermer la visionneuse');
  header.append(node('span', 'viewer-title', name), close);
  let quality;
  if (live) {
    quality = node('select', 'viewer-source viewer-quality');
    quality.setAttribute('aria-label', 'Résolution du direct');
    quality.append(...screenHeights.map(height => new Option(height + 'p', height)));
    quality.value = '1440';
    try {
      const saved = localStorage.getItem(screenHeightKey);
      if (screenHeights.includes(saved)) quality.value = saved;
    } catch { }
    header.insertBefore(quality, close);
  }

  const stage = node('div', 'viewer-stage');
  const still = node(isVideo ? 'video' : 'img', 'viewer-content');
  const liveVideo = live ? node('video', 'viewer-content') : null;
  let content = still;
  content.draggable = false;
  content.referrerPolicy = 'no-referrer';
  if (isVideo) {
    content.playsInline = true;
    content.preload = 'metadata';
  } else content.alt = name;
  const status = node('p', 'viewer-status', live ? 'Connexion à l’écran du PC…' : 'Chargement…');
  status.setAttribute('role', 'status');
  stage.append(content, status);
  if (liveVideo) {
    liveVideo.playsInline = true;
    liveVideo.muted = true;
    stage.insertBefore(liveVideo, status);
    liveVideo.addEventListener('loadeddata', () => { if (content === liveVideo) fit(); });
  }

  const controls = node('div', 'viewer-controls');
  const zoomOut = button('−', 'Réduire');
  const reset = button('100 %', 'Réinitialiser le zoom');
  const zoomIn = button('+', 'Agrandir');
  controls.append(zoomOut, reset, zoomIn);
  const footer = node('footer', 'viewer-bar viewer-footer');
  if (isVideo) footer.append(videoControls(content));
  let source;
  let refresh;
  let remote;
  if (live) {
    const sources = node('div', 'viewer-sources');
    source = node('select', 'viewer-source');
    source.setAttribute('aria-label', 'Source du direct');
    source.append(new Option('Bureau principal', ''));
    refresh = button('↻', 'Actualiser les fenêtres');
    sources.append(source, refresh);
    footer.append(sources);
  }
  footer.append(controls);
  dialog.append(header, stage, footer);

  let scale = 1;
  let x = 0;
  let y = 0;
  let width = 0;
  let height = 0;
  const pointers = new Map();

  function paint() {
    const maxX = Math.max(0, (width * scale - stage.clientWidth) / 2);
    const maxY = Math.max(0, (height * scale - stage.clientHeight) / 2);
    if (remote?.position) {
      x = (.5 - remote.position.x) * width * scale;
      y = (.5 - remote.position.y) * height * scale;
    }
    x = clamp(x, -maxX, maxX);
    y = clamp(y, -maxY, maxY);
    content.style.transform = 'translate(' + x + 'px, ' + y + 'px) scale(' + scale + ')';
    stage.classList.toggle('zoomed', scale > 1);
    reset.textContent = Math.round(scale * 100) + ' %';
    zoomOut.disabled = !width || scale === 1;
    zoomIn.disabled = !width || scale === maxZoom;
    reset.disabled = !width || scale === 1;
    remote?.paintPointer(width * scale, height * scale, x, y);
  }

  function fit() {
    const video = isVideo || content === liveVideo;
    const naturalWidth = video ? content.videoWidth : content.naturalWidth;
    const naturalHeight = video ? content.videoHeight : content.naturalHeight;
    if (!naturalWidth || !naturalHeight || !stage.clientWidth || !stage.clientHeight) return;
    const ratio = Math.min(stage.clientWidth / naturalWidth, stage.clientHeight / naturalHeight);
    width = naturalWidth * ratio;
    height = naturalHeight * ratio;
    content.style.width = width + 'px';
    content.style.height = height + 'px';
    content.classList.add('ready');
    status.hidden = true;
    paint();
    remote?.sync();
  }

  function zoom(next, oldPoint = {x: 0, y: 0}, newPoint = oldPoint) {
    if (!width) return;
    next = clamp(next, 1, maxZoom);
    const factor = next / scale;
    x = newPoint.x - (oldPoint.x - x) * factor;
    y = newPoint.y - (oldPoint.y - y) * factor;
    scale = next;
    paint();
  }

  function fromCenter(event) {
    const rect = stage.getBoundingClientRect();
    return {x: event.clientX - rect.left - rect.width / 2, y: event.clientY - rect.top - rect.height / 2};
  }

  function gesture() {
    const [a, b] = pointers.values();
    if (!b) return {...a, distance: 0};
    return {x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, distance: Math.hypot(a.x - b.x, a.y - b.y)};
  }

  stage.addEventListener('pointerdown', event => {
    if (remote?.enabled || event.button !== 0 || pointers.size === 2) return;
    pointers.set(event.pointerId, fromCenter(event));
    stage.setPointerCapture(event.pointerId);
  });
  stage.addEventListener('pointermove', event => {
    if (remote?.enabled || !pointers.has(event.pointerId)) return;
    const before = gesture();
    pointers.set(event.pointerId, fromCenter(event));
    const after = gesture();
    zoom(before.distance > 2 ? scale * after.distance / before.distance : scale, before, after);
  });
  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    stage.addEventListener(event, pointer => pointers.delete(pointer.pointerId));
  }
  stage.addEventListener('dblclick', event => {
    if (!remote?.enabled) zoom(scale > 1 ? 1 : 2, fromCenter(event));
  });
  stage.addEventListener('wheel', event => {
    event.preventDefault();
    zoom(scale * Math.exp(-event.deltaY * .003), fromCenter(event));
  }, {passive: false});
  zoomOut.onclick = () => zoom(scale / 1.5);
  zoomIn.onclick = () => zoom(scale * 1.5);
  reset.onclick = () => zoom(1);
  close.onclick = () => dialog.close();
  content.addEventListener(isVideo ? 'loadedmetadata' : 'load', () => {
    if (live && content !== still) return;
    if (!live || !content.classList.contains('ready')) fit();
  }, {once: !live});
  content.addEventListener('error', () => {
    if (live && (content !== still || remote?.paused)) return;
    content.classList.remove('ready');
    remote?.sync();
    status.hidden = false;
    status.textContent = live
      ? source.value ? 'Fenêtre indisponible' : 'Écran du PC indisponible'
      : isVideo ? 'Vidéo indisponible' : 'Image indisponible';
  }, {once: !live});
  const observer = new ResizeObserver(fit);
  const lifecycle = new AbortController();
  let videoRequest;
  let startLive;
  const streamUrl = codec => {
    const params = new URLSearchParams({height: quality.value});
    if (source.value) params.set('window', source.value);
    if (remote?.viewer) params.set('viewer', remote.viewer);
    if (codec) params.set('codec', codec);
    return media.url + '?' + params;
  };
  if (live) {
    remote = desktopControls(stage, footer, source, () => content, paint, factor => zoom(scale * factor), () => playSource(false), message => {
      still.removeAttribute('src');
      still.classList.remove('ready');
      status.textContent = message;
      status.hidden = false;
    }, lifecycle.signal);
    function playSource(resetZoom = true) {
      remote.startStream();
      videoRequest?.abort();
      still.removeAttribute('src');
      still.classList.remove('ready');
      liveVideo.classList.remove('ready');
      if (resetZoom) {
        scale = 1;
        x = y = width = height = 0;
        paint();
      }
      status.hidden = false;
      status.textContent = source.value ? 'Connexion à la fenêtre…' : 'Connexion à l’écran du PC…';
      remote.sync();
      const useJpeg = () => {
        liveVideo.classList.remove('ready');
        status.hidden = false;
        content = still;
        still.src = streamUrl();
      };
      const mime = 'video/mp4; codecs="avc1.42C0' + (quality.value === '1440' ? '32' : '28') + '"';
      if (remote.enabled || !window.MediaSource?.isTypeSupported(mime)) return useJpeg();
      content = liveVideo;
      const request = (videoRequest = new AbortController());
      void playScreenVideo(liveVideo, streamUrl('h264'), mime, request.signal).catch(() => {
        if (!request.signal.aborted) useJpeg();
      });
    }

    async function loadWindows() {
      refresh.disabled = true;
      try {
        const response = await fetch('/codex-remote/api/screen/windows', {signal: lifecycle.signal});
        if (!response.ok) throw new Error('Liste des fenêtres indisponible.');
        const {windows} = await response.json();
        const selected = source.value;
        source.replaceChildren(new Option('Bureau principal', ''), ...windows.map(({id, title}) => new Option(title, id)));
        if (windows.some(({id}) => id === selected)) source.value = selected;
        else if (selected) playSource();
        refresh.setAttribute('aria-label', 'Actualiser les fenêtres');
      } catch {
        if (!lifecycle.signal.aborted) refresh.setAttribute('aria-label', 'Liste des fenêtres indisponible. Réessayer');
      } finally {
        refresh.disabled = false;
      }
    }

    source.onchange = () => {
      remote.disable();
      playSource();
    };
    startLive = playSource;
    quality.onchange = () => {
      try { localStorage.setItem(screenHeightKey, quality.value); } catch { }
      playSource(false);
    };
    refresh.onclick = loadWindows;
    void loadWindows();
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && dialog.open) dialog.close();
    }, {signal: lifecycle.signal});
  }
  dialog.addEventListener('close', () => {
    videoRequest?.abort();
    lifecycle.abort();
    observer.disconnect();
    if (isVideo) content.pause();
    content.removeAttribute('src');
    dialog.remove();
  }, {once: true});
  document.querySelector('#prompt')?.blur();
  document.querySelector('#app').append(dialog);
  dialog.showModal();
  observer.observe(stage);
  paint();
  if (live) startLive();
  else content.src = media.url;
}

function desktopControls(stage, footer, source, content, redraw, zoomBy, reconnect, pauseStream, signal) {
  const toggle = button('Contrôler', 'Contrôler le bureau principal');
  toggle.setAttribute('aria-pressed', 'false');
  const form = node('form', 'viewer-input');
  form.hidden = true;
  const text = node('input');
  text.type = 'text';
  text.maxLength = 1000;
  text.setAttribute('aria-label', 'Texte à taper sur le PC');
  text.placeholder = 'Texte à taper sur le PC…';
  const submit = node('button', 'viewer-button', 'Taper sur le PC');
  const backspace = button('Effacer', 'Effacer le caractère avant le curseur sur le PC');
  const enter = button('Enter', 'Appuyer sur Entrée sur le PC');
  const feedback = node('p', 'viewer-input-feedback');
  feedback.setAttribute('role', 'status');
  const cursor = node('span', 'viewer-pointer');
  cursor.hidden = true;
  cursor.setAttribute('aria-hidden', 'true');
  stage.append(cursor);
  form.append(text, submit, backspace, enter, feedback);
  footer.append(toggle, form);

  let control;
  let position;
  const touches = new Map();
  let dragged = false;
  let pinched = false;
  let pending = Promise.resolve();
  let queuedMove;
  let moveTimer;
  let moving = false;
  let clicks = 0;
  let typing = false;
  let queuedKeys = 0;
  let pollTimer;
  let connected = false;
  let paused = false;
  let streamDeadline = 0;
  let streamVersion = 0;
  const lockedMessage = 'Bureau Windows verrouillé ou indisponible. Déverrouille le PC pour reprendre le contrôle.';
  const interruptedMessage = 'Direct du PC interrompu. Reconnexion en cours…';
  const ready = () => Boolean(control && position && !paused && content().classList.contains('ready'));

  function sync() {
    toggle.disabled = Boolean(source.value);
    toggle.textContent = control ? 'Quitter le contrôle' : 'Contrôler';
    toggle.setAttribute('aria-label', control ? 'Quitter le contrôle du bureau' : 'Contrôler le bureau principal');
    toggle.setAttribute('aria-pressed', String(Boolean(control)));
    stage.classList.toggle('desktop-control', Boolean(control));
    form.hidden = !control;
    text.disabled = !ready();
    const hasText = text.value.length > 0;
    submit.hidden = !hasText;
    submit.disabled = !ready() || typing || !hasText;
    backspace.hidden = enter.hidden = hasText;
    backspace.disabled = enter.disabled = !ready() || typing || hasText || queuedKeys >= 8;
    if (!ready()) cursor.hidden = true;
  }

  function disable() {
    control?.abort();
    control = undefined;
    clearTimeout(pollTimer);
    resetPointer();
    cursor.hidden = true;
    feedback.textContent = '';
    sync();
  }

  function clearMove() {
    queuedMove = undefined;
    clearTimeout(moveTimer);
    moveTimer = undefined;
  }

  function resetPointer() {
    position = undefined;
    touches.clear();
    clearMove();
    streamVersion++;
  }

  function startStream() {
    resetPointer();
    connected = false;
    paused = false;
    streamDeadline = performance.now() + 12_000;
    feedback.textContent = '';
  }

  function pause(message) {
    paused = true;
    resetPointer();
    feedback.textContent = '';
    pauseStream(message);
    sync();
  }

  async function checkStream(session) {
    const version = streamVersion;
    const request = new AbortController();
    const abort = () => request.abort();
    session.signal.addEventListener('abort', abort, {once: true});
    const timeout = setTimeout(abort, 10_000);
    try {
      const params = new URLSearchParams({viewer: session.viewer});
      if (!position) params.set('pointer', '1');
        const response = await fetch('/codex-remote/api/screen/control?' + params, {signal: request.signal});
      if (!response.ok) throw new Error('Direct indisponible.');
      const {status, pointer} = await response.json();
      if (session !== control || version !== streamVersion) return;
      if (status === 'locked') pause(lockedMessage);
      else if (status === 'live') {
        connected = true;
        if (!position && pointer && !paused) {
          position = pointer;
          sync();
          redraw();
        }
      }
      else if (paused || connected || performance.now() >= streamDeadline) {
        if (status === 'available') reconnect();
        else pause(interruptedMessage);
      }
    } catch {
      if (session === control && version === streamVersion &&
          (connected || paused || performance.now() >= streamDeadline)) pause(interruptedMessage);
    } finally {
      clearTimeout(timeout);
      session.signal.removeEventListener('abort', abort);
      if (session === control) pollTimer = setTimeout(() => void checkStream(session), position || paused ? 2500 : 500);
    }
  }

  function send(command) {
    const session = control;
    const version = streamVersion;
    const next = pending.then(async () => {
      if (!ready() || control !== session || version !== streamVersion) return false;
      try {
        const response = await fetch('/codex-remote/api/screen/input', {
          method: 'POST', headers: {'Content-Type': 'application/json', 'X-Codex-Remote': '1'},
          body: JSON.stringify({viewer: session.viewer, ...command}), signal: session.signal
        });
        if (!response.ok) {
          if (response.status === 409 && control === session && version === streamVersion) {
            pause(interruptedMessage);
            return false;
          }
          const result = await response.json().catch(() => ({}));
          throw new Error(result.error || 'Commande du bureau indisponible.');
        }
        if (control === session && version === streamVersion) feedback.textContent = '';
        return true;
      } catch (error) {
        if (control === session && version === streamVersion) feedback.textContent = error.message;
        return false;
      }
    });
    pending = next;
    return next;
  }

  function paintPointer(width, height, x, y) {
    cursor.hidden = !ready();
    if (cursor.hidden) return;
    cursor.style.left = stage.clientWidth / 2 + x + (position.x - .5) * width + 'px';
    cursor.style.top = stage.clientHeight / 2 + y + (position.y - .5) * height + 'px';
  }

  function flushMove() {
    if (moving || moveTimer !== undefined || !queuedMove || !ready()) return;
    moveTimer = setTimeout(() => {
      const target = queuedMove;
      clearMove();
      if (!target || !ready()) return;
      moving = true;
      void send({action: 'move', ...target}).finally(() => { moving = false; flushMove(); });
    }, 35);
  }

  function updateGesture(event) {
    const previous = touches.get(event.pointerId);
    if (!previous || !ready()) return;
    const next = {x: event.clientX, y: event.clientY};
    if (pinched) {
      touches.set(event.pointerId, next);
      const other = [...touches.values()].find(point => point !== next);
      if (!other) return;
      const before = Math.hypot(previous.x - other.x, previous.y - other.y);
      const after = Math.hypot(next.x - other.x, next.y - other.y);
      if (before > 2 && after > 2) zoomBy(after / before);
      return;
    }
    const dx = next.x - previous.x;
    const dy = next.y - previous.y;
    if (!dragged && Math.hypot(dx, dy) <= 7) return;
    dragged = true;
    touches.set(event.pointerId, next);
    const bounds = content().getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    position = {x: clamp(position.x + dx / bounds.width, 0, 1), y: clamp(position.y + dy / bounds.height, 0, 1)};
    redraw();
    queuedMove = position;
    flushMove();
  }

  stage.addEventListener('pointerdown', event => {
    if (!ready() || event.button !== 0 || touches.size === 2) return;
    if (!touches.size) dragged = pinched = false;
    else pinched = true;
    touches.set(event.pointerId, {x: event.clientX, y: event.clientY});
    stage.setPointerCapture(event.pointerId);
  });
  stage.addEventListener('pointermove', updateGesture);
  stage.addEventListener('pointerup', event => {
    if (!touches.has(event.pointerId)) return;
    if (!pinched) updateGesture(event);
    touches.delete(event.pointerId);
    if (!ready() || dragged || pinched || clicks >= 3) return;
    clearMove();
    clicks++;
    void send({action: 'click', ...position}).finally(() => { clicks--; });
  });
  for (const event of ['pointercancel', 'lostpointercapture']) {
    stage.addEventListener(event, ({pointerId}) => touches.delete(pointerId));
  }

  text.oninput = sync;
  async function press(action) {
    queuedKeys++;
    sync();
    try { await send({action}); }
    finally { queuedKeys--; sync(); }
  }
  backspace.onclick = () => { if (!backspace.disabled) void press('backspace'); };
  enter.onclick = () => { if (!enter.disabled) void press('enter'); };
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const value = text.value;
    typing = true;
    sync();
    if (await send({action: 'text', text: value}) && text.value === value) text.value = '';
    typing = false;
    sync();
  };
  toggle.onclick = () => {
    if (control) disable();
    else {
      control = new AbortController();
      control.viewer = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
      sync();
    }
    reconnect();
    if (control) void checkStream(control);
  };
  signal.addEventListener('abort', disable, {once: true});
  return {get enabled() { return Boolean(control); }, get viewer() { return control?.viewer; }, get paused() { return paused; },
    get position() { return position; }, sync, disable, startStream, paintPointer};
}

function videoControls(video) {
  const controls = node('div', 'viewer-playback');
  const toggle = button('▶', 'Lire la vidéo');
  const sound = button('Son', 'Couper le son');
  const seek = node('input');
  seek.type = 'range';
  seek.min = '0';
  seek.max = '0';
  seek.step = '.1';
  seek.value = '0';
  seek.disabled = true;
  seek.setAttribute('aria-label', 'Position dans la vidéo');
  toggle.onclick = () => {
    if (video.paused) video.play().catch(() => {});
    else video.pause();
  };
  function playbackState() {
    toggle.textContent = video.paused ? '▶' : 'Ⅱ';
    toggle.setAttribute('aria-label', video.paused ? 'Lire la vidéo' : 'Mettre en pause');
  }
  for (const event of ['play', 'pause', 'ended']) video.addEventListener(event, playbackState);
  sound.onclick = () => { video.muted = !video.muted; };
  video.addEventListener('volumechange', () => {
    sound.textContent = video.muted ? 'Muet' : 'Son';
    sound.setAttribute('aria-label', video.muted ? 'Rétablir le son' : 'Couper le son');
  });
  video.addEventListener('durationchange', () => {
    seek.disabled = !Number.isFinite(video.duration) || video.duration <= 0;
    seek.max = seek.disabled ? '0' : String(video.duration);
  });
  video.addEventListener('timeupdate', () => { seek.value = String(video.currentTime); });
  seek.addEventListener('input', () => { video.currentTime = Number(seek.value); });
  controls.append(toggle, seek, sound);
  return controls;
}
