import {randomUUID} from 'node:crypto';
import {isAbsolute, resolve} from 'node:path';
import {Catalog} from './catalog.mjs';
import {attachmentReference, makeInput, textInput} from './media.mjs';

const commandApproval = 'item/commandExecution/requestApproval';
const fileApproval = 'item/fileChange/requestApproval';
const userInput = 'item/tool/requestUserInput';

const commandToken = /^(?:"([^"]+)"|'([^']+)'|(\S+))(?=\s|$)/;
const powerShellOptions = /^(?:(?:-(?:nologo|noprofile|noninteractive|noexit|sta|mta)|-(?:executionpolicy|inputformat|outputformat|windowstyle)\s+\S+)\s+)*-(commandwithargs|command|c|file|f|encodedcommand|ec|e)(?:\s+|:)([\s\S]+)$/i;
const consoleEncoding = /^\s*\[console\]::outputencoding\s*=\s*\[(?:system\.)?text\.encoding\]::utf8\s*;\s*/i;
const leafName = value => value?.split(/[\\/]+/).filter(Boolean).at(-1) || value;
const unquote = value => /^(?:"[\s\S]*"|'[\s\S]*')$/.test(value) ? value.slice(1, -1) : value;

function commandTitle(command) {
  const input = command?.trim();
  if (!input) return '';
  const launcher = input.replace(/^&\s+/, '').match(commandToken);
  if (!launcher || !/^(?:powershell|pwsh)(?:\.exe)?$/i.test(leafName(launcher[1] || launcher[2] || launcher[3]))) return input;
  const args = input.replace(/^&\s+/, '').slice(launcher[0].length).trim();
  const parsed = args.match(powerShellOptions);
  if (!parsed) return args ? 'PowerShell ' + args : 'PowerShell';
  const [, option, payload] = parsed;
  if (/^(?:file|f)$/i.test(option)) {
    const script = payload.match(commandToken);
    return script ? leafName(script[1] || script[2] || script[3]) + payload.slice(script[0].length) : payload;
  }
  let title = unquote(payload);
  if (/^(?:encodedcommand|ec|e)$/i.test(option)) {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(title)) return 'Script PowerShell encodé';
    title = Buffer.from(title, 'base64').toString('utf16le');
  }
  return title.replace(consoleEncoding, '').trim() || 'Script PowerShell';
}

function commandDescription(item) {
  const title = commandTitle(item.command);
  const actions = item.commandActions || [];
  if (actions.length !== 1) return {title};
  const [action] = actions;
  if (action.type === 'read') return {label: 'Lecture', title: leafName(action.name || action.path) || title};
  if (action.type === 'listFiles') return {label: 'Liste des fichiers', title: leafName(action.path) || title};
  if (action.type === 'search') return {label: 'Recherche locale', title: action.query || leafName(action.path) || title};
  return {title};
}

function publishLocalImage(session, path) {
  if (typeof path === 'string' && isAbsolute(path)) session.mediaPaths.add(resolve(path));
}

function displayItem(item, session, root) {
  const {id, type, status} = item;
  const base = {id, type, status};
  switch (type) {
    case 'userMessage': {
      const text = [];
      const media = [];
      for (const part of item.content || []) {
        const attachment = attachmentReference(part, root, session.thread.id);
        if (attachment) {
          media.push(attachment);
          if (part.type === 'localImage') publishLocalImage(session, part.path);
        } else if (part.type === 'text') text.push(part.text);
        else if (!['audio', 'localAudio'].includes(part.type)) text.push('[Pièce jointe]');
      }
      return {...base, text: text.join('\n'), media};
    }
    case 'agentMessage':
    case 'plan':
      return {...base, text: item.text || ''};
    case 'reasoning':
      return {...base, summary: item.summary || []};
    case 'commandExecution':
      return {...base, ...commandDescription(item), command: item.command, output: item.aggregatedOutput, exitCode: item.exitCode};
    case 'fileChange':
      return {...base, paths: item.changes?.map(change => change.path)};
    case 'webSearch':
      return {...base, title: item.query || item.action?.query || item.action?.url};
    case 'mcpToolCall':
    case 'dynamicToolCall':
    case 'collabAgentToolCall':
      return {...base, title: [item.server, item.tool].filter(Boolean).join(' · ')};
    case 'imageView':
      publishLocalImage(session, item.path);
      return {...base, media: item.path ? [{kind: 'image', source: item.path, name: 'Image consultée'}] : []};
    case 'imageGeneration': {
      const source = item.savedPath || (typeof item.result === 'string' && item.result.startsWith('data:image/') ? item.result : null);
      publishLocalImage(session, item.savedPath);
      return {...base, media: source ? [{kind: 'image', source, name: 'Image générée'}] : []};
    }
    case 'contextCompaction':
    case 'enteredReviewMode':
    case 'exitedReviewMode':
      return base;
    default:
      return null;
  }
}

