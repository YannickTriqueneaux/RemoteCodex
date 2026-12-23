import {createHash, createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import {mkdir, readFile, realpath, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createServer as createSecureServer} from 'node:https';
import {isIPv4} from 'node:net';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import {Codex} from './codex.mjs';
import {Sessions} from './sessions.mjs';
import {serveMedia, serveTowerVideo, uploadLimit} from './media.mjs';
import {prepareVoice, voiceLimit} from './voice.mjs';
import {ScreenFeed, screenViewerId} from './screen.mjs';
import {createRelay, relayConfig} from './relay.mjs';
import {CodexClose} from './codex-close.mjs';

const {values: args} = parseArgs({options: {
  cwd: {type: 'string', default: process.cwd()},
  port: {type: 'string', default: '4317'},
  shared: {type: 'boolean', default: false},
  'codex-url': {type: 'string'},
  'state-dir': {type: 'string'},
  lan: {type: 'boolean', default: false}
}});
const cwd = await realpath(args.cwd);
const port = Number(args.port);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Port invalide.');
async function pairingSecret(directory) {
  const secret = randomBytes(32);
  if (!directory) return secret;
  await mkdir(directory, {recursive: true, mode: 0o700});
  const file = join(directory, 'pairing.key');
  try {
    await writeFile(file, secret, {flag: 'wx', mode: 0o600});
    return secret;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const saved = await readFile(file);
    if (saved.length !== secret.length) throw new Error('La clé de jumelage locale est illisible.');
    return saved;
  }
}

const secret = await pairingSecret(args['state-dir']);
const derive = name => createHmac('sha256', secret).update(name).digest('base64url');
const pairingCode = derive('pairing').slice(0, 16);
const token = derive('session');
const digest = value => createHash('sha256').update(value).digest();
const authorized = req => (req.headers.cookie || '').split(/;\s*/).includes('codex_remote=' + token);
const apiPath = '/codex-remote/api/';
const endpoint = args['codex-url'];
if (args.shared && endpoint) throw new Error('Choisis un seul mode de connexion à Codex.');
if (endpoint && !/^ws:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}\/?$/.test(endpoint)) {
  throw new Error('Utilise une adresse WebSocket locale, par exemple ws://127.0.0.1:4318.');
}
const codex = new Codex(cwd, args.shared, endpoint);
const mediaRoot = join(args['state-dir'] || join(tmpdir(), 'codex-remote-' + randomBytes(12).toString('hex')), 'attachments');
const sessions = new Sessions(codex, cwd, mediaRoot);
const codexClose = new CodexClose(args['state-dir'], endpoint, sessions);
const screen = new ScreenFeed();
let lanAddress;
let relays = [];
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.css', ['app.css', 'text/css; charset=utf-8']],
  ['/app.mjs', ['app.mjs', 'text/javascript; charset=utf-8']],
  ['/projects.mjs', ['projects.mjs', 'text/javascript; charset=utf-8']],
  ['/markdown.mjs', ['markdown.mjs', 'text/javascript; charset=utf-8']],
  ['/media.mjs', ['media.mjs', 'text/javascript; charset=utf-8']],
  ['/viewer.mjs', ['viewer.mjs', 'text/javascript; charset=utf-8']],
  ['/voice.mjs', ['voice.mjs', 'text/javascript; charset=utf-8']],
  ['/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json']],
  ['/sw.js', ['sw.js', 'text/javascript; charset=utf-8']],
  ['/icon-192.png', ['icon-192.png', 'image/png']],
  ['/icon-512.png', ['icon-512.png', 'image/png']]
]);
const attempts = [];
const connections = new Set();

function json(res, status, body) {
  res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'});
  res.end(JSON.stringify(body));
}

async function readJson(req, maxBytes = 256_000) {
  if (Number(req.headers['content-length']) > maxBytes) throw new Error('Le message est trop long.');
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('Le message est trop long.');
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Requête invalide.');
  return body;
}

function stream(req, res, session) {
  if (connections.size >= 24) return json(res, 503, {error: 'Trop de connexions ouvertes.'});
  res.writeHead(200, {'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no'});
  res.write('retry: 1800\n\n');
  session.streams.add(res);
  connections.add(res);
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
  res.on('close', () => {
    clearInterval(heartbeat);
    session.streams.delete(res);
    connections.delete(res);
  });
  res.write('data: ' + JSON.stringify(sessions.snapshot(session)) + '\n\n');
}

