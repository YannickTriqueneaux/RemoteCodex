import {openViewer} from './viewer.mjs';

const imagePath = /\.(?:png|jpe?g|webp|gif)(?:$|[?#])/i;
const videoPath = /\.(?:mp4|m4v|webm)(?:$|[?#])/i;

function locate(source, context, kind) {
  if (!source || !context?.id) return null;
  if (/^data:image\/(?:png|jpeg|webp|gif);base64,[a-z0-9+/]+=*$/i.test(source)) {
    return {url: source, kind: 'image'};
  }
  if (/^https?:\/\//i.test(source)) {
    let url;
    try { url = new URL(source); } catch { return null; }
    if (url.username || url.password) return null;
    const watch = url.pathname.match(/^\/watch\/([a-f0-9]{64})$/);
    if ([location.hostname, context.lan].includes(url.hostname) && url.port === '8765' &&
        (watch || /^\/(?:videos\/[a-f0-9]{64}\.mp4|Tower2-magic-circle\.mp4)$/.test(url.pathname))) {
      const path = watch ? '/videos/' + watch[1] + '.mp4' : url.pathname;
      return {url: '/codex-remote/api/video?path=' + encodeURIComponent(path), kind: 'video'};
    }
    if (url.protocol !== 'https:') return null;
    const type = kind || (imagePath.test(url.pathname) ? 'image' : videoPath.test(url.pathname) ? 'video' : null);
    return type ? {url: url.href, kind: type} : null;
  }
  let path = source.replace(/^sandbox:/, '');
  try { if (!path.startsWith('file:')) path = decodeURIComponent(path); } catch {}
  if (/^[a-z][a-z0-9+.-]*:/i.test(path) && !/^(?:[a-z]:[\\/]|file:)/i.test(path)) return null;
  const type = kind || (imagePath.test(path) ? 'image' : videoPath.test(path) ? 'video' : null);
  if (!type) return null;
  return {url: '/codex-remote/api/media?' + new URLSearchParams({id: context.id, path}), kind: type};
}

export function mediaElement(source, label, context, kind) {
  const media = locate(source, context, kind);
  if (!media) return null;
  if (media.kind === 'audio') {
    const player = document.createElement('audio');
    player.className = 'conversation-audio';
    player.controls = true;
    player.preload = 'metadata';
    player.src = media.url;
    player.setAttribute('aria-label', label || 'Vocal');
    player.addEventListener('loadedmetadata', () => context.onLayout?.(), {once: true});
    return player;
  }
  if (media.kind === 'file') {
    const link = document.createElement('a');
    link.href = media.url;
    link.textContent = label;
    link.className = 'media-file';
    link.download = label;
    return link;
  }
  const isVideo = media.kind === 'video';
  const name = label || (isVideo ? 'Vidéo' : 'Image');
  const thumbnail = document.createElement('button');
  thumbnail.className = 'media-thumbnail';
  thumbnail.type = 'button';
  thumbnail.setAttribute('aria-label', 'Ouvrir ' + name);
  thumbnail.onclick = () => openViewer(media, name);
  const element = document.createElement(isVideo ? 'video' : 'img');
  element.className = 'conversation-media';
  element.src = media.url;
  element.setAttribute('aria-hidden', 'true');
  element.draggable = false;
  thumbnail.append(element);
  if (isVideo) {
    element.muted = true;
    element.playsInline = true;
    element.preload = 'metadata';
    const play = document.createElement('span');
    play.className = 'media-play';
    play.setAttribute('aria-hidden', 'true');
    play.textContent = '▶';
    thumbnail.append(play);
    element.addEventListener('loadedmetadata', () => {
      if (Number.isFinite(element.duration) && element.duration > 0) {
        element.currentTime = Math.min(.25, element.duration / 2);
      }
    }, {once: true});
  } else {
    element.alt = '';
    element.loading = 'lazy';
    element.decoding = 'async';
    element.referrerPolicy = 'no-referrer';
  }
  element.addEventListener('load', () => context.onLayout?.(), {once: true});
  element.addEventListener('loadedmetadata', () => context.onLayout?.(), {once: true});
  element.addEventListener('error', () => {
    if (!thumbnail.isConnected) return;
    const labelNode = document.createElement('span');
    labelNode.className = 'media-unavailable';
    labelNode.textContent = name + ' indisponible';
    thumbnail.replaceWith(labelNode);
  }, {once: true});
  return thumbnail;
}