export class Sessions {
  loaded = new Map();
  released = new Map();
  #opening = new Map();
  #previews = new Map();
  #releasing = new Map();

  constructor(codex, cwd, mediaRoot) {
    this.codex = codex;
    this.mediaRoot = mediaRoot;
    this.catalog = new Catalog(codex, cwd, this.loaded, this.released);
    codex.on('message', message => this.#receive(message));
    codex.on('disconnect', () => {
      for (const session of this.loaded.values()) {
        this.#publish(session, {kind: 'disconnect'});
        for (const stream of session.streams) stream.end();
      }
      this.loaded.clear();
      this.#previews.clear();
    });
  }

  async open(id, projectKey, provider) {
    if (!id) return this.#open(undefined, await this.catalog.project(projectKey), provider);
    if (this.#releasing.has(id)) throw new Error('La session est en cours de libération.');
    if (!this.loaded.has(id) && !this.#opening.has(id)) {
      this.#opening.set(id, {events: []});
      this.#opening.get(id).promise = this.#open(id, undefined, provider).finally(() => this.#opening.delete(id));
    }
    const session = this.loaded.get(id) || await this.#opening.get(id).promise;
    if (provider && session.modelProvider && session.modelProvider !== provider) {
      throw new Error('Cette session utilise déjà le fournisseur ' + session.modelProvider + '.');
    }
    return session;
  }

  async #open(id, project, provider) {
    await this.codex.ready();
    const providerOption = provider ? {modelProvider: provider} : {};
    const result = await (id
      ? this.codex.call('thread/resume', {threadId: id, ...providerOption})
      : this.codex.call('thread/start', {cwd: project.cwd, projectId: project.id, ...providerOption})).catch(error => {
      if (String(error.message).includes('already has an active writer')) {
        throw Object.assign(new Error('Cette session est ouverte dans un autre processus Codex.'), {writerLocked: true});
      }
      throw error;
    });
    const {thread} = result;
    const modelProvider = result.modelProvider || thread.modelProvider;
    if (provider && modelProvider && modelProvider !== provider) {
      throw new Error('Codex a ouvert la session avec le fournisseur ' + modelProvider + '.');
    }
    const session = this.#fromThread(thread, modelProvider, result);
    this.loaded.set(thread.id, session);
    this.released.delete(thread.id);
    this.#previews.delete(thread.id);
    if (id) {
      for (const message of this.#opening.get(id).events) this.#receive(message);
    }
    await Promise.all([
      this.#refreshQueue(session).catch(() => {}),
      this.codex.call('thread/settings/update', {threadId: thread.id, summary: 'concise'}).catch(() => {})
    ]);
    return session;
  }

  #fromThread(thread, modelProvider, result = {}) {
    const session = {
      thread: this.catalog.describe({...thread, modelProvider}), projectId: thread.projectId,
      turns: new Map(), requests: new Map(), streams: new Set(), mediaPaths: new Set(),
      modelProvider, settings: {model: result.model || thread.model, effort: result.reasoningEffort || thread.reasoningEffort},
      active: null, starting: false, issue: null, queue: [], queueDirty: false, queueRead: null, operations: 0
    };
    for (const turn of thread.turns || []) this.#turn(session, turn);
    return session;
  }

  async preview(id, provider) {
    const {thread} = await this.codex.call('thread/read', {threadId: id, includeTurns: true});
    if (provider && thread.modelProvider && thread.modelProvider !== provider) {
      throw new Error('Cette session utilise le fournisseur ' + thread.modelProvider + '.');
    }
    const session = this.#fromThread(thread, thread.modelProvider);
    session.active = null;
    this.#previews.delete(id);
    this.#previews.set(id, session);
    if (this.#previews.size > 16) this.#previews.delete(this.#previews.keys().next().value);
    return this.snapshot(session);
  }

  mediaSession(id) {
    return this.loaded.get(id) || this.#previews.get(id);
  }

  release(id) {
    if (this.#releasing.has(id)) return this.#releasing.get(id);
    if (this.#opening.has(id)) throw new Error('La session est en cours d’ouverture. Réessaie dans un instant.');
    const session = this.loaded.get(id);
    if (!session) return {status: this.released.get(id) || 'notOwned'};
    session.releasing = true;
    const release = this.#release(session).finally(() => {
      session.releasing = false;
      this.#releasing.delete(id);
    });
    this.#releasing.set(id, release);
    return release;
  }

  async #release(session) {
    const id = session.thread.id;
    const isBusy = () => session.starting || session.active || session.requests.size || session.operations || session.queue.length;
    const busy = () => new Error('Attends la fin du travail et de la file d’attente avant de libérer cette session.');
    if (isBusy()) throw busy();
    await this.#refreshQueue(session).catch(() => {});
    const {thread} = await this.codex.call('thread/read', {threadId: id});
    if (isBusy() || thread.status?.type === 'active') throw busy();

    this.released.set(id, 'releasePending');
    try {
      const {status} = await this.codex.call('thread/unsubscribe', {threadId: id});
      if (!['unsubscribed', 'notSubscribed', 'notLoaded'].includes(status)) {
        throw new Error('Codex n’a pas confirmé la libération de la session.');
      }
      if (status === 'notLoaded') this.released.set(id, 'released');
    } catch (error) {
      this.released.delete(id);
      throw error;
    }
    if (this.released.size > 256) this.released.delete(this.released.keys().next().value);
    this.loaded.delete(id);
    this.#publish(session, {kind: 'released'});
    for (const stream of session.streams) stream.end();
    return {status: this.released.get(id)};
  }

  snapshot(session) {
    return {
      kind: 'snapshot', thread: session.thread, active: session.active, issue: session.issue,
      turns: [...session.turns.values()].map(turn => ({
        ...turn, items: [...turn.items.values()]
      })),
      requests: [...session.requests.values()].map(({view}) => view),
      queue: this.#visibleQueue(session), settings: session.settings
    };
  }

  async start(session, prompt, attachments = [], options) {
    const input = await makeInput(this.mediaRoot, session.thread.id, prompt, attachments, options);
    if (session.starting || session.active) {
      await this.codex.call('thread/queue/add', {
        threadId: session.thread.id, input, clientUserMessageId: randomUUID()
      });
      await this.#refreshQueue(session).catch(() => {});
      return;
    }
    session.starting = true;
    session.issue = null;
    this.#publish(session, {kind: 'issue', issue: null});
    try {
      const {turn} = await this.codex.call('turn/start', {
        threadId: session.thread.id, input, clientUserMessageId: randomUUID(), summary: 'concise'
      });
      if (!session.turns.has(turn.id)) this.#publishTurn(session, turn);
    } finally {
      session.starting = false;
    }
  }

  async models(session) {
    const choices = [];
    let cursor = null;
    do {
      const {data, nextCursor} = await this.codex.call('model/list', {
        limit: 50, cursor, includeHidden: false, modelProvider: session.modelProvider
      });
      for (const model of data) {
        choices.push({
          id: model.model, name: model.displayName, defaultEffort: model.defaultReasoningEffort,
          inputModalities: model.inputModalities, isDefault: model.isDefault,
          efforts: model.supportedReasoningEfforts.map(option => option.reasoningEffort)
        });
      }
      cursor = nextCursor;
    } while (cursor);
    return choices;
  }

  async setModel(session, model, effort) {
    const choice = (await this.models(session)).find(entry => entry.id === model);
    if (!choice || (effort && !choice.efforts.includes(effort))) throw new Error('Ce modèle ou cet effort est indisponible.');
    const selected = effort || choice.defaultEffort;
    await this.codex.call('thread/settings/update', {
      threadId: session.thread.id, model, effort: selected, summary: 'concise'
    });
    this.#settings(session, {model, effort: selected});
  }

  #settings(session, settings) {
    session.settings = settings;
    this.#publish(session, {kind: 'settings', settings});
  }