async function handleRequest(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self'; img-src 'self' blob: data: https:; media-src 'self' blob: https:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'");
  try {
    const url = new URL(req.url, 'http://localhost');
    const scopedApi = url.pathname.startsWith(apiPath);
    const route = scopedApi ? '/api/' + url.pathname.slice(apiPath.length) : url.pathname;
    if (req.method === 'GET' && assets.has(route)) {
      const [file, contentType] = assets.get(route);
      const bytes = await readFile(new URL('./public/' + file, import.meta.url));
      res.writeHead(200, {'Content-Type': contentType});
      return res.end(bytes);
    }
    if (req.method === 'POST' && (req.headers['x-codex-remote'] !== '1' ||
        req.headers['sec-fetch-site'] === 'cross-site' || !req.headers['content-type']?.startsWith('application/json'))) {
      return json(res, 403, {error: 'Requête refusée.'});
    }
    if (req.method === 'POST' && route === '/api/login') {
      const now = Date.now();
      while (attempts.length && attempts[0] < now - 60_000) attempts.shift();
      if (attempts.length >= 12) return json(res, 429, {error: 'Réessaie dans une minute.'});
      const {code} = await readJson(req);
      if (typeof code !== 'string' || !timingSafeEqual(digest(code.trim()), digest(pairingCode))) {
        attempts.push(now);
        return json(res, 401, {error: 'Code de jumelage incorrect.'});
      }
      const local = !req.socket.encrypted && req.headers['x-forwarded-proto'] !== 'https' &&
        /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(req.headers.host || '');
      const cookiePath = scopedApi ? apiPath : '/';
      res.setHeader('Set-Cookie', `codex_remote=${token}; Path=${cookiePath}; HttpOnly; SameSite=Strict; Max-Age=2592000` + (local ? '' : '; Secure'));
      return json(res, 200, {ok: true});
    }
    if (!route.startsWith('/api/')) return json(res, 404, {error: 'Page introuvable.'});
    if (!authorized(req)) return json(res, 401, {error: 'Connecte-toi au PC.'});
    if (req.method === 'GET' && route === '/api/host') return json(res, 200, {cwd, lan: lanAddress, name: process.env.COMPUTERNAME || 'PC distant'});
    if (req.method === 'GET' && route === '/api/relays') return json(res, 200, {relays});
    if (req.method === 'GET' && route === '/api/projects') {
      return json(res, 200, {projects: await sessions.catalog.list()});
    }
    if (req.method === 'GET' && route === '/api/project-folders') {
      return json(res, 200, await sessions.catalog.directories(url.searchParams.get('path')));
    }
    if (req.method === 'POST' && route === '/api/projects') {
      const {path, folderName} = await readJson(req, 32_768);
      await sessions.catalog.createProject(path, folderName);
      return json(res, 200, {ok: true});
    }
    if (req.method === 'GET' && route === '/api/providers') {
      return json(res, 200, {providers: await sessions.catalog.providers()});
    }
    if (req.method === 'GET' && route === '/api/screen') {
      const viewer = url.searchParams.get('viewer');
      if (viewer !== null && !screenViewerId.test(viewer)) return json(res, 400, {error: 'Visionneuse invalide.'});
      const windowId = url.searchParams.get('window');
      if (windowId !== null && !/^[1-9]\d{0,14}$/.test(windowId)) {
        return json(res, 400, {error: 'Fenêtre invalide.'});
      }
      const height = url.searchParams.get('height') ?? '1440';
      if (!['720', '1080', '1440'].includes(height)) {
        return json(res, 400, {error: 'Résolution du direct invalide.'});
      }
      const codec = url.searchParams.get('codec') ?? 'mjpeg';
      if (!['mjpeg', 'h264'].includes(codec)) return json(res, 400, {error: 'Codec du direct invalide.'});
      screen.connect(res, windowId, height, codec, viewer);
      return;
    }
    if (req.method === 'GET' && route === '/api/screen/control') {
      const viewer = url.searchParams.get('viewer');
      if (!screenViewerId.test(viewer ?? '')) return json(res, 400, {error: 'Visionneuse invalide.'});
      return json(res, 200, await screen.controlStatus(viewer, url.searchParams.get('pointer') === '1'));
    }
    if (req.method === 'POST' && route === '/api/screen/input') {
      const {viewer, action, x, y, text} = await readJson(req, 8192);
      if (!screen.canControl(viewer)) return json(res, 409, {error: 'Le direct du bureau principal est interrompu.'});
      if (action === 'text' && typeof text === 'string' && text.length >= 1 && text.length <= 1000 && !/[\x00-\x1f\x7f-\x9f]/.test(text)) {
        await screen.input({action, text});
      } else if (action === 'backspace' || action === 'enter') {
        await screen.input({action});
      } else if (['move', 'click'].includes(action) && [x, y].every(value => Number.isFinite(value) && value >= 0 && value <= 1)) {
        await screen.input({action, x, y});
      } else return json(res, 400, {error: 'Commande du bureau invalide.'});
      return json(res, 200, {ok: true});
    }
    if (req.method === 'GET' && route === '/api/screen/windows') {
      try {
        return json(res, 200, {windows: await screen.listWindows()});
      } catch {
        return json(res, 503, {error: 'Liste des fenêtres indisponible.'});
      }
    }
    if (['GET', 'HEAD'].includes(req.method) && route === '/api/media') {
      const session = sessions.mediaSession(url.searchParams.get('id'));
      if (!session) return json(res, 404, {error: 'Session introuvable.'});
      return await serveMedia(req, res, session, mediaRoot, url.searchParams.get('path'));
    }
    if (['GET', 'HEAD'].includes(req.method) && route === '/api/video') {
      return serveTowerVideo(req, res, lanAddress, url.searchParams.get('path'));
    }
    if (req.method === 'GET' && route === '/api/models') {
      const session = sessions.loaded.get(url.searchParams.get('id'));
      if (!session) return json(res, 404, {error: 'Session introuvable.'});
      return json(res, 200, {models: await sessions.models(session), settings: session.settings});
    }
    if (req.method === 'GET' && route === '/api/events') {
      const id = url.searchParams.get('id');
      if (!id) return json(res, 400, {error: 'Session manquante.'});
      if (sessions.released.has(id)) return json(res, 409, {error: 'Session libérée.'});
      const provider = url.searchParams.get('provider');
      if (provider !== null && (!provider || provider.length > 200)) throw new Error('Fournisseur invalide.');
      return stream(req, res, await sessions.open(id, undefined, provider));
    }
    if (req.method !== 'POST') return json(res, 404, {error: 'Action inconnue.'});
    const body = await readJson(req, route === '/api/send' ? Math.ceil(uploadLimit * 4 / 3) + 512_000
      : route === '/api/voice' ? Math.ceil(voiceLimit * 4 / 3) + 4096 : undefined);
    if (route === '/api/thread-status') {
      if (!Array.isArray(body.ids) || body.ids.length > 48 ||
          body.ids.some(id => typeof id !== 'string' || !id || id.length > 150)) {
        throw new Error('Liste de sessions invalide.');
      }
      return json(res, 200, {statuses: await sessions.catalog.statuses([...new Set(body.ids)])});
    }
    if (route === '/api/open') {
      if (body.id != null && (typeof body.id !== 'string' || !body.id)) throw new Error('Session invalide.');
      if (body.projectKey != null && (typeof body.projectKey !== 'string' || !body.projectKey)) {
        throw new Error('Projet invalide.');
      }
      if (body.provider != null && (typeof body.provider !== 'string' || !body.provider || body.provider.length > 200)) {
        throw new Error('Fournisseur invalide.');
      }
      if (body.reconnect === true && sessions.released.has(body.id)) return json(res, 200, {released: true});
      try {
        const session = await sessions.open(body.id, body.projectKey, body.provider);
        return json(res, 200, session.thread);
      } catch (error) {
        if (!body.id || !error.writerLocked) throw error;
        const preview = await sessions.preview(body.id, body.provider);
        return json(res, 200, {...preview.thread, preview, canClose: codexClose.available});
      }
    }
    if (route === '/api/codex-close/plan') {
      if (typeof body.id !== 'string' || !body.id || body.id.length > 150 ||
          (body.provider != null && (typeof body.provider !== 'string' || !body.provider || body.provider.length > 200))) {
        throw new Error('Session ou fournisseur invalide.');
      }
      return json(res, 200, await codexClose.plan(body.id, body.provider));
    }
    if (route === '/api/codex-close/confirm') {
      if (typeof body.token !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(body.token)) throw new Error('Confirmation invalide.');
      return json(res, 200, await codexClose.close(body.token));
    }
    if (route === '/api/thread-release') {
      if (typeof body.id !== 'string' || !body.id || body.id.length > 150) throw new Error('Session invalide.');
      return json(res, 200, await sessions.release(body.id));
    }
    const session = sessions.loaded.get(body.id);
    if (!session) return json(res, 409, {error: 'Rouvre la session avant de continuer.'});
    if (session.releasing) return json(res, 409, {error: 'La session est en cours de libération.'});
    session.operations++;
    try {
      if (route === '/api/send') {
        const attachments = body.attachments ?? [];
        if (!Array.isArray(attachments) || attachments.length > 6) throw new Error('Ajoute jusqu’à six pièces jointes.');
        if (typeof body.prompt !== 'string' || body.prompt.length > 50_000 || (!body.prompt.trim() && !attachments.length)) {
          throw new Error('Écris un message ou ajoute une pièce jointe.');
        }
        await sessions.start(session, body.prompt.trim(), attachments);
      } else if (route === '/api/voice') {
        const selected = session.settings.model;
        const models = await sessions.models(session);
        const model = selected ? models.find(choice => choice.id === selected) : models.find(choice => choice.isDefault);
        const nativeAudio = Boolean(model?.inputModalities?.includes('audio'));
        const {text, attachment} = await prepareVoice(args['state-dir'], body.mime, body.data, nativeAudio);
        if (session.settings.model !== selected) throw new Error('Le modèle a changé. Réessaie d’envoyer le vocal.');
        await sessions.start(session, text, [attachment], {nativeAudio});
      } else if (route === '/api/model') {
        if (typeof body.model !== 'string' || (body.effort != null && typeof body.effort !== 'string')) throw new Error('Modèle invalide.');
        await sessions.setModel(session, body.model, body.effort);
      } else if (route === '/api/queue') {
        if (!['update', 'delete', 'now'].includes(body.action) || typeof body.key !== 'string') {
          throw new Error('Action sur la file invalide.');
        }
        const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
        if (body.action === 'update' && (!prompt || prompt.length > 50_000)) {
          throw new Error('Écris un message de 1 à 50 000 caractères.');
        }
        await sessions.changeQueue(session, body.action, body.key, prompt);
      } else if (route === '/api/stop') await sessions.interrupt(session);
      else if (route === '/api/answer') sessions.answer(session, body.key, body.answer);
      else return json(res, 404, {error: 'Action inconnue.'});
      json(res, 200, {ok: true});
    } finally {
      session.operations--;
    }
  } catch (error) {
    if (!res.headersSent && !res.destroyed) json(res, 400, {error: error.message});
    else res.end();
  }
}

