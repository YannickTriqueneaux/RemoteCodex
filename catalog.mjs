import {createHash} from 'node:crypto';
import {lstat, mkdir, readdir, realpath, stat} from 'node:fs/promises';
import {basename, dirname, isAbsolute, join, resolve, relative, sep} from 'node:path';

const sources = ['cli', 'exec', 'appServer', 'vscode'];
const statusLifetime = 30_000;
const folderTitle = cwd => basename(cwd) || cwd;
const pathKey = cwd => {
  const path = resolve(cwd);
  return process.platform === 'win32' ? path.toLowerCase() : path;
};
const folderKey = cwd => 'folder:' + pathKey(cwd);
const includesPath = (root, cwd) => {
  const path = relative(root, cwd);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
};
const windows = process.platform === 'win32';
const localPath = path => typeof path === 'string' && !path.includes('\0') &&
  (windows ? /^[a-z]:[\\/][^:]*$/i.test(path) : isAbsolute(path));

async function projectDirectory(path) {
  if (!localPath(path)) throw new Error('Saisis un chemin absolu sur un disque du PC.');
  const directory = await realpath(path).catch(() => null);
  if (!localPath(directory) || !(await stat(directory).catch(() => null))?.isDirectory()) {
    throw new Error('Ce dossier est inaccessible sur le PC.');
  }
  return directory;
}

export function describe(thread) {
  const preview = thread.preview?.trim();
  return {
    id: thread.id,
    title: thread.name || preview?.slice(0, 100) || 'Nouvelle session',
    cwd: thread.cwd,
    modelProvider: thread.modelProvider,
    updatedAt: thread.updatedAt
  };
}

function runtimeStatus(thread) {
  if (thread.status?.type === 'active') return 'running';
  if (thread.status?.type === 'systemError') return 'error';
  return null;
}

export class Catalog {
  #projects = new Map();
  #nativeProjects = new Map();
  #listed = new Map();
  #history = new Map();
  #scan;
  #lookupHistory = new Map();

  constructor(codex, cwd, loaded, released = new Map()) {
    this.codex = codex;
    this.cwd = cwd;
    this.loaded = loaded;
    this.released = released;
  }

  async list() {
    this.#scan ??= this.#load().finally(() => { this.#scan = null; });
    return this.#scan;
  }