  async interrupt(session) {
    if (session.active) {
      await this.codex.call('turn/interrupt', {threadId: session.thread.id, turnId: session.active});
    }
  }

  async changeQueue(session, action, queuedSubmissionId, prompt) {
    const threadId = session.thread.id;
    const params = {threadId, queuedSubmissionId};
    const queued = session.queue.find(item => item.id === queuedSubmissionId);
    if (!queued) throw new Error('Ce message a déjà quitté la file.');
    try {
      if (action === 'update') {
        const attachments = queued.input.filter(part => part.type !== 'text' || attachmentReference(part, this.mediaRoot, threadId));
        await this.codex.call('thread/queue/update', {...params, input: [textInput(prompt), ...attachments]});
      } else if (action === 'delete') {
        const {deleted} = await this.codex.call('thread/queue/delete', params);
        if (!deleted) throw new Error('Ce message a déjà quitté la file.');
      } else if (!session.active) {
        const {turn} = await this.codex.call('thread/queue/start', params);
        if (!session.turns.has(turn.id)) this.#publishTurn(session, turn);
      } else {
        const expectedTurnId = session.active;
        const {input, clientUserMessageId, responsesapiClientMetadata} = queued;
        const {deleted} = await this.codex.call('thread/queue/delete', params);
        if (!deleted) throw new Error('Ce message a déjà quitté la file.');
        try {
          await this.codex.call('turn/steer', {
            threadId, expectedTurnId, input, clientUserMessageId, responsesapiClientMetadata
          });
        } catch (error) {
          if (!error.rpc) throw new Error('Envoi immédiat non confirmé. Vérifie la conversation avant de renvoyer le message.');
          await this.codex.call('thread/queue/add', {threadId, input, clientUserMessageId, responsesapiClientMetadata});
          throw new Error('Codex a changé de tour. Le message a été remis dans la file.');
        }
      }
    } finally {
      await this.#refreshQueue(session).catch(() => {});
    }
  }