async function localNetwork(directory) {
  if (!directory) throw new Error('Le mode réseau local requiert --state-dir.');
  const config = JSON.parse(await readFile(join(directory, 'lan.json'), 'utf8'));
  const {address, httpsPort, certificatePort} = config;
  const privateIp = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;
  if (!isIPv4(address) || !privateIp.test(address) ||
      ![httpsPort, certificatePort].every(value => Number.isInteger(value) && value > 0 && value <= 65535) ||
      httpsPort === certificatePort) throw new Error('Configuration réseau local invalide.');
  lanAddress = address;
  const [cert, key, root, routes] = await Promise.all([
    readFile(join(directory, 'lan-server.pem')),
    readFile(join(directory, 'lan-server-key.pem')),
    readFile(join(directory, 'codex-remote-ca.crt')),
    relayConfig(directory, [port, httpsPort, certificatePort])
  ]);
  relays = routes.map(({name, port}) => ({name, address: 'https://' + address + ':' + port + '/'}));
  const httpsUrl = 'https://' + address + ':' + httpsPort;
  const certificateUrl = 'http://' + address + ':' + certificatePort + '/codex-remote-ca.crt';
  const download = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.method === 'GET' && req.url === '/codex-remote-ca.crt') {
      res.writeHead(200, {'Content-Type': 'application/x-x509-ca-cert',
        'Content-Disposition': 'attachment; filename="codex-remote-ca.crt"'});
      res.end(root);
    } else if (['GET', 'HEAD'].includes(req.method) && req.url === '/codex-remote.apk') {
      try {
        const apk = await readFile(join(directory, 'codex-remote.apk'));
        res.writeHead(200, {
          'Content-Type': 'application/vnd.android.package-archive', 'Content-Length': apk.length,
          'Content-Disposition': 'attachment; filename="codex-remote.apk"'
        });
        res.end(req.method === 'HEAD' ? undefined : apk);
      } catch (error) {
        res.writeHead(error.code === 'ENOENT' ? 404 : 500).end();
      }
    } else {
      res.writeHead(404).end();
    }
  });
  return [
    {server: createSecureServer({cert, key}, handleRequest), host: address, port: httpsPort, url: httpsUrl},
    {server: download, host: address, port: certificatePort, url: certificateUrl,
      apkUrl: 'http://' + address + ':' + certificatePort + '/codex-remote.apk'},
    ...routes.map((route, index) => ({
      server: createRelay(route, {cert, key}), host: address, port: route.port, url: relays[index].address
    }))
  ];
}

const listeners = [{server: createServer(handleRequest), host: '127.0.0.1', port, url: 'http://127.0.0.1:' + port}];
if (args.lan) listeners.push(...await localNetwork(args['state-dir']));
try {
  await Promise.all(listeners.map(async listener => {
    listener.server.listen(listener.port, listener.host);
    await once(listener.server, 'listening');
  }));
} catch (error) {
  for (const {server} of listeners) server.close();
  throw error;
}
for (const {url, apkUrl} of listeners) {
  console.log('Codex à distance · ' + url);
  if (apkUrl) console.log('APK Android · ' + apkUrl);
}
console.log('Dossier : ' + cwd);
console.log('Code de jumelage : ' + pairingCode);
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    for (const res of connections) res.end();
    screen.stop();
    for (const {server} of listeners) server.close();
    codex.close();
  });
}
