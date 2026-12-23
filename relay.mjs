import {createHash} from 'node:crypto';
import {lookup} from 'node:dns';
import {readFile} from 'node:fs/promises';
import {createServer, request} from 'node:https';
import {join} from 'node:path';

const forwarded = ['accept', 'accept-encoding', 'content-type', 'content-length', 'range', 'if-range',
  'last-event-id', 'x-codex-remote', 'sec-fetch-site', 'user-agent'];
const hopHeaders = ['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'proxy-authenticate', 'proxy-authorization'];

export async function relayConfig(directory, reservedPorts) {
  const raw = await readFile(join(directory, 'relays.json'), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '[]';
    throw error;
  });
  const entries = JSON.parse(raw.replace(/^\uFEFF/, ''));
  if (!Array.isArray(entries) || entries.length > 12) throw new Error('Liste de relais invalide.');
  const ports = new Set(reservedPorts);
  return entries.map(({name, target, port}) => {
    if (typeof name !== 'string' || !name.trim() || name.length > 80 ||
        !Number.isInteger(port) || port < 1024 || port > 65535 || ports.has(port)) {
      throw new Error('Nom ou port de relais invalide.');
    }
    const url = new URL(target);
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.ts.net') || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash) {
      throw new Error('Le relais requiert une adresse HTTPS Tailscale Serve.');
    }
    ports.add(port);
    return {name, target: url, port};
  });
}

function lookupTailnet(host, options, callback) {
  lookup(host, {all: true}, (error, records) => {
    if (error) return callback(error);
    const addresses = records.filter(({address, family}) => {
      if (family === 6) return /^fd7a:115c:a1e0:/i.test(address);
      const [first, second] = address.split('.').map(Number);
      return first === 100 && second >= 64 && second <= 127;
    });
    if (!addresses.length) return callback(new Error('PC distant inaccessible via Tailscale.'));
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

export function createRelay({target, port}, tls, lookupHost = lookupTailnet) {
  const scope = createHash('sha256').update(target.origin + '/' + port).digest('hex').slice(0, 24);
  const cookieName = 'codex_relay_' + scope;
  return createServer(tls, (req, res) => {
    const fail = () => {
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      res.writeHead(502, {'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store'});
      res.end('Passerelle du PC distant inaccessible via Tailscale.');
    };
    let url;
    try { url = new URL(req.url, target); } catch { return res.writeHead(400).end(); }
    if (!req.url.startsWith('/') || req.url.startsWith('//') || url.origin !== target.origin || url.username || url.password) {
      return res.writeHead(400).end();
    }
    if (url.pathname === '/api/relays' || url.pathname === '/codex-remote/api/relays') {
      res.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'});
      return res.end('{"relays":[]}');
    }
    const headers = Object.fromEntries(forwarded.filter(name => req.headers[name] !== undefined)
      .map(name => [name, req.headers[name]]));
    const cookie = req.headers.cookie?.split(/;\s*/).find(value => value.startsWith(cookieName + '='));
    const token = cookie?.slice(cookieName.length + 1);
    if (token && /^[\w-]{1,128}$/.test(token)) headers.cookie = 'codex_remote=' + token;

    const remote = request(url, {method: req.method, headers, lookup: lookupHost, rejectUnauthorized: true}, response => {
      remote.setTimeout(0);
      const outgoing = {...response.headers};
      for (const name of [...hopHeaders, ...(outgoing.connection || '').toLowerCase().split(/\s*,\s*/)]) delete outgoing[name];
      delete outgoing['set-cookie'];
      const cookies = response.headers['set-cookie']?.filter(value => value.startsWith('codex_remote='));
      if (cookies?.length) outgoing['set-cookie'] = cookies.map(value => cookieName + value.slice('codex_remote'.length));
      if (outgoing.location) {
        let location;
        try { location = new URL(outgoing.location, target); } catch { }
        if (location?.origin !== target.origin || location.pathname.startsWith('//')) {
          response.destroy();
          return fail();
        }
        outgoing.location = location.pathname + location.search + location.hash;
      }
      res.writeHead(response.statusCode, outgoing);
      res.flushHeaders();
      response.on('error', fail);
      response.pipe(res);
    });
    remote.setTimeout(30_000, () => remote.destroy(new Error('Délai de réponse dépassé.')));
    remote.on('error', fail);
    req.on('error', () => remote.destroy());
    res.once('close', () => remote.destroy());
    req.pipe(remote);
  });
}