  #visibleQueue(session) {
    return session.queue.map(({id, input}) => {
      const message = input.filter(part => part.type === 'text' && !attachmentReference(part, this.mediaRoot, session.thread.id));
      const text = message.map(part => part.text).join('\n');
      return {id, editable: Boolean(text), text, attachments: input.length - message.length};
    });
  }

  #refreshQueue(session) {
    session.queueDirty = true;
    session.queueRead ??= this.#readQueue(session).finally(() => { session.queueRead = null; });
    return session.queueRead;
  }

  async #readQueue(session) {
    while (session.queueDirty) {
      session.queueDirty = false;
      const queue = [];
      let cursor = null;
      do {
        const page = await this.codex.call('thread/queue/list', {threadId: session.thread.id, cursor, limit: 50});
        queue.push(...page.data);
        cursor = page.nextCursor;
      } while (cursor);
      session.queue = queue;
      this.#publish(session, {kind: 'queue', queue: this.#visibleQueue(session)});
    }
  }

  answer(session, key, answer) {
    const request = session.requests.get(key);
    if (!request) throw new Error('Cette demande a déjà été traitée.');
    let result;
    if (request.view.type === 'questions') {
      const answers = Object.create(null);
      for (const question of request.view.questions) {
        const value = answer?.[question.id];
        if (typeof value !== 'string' || !value.trim() || value.length > 8000) {
          throw new Error('Réponds à chaque question.');
        }
        answers[question.id] = {answers: [value.trim()]};
      }
      result = {answers};
    } else {
      if (!request.view.decisions.includes(answer)) throw new Error('Décision indisponible.');
      result = {decision: answer};
    }
    this.codex.write({id: request.id, result});
    this.#clearRequest(session, key);
  }

  #publish(session, event) {
    const frame = 'data: ' + JSON.stringify(event) + '\n\n';
    for (const stream of session.streams) {
      if (stream.writableLength > 1_000_000) stream.destroy();
      else stream.write(frame);
    }
  }

  #turn(session, incoming) {
    const turn = session.turns.get(incoming.id) || {id: incoming.id, items: new Map()};
    turn.status = incoming.status;
    turn.error = incoming.error?.message;
    for (const item of incoming.items || []) this.#setItem(session, turn, item);
    session.turns.set(turn.id, turn);
    if (turn.status === 'inProgress') session.active = turn.id;
    else if (session.active === turn.id) session.active = null;
    return turn;
  }

  #publishTurn(session, incoming) {
    const turn = this.#turn(session, incoming);
    if (turn.status === 'inProgress') session.thread.updatedAt = Math.floor(Date.now() / 1000);
    this.#publish(session, {kind: 'turn', turn: {...turn, items: [...turn.items.values()]}, active: session.active});
  }

  #setItem(session, turn, raw) {
    const item = displayItem(raw, session, this.mediaRoot);
    if (!item) return null;
    const previous = turn.items.get(item.id);
    if (item.type === 'commandExecution' && item.output == null) item.output = previous?.output;
    if (item.type === 'reasoning' && !item.summary.length && previous?.summary.length) item.summary = previous.summary;
    turn.items.set(item.id, item);
    if (item.type === 'userMessage' && item.text && session.thread.title === 'Nouvelle session') {
      session.thread.title = item.text.slice(0, 100);
    }
    return item;
  }

  #clearRequest(session, key) {
    if (session.requests.delete(key)) this.#publish(session, {kind: 'resolved', key});
  }

  #request(session, {method, params, id}) {
    const key = JSON.stringify(id);
    let view;
    if (method === commandApproval || method === fileApproval) {
      const item = session.turns.get(params.turnId)?.items.get(params.itemId);
      const defaults = ['accept', 'decline', 'cancel'];
      let decisions = (params.availableDecisions || defaults).filter(value => defaults.includes(value));
      if (!decisions.length) decisions = ['cancel'];
      view = {key, type: 'approval', turnId: params.turnId, decisions,
        title: params.networkApprovalContext ? 'Accès réseau' : method === commandApproval ? 'Exécuter une commande' : 'Modifier des fichiers',
        detail: params.networkApprovalContext
          ? [params.networkApprovalContext.protocol, params.networkApprovalContext.host].filter(Boolean).join(' · ')
          : params.command || item?.command || item?.paths?.join('\n') || params.grantRoot,
        reason: params.reason};
    } else if (method === userInput) {
      view = {key, type: 'questions', turnId: params.turnId, questions: params.questions};
    } else {
      this.codex.write({id, error: {code: -32601, message: 'Demande non prise en charge sur ce client.'}});
      return;
    }
    session.requests.set(key, {id, view});
    this.#publish(session, {kind: 'request', request: view});
  }

  #receive(message) {
    const {method, params = {}, id} = message;
    if (method === 'thread/closed' && this.released.has(params.threadId)) {
      this.released.set(params.threadId, 'released');
    }
    const session = this.loaded.get(params.threadId);
    if (!session) {
      const opening = this.#opening.get(params.threadId);
      if (opening) opening.events.push(message);
      else if (id !== undefined) this.codex.write({id, error: {code: -32601, message: 'Session non ouverte.'}});
      return;
    }
    if (id !== undefined) return this.#request(session, message);
    if (method === 'thread/settings/updated') {
      const {model, effort} = params.threadSettings;
      return this.#settings(session, {model, effort});
    }
    if (method === 'thread/queue/changed') {
      void this.#refreshQueue(session).catch(() => {});
      return;
    }
    if (method === 'turn/started' || method === 'turn/completed') {
      if (method === 'turn/completed') {
        session.issue = null;
        this.#publish(session, {kind: 'issue', issue: null});
        for (const [key, {view}] of session.requests) {
          if (view.turnId === params.turn.id) this.#clearRequest(session, key);
        }
      }
      return this.#publishTurn(session, params.turn);
    }
    if (method === 'serverRequest/resolved') return this.#clearRequest(session, JSON.stringify(params.requestId));
    if (method === 'error') {
      session.issue = params.error?.message;
      return this.#publish(session, {kind: 'issue', issue: session.issue});
    }
    const turn = session.turns.get(params.turnId);
    if (!turn) return;
    if (method === 'item/started' || method === 'item/completed') {
      const item = this.#setItem(session, turn, params.item);
      if (item) this.#publish(session, {kind: 'item', turnId: turn.id, item, thread: session.thread});
      return;
    }
    const item = turn.items.get(params.itemId);
    if (!item || typeof params.delta !== 'string') return;
    const {delta} = params;
    const summaryIndex = params.summaryIndex ?? 0;
    let field;
    switch (method) {
      case 'item/agentMessage/delta':
      case 'item/plan/delta':
        field = 'text';
        break;
      case 'item/commandExecution/outputDelta':
        field = 'output';
        break;
      case 'item/reasoning/summaryTextDelta':
        field = 'summary';
        break;
      default:
        return;
    }
    appendDelta(item, field, delta, summaryIndex);
    this.#publish(session, {kind: 'delta', turnId: turn.id, itemId: item.id, field, delta, summaryIndex});
  }
}

export function appendDelta(item, field, delta, summaryIndex) {
  if (field === 'summary') {
    item.summary ??= [];
    item.summary[summaryIndex] = (item.summary[summaryIndex] || '') + delta;
  } else item[field] = (item[field] || '') + delta;
}
