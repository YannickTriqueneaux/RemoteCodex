import {execFile, spawn} from 'node:child_process';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {streamVideo} from './screen-video.mjs';

const boundary = 'codex-screen-frame';
const capture = fileURLToPath(new URL('./capture-screen.ps1', import.meta.url));
const inputScript = fileURLToPath(new URL('./screen-input.ps1', import.meta.url));
const maxFrame = 4_000_000;
const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', capture];
const run = promisify(execFile);
export const screenViewerId = /^[a-f0-9]{32}$/;

export class ScreenFeed {
  #clients = new Map();
  #feeds = new Map();
  #listing;
  #input = new DesktopInput();
  #desktopProbe = new DesktopInput();
  #checkingDesktop;

  listWindows() {
    if (process.platform !== 'win32') return Promise.resolve([]);
    this.#listing ??= run(powershell, [...args, '-ListWindows'], {
      windowsHide: true, timeout: 8_000, maxBuffer: 128_000
    }).then(({stdout}) => JSON.parse(stdout)).finally(() => { this.#listing = undefined; });
    return this.#listing;
  }

  connect(res, windowId, height, codec, viewer) {
    if (process.platform !== 'win32' || this.#clients.size >= 4) {
      res.writeHead(503).end();
      return;
    }
    this.#clients.set(res, windowId ? null : viewer);
    res.once('close', () => this.#clients.delete(res));
    const captureArgs = [...args, '-Height', height];
    if (windowId) captureArgs.push('-WindowId', windowId);
    if (codec === 'h264') return streamVideo(res, powershell, captureArgs, height);
    const key = (windowId || 'desktop') + ':' + height;
    let feed = this.#feeds.get(key);
    if (!feed) {
      feed = new CaptureFeed(captureArgs, () => this.#feeds.delete(key));
      this.#feeds.set(key, feed);
    }
    feed.connect(res);
  }

  stop() {
    for (const feed of this.#feeds.values()) feed.stop();
    for (const res of this.#clients.keys()) res.destroy();
    this.#clients.clear();
    this.#input.stop();
    this.#desktopProbe.stop();
  }

  canControl(viewer) {
    return typeof viewer === 'string' && [...this.#clients].some(([res, id]) =>
      viewer === id && res.headersSent && !res.writableEnded && !res.destroyed);
  }

  async controlStatus(viewer, readPointer) {
    if (this.canControl(viewer) && !readPointer) return {status: 'live'};
    if (process.platform !== 'win32') return {status: 'unavailable'};
    this.#checkingDesktop ??= this.#desktopProbe.send({action: 'position'})
      .catch(() => 'unavailable').finally(() => { this.#checkingDesktop = undefined; });
    const desktop = await this.#checkingDesktop;
    if (!Array.isArray(desktop)) return {status: desktop};
    if (!this.canControl(viewer)) return {status: 'available'};
    return {status: 'live', pointer: {x: desktop[0], y: desktop[1]}};
  }

  input(action) {
    return this.#input.send(action);
  }
}

class DesktopInput {
  #worker;
  #pending;
  #idle;

  send(action) {
    if (this.#pending) throw new Error('Une commande est déjà en cours sur le PC.');
    clearTimeout(this.#idle);
    const worker = this.#worker ?? this.#start();
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => this.stop(), 8_000);
      this.#pending = {resolve, reject, timeout};
      worker.stdin.write(JSON.stringify(action) + '\n');
    });
  }

  #start() {
    const worker = spawn(powershell, [...args.slice(0, -1), inputScript], {windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']});
    this.#worker = worker;
    const disconnected = () => { if (this.#worker === worker) this.stop(); };
    worker.once('error', disconnected);
    worker.once('close', disconnected);
    worker.stdin.on('error', disconnected);
    createInterface({input: worker.stdout}).on('line', line => {
      if (this.#worker !== worker || !this.#pending) return;
      const {resolve, reject, timeout} = this.#pending;
      this.#pending = undefined;
      clearTimeout(timeout);
      this.#idle = setTimeout(() => this.stop(), 30_000);
      if (line === 'ok') return resolve('available');
      if (line === 'locked') return resolve('locked');
      if (line.startsWith('[')) {
        try {
          const position = JSON.parse(line);
          if (position.length === 2 && position.every(value => Number.isFinite(value) && value >= 0 && value <= 1)) {
            return resolve(position);
          }
        } catch { }
      }
      reject(new Error('Windows a refusé la commande. Vérifie que le bureau du PC est déverrouillé.'));
    });
    return worker;
  }

  stop() {
    const worker = this.#worker;
    this.#worker = undefined;
    worker?.kill();
    clearTimeout(this.#idle);
    if (!this.#pending) return;
    const {reject, timeout} = this.#pending;
    this.#pending = undefined;
    clearTimeout(timeout);
    reject(new Error('Les commandes du bureau sont indisponibles.'));
  }
}

class CaptureFeed {
  #clients = new Set();
  #worker;
  #args;
  #onStop;

  constructor(captureArgs, onStop) {
    this.#args = captureArgs;
    this.#onStop = onStop;
  }

  connect(res) {
    this.#clients.add(res);
    res.once('close', () => {
      this.#clients.delete(res);
      if (!this.#clients.size) this.stop();
    });
    if (!this.#worker) this.#start();
  }

  stop() {
    const worker = this.#worker;
    if (!worker) return;
    this.#worker = null;
    worker.kill();
    this.#onStop();
    for (const res of this.#clients) {
      if (!res.headersSent) res.writeHead(503);
      res.end();
    }
    this.#clients.clear();
  }

  #start() {
    const worker = spawn(powershell, this.#args, {
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
    });
    this.#worker = worker;
    let pending = Buffer.alloc(0);
    let error = '';
    const timeout = setTimeout(() => {
      if (this.#worker === worker) this.stop();
    }, 12_000);
    const onExit = () => {
      clearTimeout(timeout);
      if (this.#worker !== worker) return;
      if (error) console.error('Capture écran : ' + error.trim());
      this.stop();
    };
    worker.once('error', onExit);
    worker.once('close', onExit);
    worker.stderr.on('data', data => { if (error.length < 2000) error += data.toString('utf8'); });
    worker.stdout.on('data', data => {
      if (this.#worker !== worker) return;
      pending = pending.length ? Buffer.concat([pending, data]) : data;
      while (pending.length >= 4) {
        const length = pending.readUInt32LE();
        if (length < 4 || length > maxFrame) return this.stop();
        if (pending.length < length + 4) break;
        const frame = pending.subarray(4, length + 4);
        if (frame.readUInt16BE() !== 0xffd8) return this.stop();
        pending = pending.subarray(length + 4);
        timeout.refresh();
        this.#broadcast(frame);
      }
    });
  }

  #broadcast(frame) {
    const header = Buffer.from('--' + boundary + '\r\nContent-Type: image/jpeg\r\nContent-Length: ' + frame.length + '\r\n\r\n');
    const packet = Buffer.concat([header, frame, Buffer.from('\r\n')]);
    for (const res of this.#clients) {
      if (res.destroyed || res.writableNeedDrain) continue;
      if (!res.headersSent) {
        res.writeHead(200, {
          'Content-Type': 'multipart/x-mixed-replace; boundary=' + boundary,
          'Cache-Control': 'no-store',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'X-Accel-Buffering': 'no'
        });
      }
      res.write(packet);
    }
  }
}