  async project(key) {
    if (key != null && !this.#projects.has(key)) await this.list();
    const project = key == null ? {cwd: this.cwd} : this.#projects.get(key);
    if (!project) throw new Error('Ce projet est introuvable. Actualise la liste des projets.');
    const folder = await stat(project.cwd).catch(() => null);
    if (!folder?.isDirectory()) throw new Error('Le dossier de ce projet est inaccessible sur le PC.');
    return project;
  }

  async directories(path) {
    if (path === '' && windows) {
      const drives = await Promise.all(Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', async letter => {
        const root = letter + ':\\';
        return (await stat(root).catch(() => null))?.isDirectory() ? {name: root, path: root} : null;
      }));
      return {path: '', parent: null, folders: drives.filter(Boolean)};
    }
    const directory = await projectDirectory(path ?? this.cwd);
    const entries = await readdir(directory, {withFileTypes: true}).catch(() => {
      throw new Error('Impossible de lire le contenu de ce dossier.');
    });
    const parent = dirname(directory);
    const folders = entries.filter(entry => entry.isDirectory())
      .sort((left, right) => left.name.localeCompare(right.name, 'fr', {numeric: true}))
      .map(entry => ({name: entry.name, path: join(directory, entry.name)}));
    return {path: directory, parent: parent === directory ? (windows ? '' : null) : parent, folders};
  }

  async createProject(path, folderName) {
    const parent = await projectDirectory(path);
    let directory = parent;
    if (folderName !== undefined) {
      const name = typeof folderName === 'string' ? folderName.trim() : '';
      if (!name || name.length > 255 || /[<>:"/\\|?*\x00-\x1f]|\.$/.test(name) ||
          /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[0-9¹²³]) *(?:\.|$)/i.test(name)) {
        throw new Error('Saisis un nom de dossier Windows valide, sans chemin.');
      }
      directory = join(parent, name);
    }
    const key = pathKey(directory);
    await this.codex.ready();
    const registered = await this.#pages('project/list');
    if (folderName !== undefined) {
      try {
        await mkdir(directory);
      } catch (error) {
        if (error.code !== 'EEXIST') throw new Error('Impossible de créer un dossier à cet emplacement.');
        if (!(await lstat(directory).catch(() => null))?.isDirectory()) {
          throw new Error('Ce nom est déjà utilisé par un fichier ou un lien.');
        }
      }
      if (pathKey(await projectDirectory(directory)) !== key) {
        throw new Error('Ce nom désigne un autre dossier. Choisis un autre nom.');
      }
    }
    if (registered.some(project => project.roots.some(root => pathKey(root.path) === key))) return;
    await this.codex.call('project/create', {
      name: folderTitle(directory), roots: [{path: directory}],
      idempotencyKey: 'codexremote-' + createHash('sha256').update(key).digest('hex')
    });
  }

  async providers() {
    await this.codex.ready();
    const [projects, config] = await Promise.all([
      this.list(),
      this.codex.call('config/read', {}).then(result => result.config || {}).catch(error => {
        if (!error.rpc) throw error;
        return {};
      })
    ]);
    const known = config.model_providers || {};
    const ids = new Set([config.model_provider || 'openai', ...Object.keys(known)]);
    for (const project of projects) {
      for (const thread of project.threads) {
        if (thread.modelProvider) ids.add(thread.modelProvider);
      }
    }
    return [...ids].sort().map(id => ({
      id, name: typeof known[id]?.name === 'string' && known[id].name.trim() ? known[id].name : id === 'openai' ? 'OpenAI' : id
    }));
  }

  describe(thread) {
    return {...describe(thread), projectKey: this.#findProject(thread.cwd, thread.projectId)?.key || folderKey(thread.cwd)};
  }

  async #pages(method, params = {}) {
    const records = [];
    const seen = new Set();
    let cursor = null;
    do {
      const page = await this.codex.call(method, {...params, cursor, limit: 100});
      records.push(...page.data);
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) break;
      if (cursor) seen.add(cursor);
    } while (cursor);
    return records;
  }

  #findProject(cwd, projectId) {
    const explicit = this.#nativeProjects.get(projectId);
    if (explicit) return explicit;
    let match;
    let length = -1;
    for (const project of this.#nativeProjects.values()) {
      for (const root of project.roots) {
        if (root.length > length && includesPath(root, cwd)) {
          match = project;
          length = root.length;
        }
      }
    }
    return match;
  }

  async #load() {
    await this.codex.ready();
    const [registered, threads] = await Promise.all([
      this.#pages('project/list').catch(error => {
        if (!error.rpc) throw error;
        return [];
      }),
      this.#pages('thread/list', {sourceKinds: sources, modelProviders: []})
    ]);
    this.#nativeProjects.clear();
    this.#projects.clear();
    this.#listed.clear();
    for (const project of registered) {
      const roots = project.roots.map(root => root.path).filter(path => typeof path === 'string' && isAbsolute(path));
      if (!roots.length) continue;
      const cwd = roots.find(root => includesPath(root, this.cwd)) || roots[0];
      const entry = {key: 'project:' + project.id, id: project.id, name: project.name || folderTitle(cwd), cwd, roots, threads: []};
      this.#nativeProjects.set(project.id, entry);
      this.#projects.set(entry.key, entry);
    }

    const defaultProject = this.#findProject(this.cwd) || this.#folder(this.cwd);
    for (const raw of threads) {
      if (typeof raw.cwd !== 'string' || !isAbsolute(raw.cwd) || raw.ephemeral || this.#listed.has(raw.id)) continue;
      this.#listed.set(raw.id, raw);
      this.#add(this.loaded.get(raw.id)?.thread || describe(raw), raw.projectId, this.#knownStatus(raw));
    }
    for (const session of this.loaded.values()) {
      if (!this.#listed.has(session.thread.id)) {
        this.#add(session.thread, session.projectId, this.#sessionStatus(session));
      }
    }
    for (const id of this.#history.keys()) {
      if (!this.#listed.has(id)) this.#history.delete(id);
    }
    const projects = [...this.#projects.values()];
    projects.sort((left, right) => {
      return Number(right === defaultProject) - Number(left === defaultProject) ||
        left.name.localeCompare(right.name, 'fr') || left.cwd.localeCompare(right.cwd, 'fr');
    });
    return projects.map(({key, id, name, cwd, threads: rows}) => ({
      key, registered: Boolean(id), name, cwd, threads: rows.sort((left, right) => (right.updatedAt || 0) - (left.updatedAt || 0))
    }));
  }

  #folder(cwd) {
    const key = folderKey(cwd);
    if (!this.#projects.has(key)) this.#projects.set(key, {key, name: folderTitle(cwd), cwd, threads: []});
    return this.#projects.get(key);
  }

  #add(thread, projectId, status) {
    const project = this.#findProject(thread.cwd, projectId) || this.#folder(thread.cwd);
    project.threads.push({...thread, projectKey: project.key, status});
  }

  #sessionStatus(session) {
    if (session.starting || session.active) return 'running';
    const latest = [...session.turns.values()].at(-1);
    return latest?.status === 'failed' ? 'error' : 'idle';
  }

  #knownStatus(raw) {
    if (raw.status?.type === 'notLoaded' && this.released.get(raw.id) === 'releasePending') {
      this.released.set(raw.id, 'released');
    }
    const live = runtimeStatus(raw);
    if (live) return live;
    if (this.released.has(raw.id)) return this.released.get(raw.id);
    const session = this.loaded.get(raw.id);
    if (session?.turns.size || session?.starting) return this.#sessionStatus(session);
    const cached = this.#history.get(raw.id);
    if (cached?.updatedAt === raw.updatedAt && cached?.until > Date.now()) return cached.status;
    return null;
  }

  async statuses(ids) {
    await this.codex.ready();
    const result = [];
    for (let index = 0; index < ids.length; index += 6) {
      const batch = await Promise.all(ids.slice(index, index + 6).map(id => this.#status(id)));
      result.push(...batch.filter(Boolean));
    }
    return result;
  }

  async #status(id) {
    const raw = this.#listed.get(id);
    if (!raw) return null;
    const known = this.#knownStatus(raw);
    if (known) return {id, status: known};
    if (!this.#lookupHistory.has(id)) {
      this.#lookupHistory.set(id, this.#lastStatus(raw).finally(() => this.#lookupHistory.delete(id)));
    }
    const status = await this.#lookupHistory.get(id);
    const current = this.#listed.get(id);
    if (!current) return null;
    return {id, status: this.#knownStatus(current) || status};
  }

  async #lastStatus(raw) {
    let last;
    try {
      const {data} = await this.codex.call('thread/turns/list', {threadId: raw.id, limit: 1, itemsView: 'notLoaded'});
      [last] = data;
    } catch (error) {
      if (!error.rpc) return 'unknown';
      try {
        const {thread} = await this.codex.call('thread/read', {threadId: raw.id, includeTurns: true});
        last = thread.turns?.at(-1);
      } catch {
        return 'unknown';
      }
    }
    const status = last?.status === 'failed' ? 'error' : 'idle';
    this.#history.set(raw.id, {status, updatedAt: raw.updatedAt, until: Date.now() + statusLifetime});
    return status;
  }
}
