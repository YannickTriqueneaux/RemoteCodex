import {createHash, randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {mkdir, realpath, rename, rm, stat, writeFile} from 'node:fs/promises';
import {request} from 'node:http';
import {basename, extname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {pipeline} from 'node:stream/promises';

export const uploadLimit = 16 * 1024 * 1024;
const filePrefix = 'Pièce jointe sur le PC : ';
const fileTypes = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm',
  '.ogg': 'audio/ogg',
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/plain', '.csv': 'text/plain', '.json': 'text/plain'
};

const within = (root, path) => {
  const suffix = relative(root, path);
  return suffix && !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep);
};
const attachmentDir = (root, id) => join(root, createHash('sha256').update(id).digest('hex'));
const nativeImage = type => ['image/png', 'image/jpeg', 'image/webp'].includes(type);
export const textInput = text => ({type: 'text', text, text_elements: []});

function validSignature(type, data) {
  if (type === 'image/png') return data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
  if (type === 'image/jpeg') return data.subarray(0, 3).toString('hex') === 'ffd8ff';
  if (type === 'image/webp') return data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WEBP';
  if (type === 'image/gif') return /^GIF8[79]a$/.test(data.subarray(0, 6).toString());
  if (type === 'video/mp4') return data.subarray(4, 8).toString() === 'ftyp';
  if (type === 'video/webm') return data.subarray(0, 4).toString('hex') === '1a45dfa3';
  if (type === 'audio/ogg') return data.subarray(0, 4).toString() === 'OggS';
  if (type === 'application/pdf') return data.subarray(0, 5).toString() === '%PDF-';
  return !data.includes(0);
}

export async function makeInput(root, id, prompt, attachments, {nativeAudio = false} = {}) {
  const input = prompt ? [textInput(prompt)] : [];
  if (!attachments.length) return input;
  let total = 0;
  const files = attachments.map(file => {
    if (typeof file?.name !== 'string' || typeof file.data !== 'string') throw new Error('Pièce jointe invalide.');
    const name = basename(file.name.replaceAll('\\', '/')).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_');
    const extension = extname(name).toLowerCase();
    const type = fileTypes[extension];
    const stem = name.slice(0, -extension.length).slice(0, 100).replace(/[ .]+$/, '') || 'fichier';
    if (!type || !/^[A-Za-z0-9+/]+={0,2}$/.test(file.data) || file.data.length % 4 !== 0) {
      throw new Error('Format de pièce jointe non pris en charge.');
    }
    const data = Buffer.from(file.data, 'base64');
    total += data.length;
    if (total > uploadLimit) throw new Error('Les pièces jointes dépassent 16 Mo au total.');
    if (!data.length || !validSignature(type, data)) throw new Error('Le contenu de la pièce jointe ne correspond pas à son format.');
    return {name: stem + extension, data, type};
  });
  const directory = attachmentDir(root, id);
  await mkdir(directory, {recursive: true, mode: 0o700});
  for (const {name, data, type} of files) {
    const digest = createHash('sha256').update(data).digest('hex');
    const path = join(directory, digest + '-' + name);
    try { await stat(path); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const temporary = join(directory, randomUUID() + '.partial');
      try {
        await writeFile(temporary, data, {flag: 'wx', mode: 0o600});
        await rename(temporary, path);
      } finally { await rm(temporary, {force: true}); }
    }
    input.push(nativeImage(type) ? {type: 'localImage', path} : textInput(filePrefix + path));
    if (nativeAudio && type === 'audio/ogg') input.push({type: 'localAudio', path});
  }
  return input;
}

export function attachmentReference(part, root, id) {
  if (part.type === 'localImage') return {source: part.path, name: shownName(part.path), kind: 'image'};
  if (part.type === 'image' && typeof part.url === 'string') return {source: part.url, name: 'Image jointe', kind: 'image'};
  if (part.type !== 'text' || !part.text?.startsWith(filePrefix)) return null;
  const path = part.text.slice(filePrefix.length);
  if (!isAbsolute(path) || !within(attachmentDir(root, id), path)) return null;
  const type = fileTypes[extname(path).toLowerCase()];
  if (!type) return null;
  return {source: path, name: shownName(path), kind: type.startsWith('audio/') ? 'audio'
    : type.startsWith('video/') ? 'video' : type.startsWith('image/') ? 'image' : 'file'};
}

const shownName = path => basename(path).replace(/^[0-9a-f]{64}-/, '');

export async function serveMedia(req, res, session, root, source) {
  if (typeof source !== 'string' || !source || source.length > 4096 || /[\u0000-\u001f]/.test(source)) {
    return res.writeHead(404).end();
  }
  let path;
  let type;
  let size;
  try {
    const requested = source.startsWith('file:') ? fileURLToPath(source) : resolve(session.thread.cwd, source);
    const roots = [resolve(session.thread.cwd), attachmentDir(root, session.thread.id)];
    const published = session.mediaPaths.has(requested);
    if (process.platform === 'win32' && requested.startsWith('\\\\')) return res.writeHead(404).end();
    if (!published && !roots.some(directory => within(directory, requested))) return res.writeHead(404).end();
    path = await realpath(requested);
    type = fileTypes[extname(path).toLowerCase()];
    if (!type) return res.writeHead(404).end();
    const allowed = published && type.startsWith('image/') ||
      (await Promise.all(roots.map(directory => realpath(directory).then(real => within(real, path), () => false)))).some(Boolean);
    if (!allowed) return res.writeHead(404).end();
    const file = await stat(path);
    if (!file.isFile()) return res.writeHead(404).end();
    size = file.size;
  } catch {
    return res.writeHead(404).end();
  }

  let start = 0;
  let end = size - 1;
  const headers = {'Content-Type': type, 'Accept-Ranges': 'bytes'};
  if (!/^(?:image|video|audio)\//.test(type)) {
    headers['Content-Disposition'] = "attachment; filename*=UTF-8''" + encodeURIComponent(shownName(path));
  }
  if (req.headers.range) {
    const match = req.headers.range.match(/^bytes=(\d{0,15})-(\d{0,15})$/);
    if (!match || (!match[1] && !Number(match[2]))) return res.writeHead(416, {'Content-Range': 'bytes */' + size}).end();
    start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    if (match[1] && match[2]) end = Math.min(end, Number(match[2]));
    if (start > end) return res.writeHead(416, {'Content-Range': 'bytes */' + size}).end();
    headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
  }
  headers['Content-Length'] = end - start + 1;
  res.writeHead(req.headers.range ? 206 : 200, headers);
  if (req.method === 'HEAD' || !size) return res.end();
  await pipeline(createReadStream(path, {start, end}), res).catch(() => {});
}

export function serveTowerVideo(req, res, address, path) {
  if (!address || !/^\/(?:videos\/[0-9a-f]{64}\.mp4|Tower2-magic-circle\.mp4)$/.test(path || '')) {
    return res.writeHead(404).end();
  }
  const upstream = request({hostname: address, port: 8765, path, method: req.method,
    timeout: 15_000, headers: req.headers.range ? {Range: req.headers.range} : {}}, response => {
    const headers = {};
    for (const key of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      if (response.headers[key]) headers[key] = response.headers[key];
    }
    res.writeHead(response.statusCode, headers);
    void pipeline(response, res).catch(() => {});
  });
  upstream.on('timeout', () => upstream.destroy());
  upstream.on('error', () => { if (!res.headersSent && !res.destroyed) res.writeHead(502).end(); });
  res.once('close', () => upstream.destroy());
  upstream.end();
}
