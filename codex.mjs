import {spawn} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {createInterface} from 'node:readline';

export class Codex extends EventEmitter {
  #transport;
  #pending = new Map();
  #nextId = 0;
  #ready;

  constructor(cwd, shared, endpoint) {
    super();
    this.cwd = cwd;
    this.args = shared ? ['app-server', 'proxy'] : ['app-server', '--stdio'];
    this.endpoint = endpoint;
  }

  async ready() {
    if (!this.#ready) this.#ready = this.#connect();
    return this.#ready;
  }

  async #connect() {
    try {
      this.#transport = await (this.endpoint ? this.#websocket() : this.#stdio());
      await this.call('initialize', {
        clientInfo: {name: 'codex_remote', title: 'Codex à distance', version: '1.0.0'},
        capabilities: {experimentalApi: true}
      });
      this.write({method: 'initialized'});
    } catch (error) {
      this.close();
      this.#ready = null;
      throw error;
    }
  }

  async #stdio() {
    const configured = process.env.CODEX_REMOTE_EXECUTABLE;
    const executable = configured || 'codex';
    const launch = (command, args) => spawn(command, args, {cwd: this.cwd, windowsHide: true});
    let child = launch(executable, this.args);
    try {
      await EventEmitter.once(child, 'spawn');
    } catch (error) {
      if (error.code !== 'ENOENT' || process.platform !== 'win32' || configured) {
        throw error;
      }
      child = launch('cmd.exe', ['/d', '/c', 'codex.cmd', ...this.args]);
      await EventEmitter.once(child, 'spawn');
    }
    child.stderr.on('data', chunk => process.stderr.write(chunk));
    const lines = createInterface({input: child.stdout});
    const transport = {
      write: line => {
        if (!child.stdin.writable) throw new Error('Le serveur Codex est indisponible.');
        child.stdin.write(line + '\n');
      },
      close: () => child.stdin.end()
    };
    lines.on('line', line => this.#receive(transport, line));
    const disconnected = () => this.#disconnect(transport);
    child.once('close', disconnected);
    child.once('error', disconnected);
    child.stdin.on('error', disconnected);
    return transport;
  }

  async #websocket() {
    const socket = new WebSocket(this.endpoint);
    try {
      await new Promise((accept, reject) => {
        const abort = new AbortController();
        const settle = action => {
          clearTimeout(timeout);
          abort.abort();
          action();
        };
        const timeout = setTimeout(() => settle(() => reject(new Error('Le serveur Codex local ne répond pas.'))), 5000);
        const options = {signal: abort.signal};
        socket.addEventListener('open', () => settle(accept), options);
        socket.addEventListener('error', () => settle(() => reject(new Error('Connexion au serveur Codex local impossible.'))), options);
      });
    } catch (error) {
      socket.close();
      throw error;
    }
    const transport = {
      write: line => {
        if (socket.readyState !== WebSocket.OPEN) throw new Error('Le serveur Codex est indisponible.');
        socket.send(line);
      },
      close: () => socket.close()
    };
    socket.addEventListener('message', event => this.#receive(transport, event.data));
    socket.addEventListener('close', () => this.#disconnect(transport));
    return transport;
  }

  #disconnect(transport) {
    if (this.#transport !== transport) return;
    this.#transport = this.#ready = null;
    for (const {reject, timeout} of this.#pending.values()) {
      clearTimeout(timeout);
      reject(new Error('La connexion au serveur Codex a été interrompue.'));
    }
    this.#pending.clear();
    this.emit('disconnect');
  }

  #receive(transport, line) {
    if (this.#transport !== transport) return;
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.method) {
      this.emit('message', message);
      return;
    }
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    this.#pending.delete(message.id);
    clearTimeout(pending.timeout);
    if (message.error) pending.reject(Object.assign(new Error(message.error.message), {rpc: true}));
    else pending.resolve(message.result);
  }

  write(message) {
    if (!this.#transport) throw new Error('Le serveur Codex est indisponible.');
    this.#transport.write(JSON.stringify(message));
  }

  call(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++this.#nextId;
      this.write({id, method, params});
      const timeout = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error('Codex a dépassé le délai de réponse.'));
      }, 60_000);
      this.#pending.set(id, {resolve, reject, timeout});
    });
  }

  close() {
    this.#transport?.close();
  }
}
