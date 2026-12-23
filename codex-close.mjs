import {execFile} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const run = promisify(execFile);
const helper = fileURLToPath(new URL('./close-codex.ps1', import.meta.url));
const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

export class CodexClose {
  #plans = new Map();
  #closing = false;

  constructor(directory, endpoint, sessions) {
    this.directory = directory;
    this.sessions = sessions;
    this.available = Boolean(process.platform === 'win32' && directory && endpoint);
  }

  async #run(targets) {
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', helper,
      '-StateDirectory', this.directory, '-BridgeProcessId', String(process.pid)];
    if (targets) args.push('-Targets', targets.join(','));
    try {
      const {stdout} = await run(powershell, args, {windowsHide: true, timeout: 18_000, maxBuffer: 32_000});
      return JSON.parse(stdout);
    } catch {
      throw new Error('Windows n’a pas pu vérifier ou fermer les autres processus Codex.');
    }
  }

  async #locked(id, provider) {
    try {
      await this.sessions.open(id, undefined, provider);
      return false;
    } catch (error) {
      if (error.writerLocked) return true;
      throw error;
    }
  }

  async plan(id, provider) {
    if (!this.available) throw new Error('La fermeture nécessite un serveur Codex géré par la passerelle Windows.');
    if (!await this.#locked(id, provider)) return {unlocked: true};
    const targets = await this.#run();
    if (!targets.length) return {count: 0};
    const token = randomBytes(24).toString('base64url');
    const now = Date.now();
    for (const [key, plan] of this.#plans) {
      if (now >= plan.expires) this.#plans.delete(key);
    }
    if (this.#plans.size >= 16) this.#plans.delete(this.#plans.keys().next().value);
    this.#plans.set(token, {id, provider, targets, expires: now + 60_000});
    return {token, count: targets.length};
  }

  async close(token) {
    const plan = this.#plans.get(token);
    this.#plans.delete(token);
    if (!plan || Date.now() >= plan.expires) throw new Error('La confirmation a expiré. Réouvre le menu.');
    if (this.#closing) throw new Error('Une fermeture de Codex est déjà en cours.');
    this.#closing = true;
    try {
      if (!await this.#locked(plan.id, plan.provider)) return {unlocked: true};
      return await this.#run(plan.targets);
    } finally {
      this.#closing = false;
    }
  }
}
