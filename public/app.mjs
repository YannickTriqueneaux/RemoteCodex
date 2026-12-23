import {el, markdown, codeBlock} from './markdown.mjs';
import {ProjectMenu} from './projects.mjs';
import {mediaElement} from './media.mjs';
import {openViewer} from './viewer.mjs';
import {VoiceRecorder} from './voice.mjs';

const $ = id => document.getElementById(id);
const chat = $('chat');
const prompt = $('prompt');
const composer = $('composer');
const androidApp = navigator.userAgent.includes('CodexRemoteAndroid/');
const provider = new URLSearchParams(location.search).get('provider') || null;
const icons = {
  back: 'M19 12H5m7-7-7 7 7 7',
  plus: 'M12 5v14M5 12h14',
  screen: 'M3 4h18v13H3zM12 17v3m-5 0h10',
  chevron: 'm9 5 7 7-7 7',
  down: 'm6 9 6 6 6-6',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  send: 'M12 19V5m-6 6 6-6 6 6',
  microphone: 'M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0zM5 11v1a7 7 0 0 0 14 0v-1m-7 8v3m-3 0h6',
  trash: 'M4 7h16m-14 0 1 13h10l1-13M9 7V4h6v3m-5 3v7m4-7v7',
  stop: 'M7 7h10v10H7z',
  terminal: 'M3 5h18v14H3zM7 9l3 3-3 3m6 0h4',
  web: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM2 12h20M12 2c5 5 5 15 0 20-5-5-5-15 0-20',
  file: 'M6 3h8l4 4v14H6zm8 0v5h4M9 12h6m-6 4h6',
  tool: 'M12 3v4m0 10v4M3 12h4m10 0h4M8 8l8 8m0-8-8 8',
  queue: 'M9 6h11M9 12h11M9 18h7M4 6h1m-1 6h1m-1 6h1',
  more: 'M5 12h1m5 0h1m5 0h1'
};
function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const path = document.createElementNS(ns, 'path');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  path.setAttribute('d', icons[name]);
  if (name === 'stop') path.classList.add('solid');
  svg.append(path);
  return svg;
}
for (const [button, name] of Object.entries({back: 'back', new: 'plus', stop: 'stop', send: 'send',
  'voice-start': 'microphone', 'voice-cancel': 'trash', 'voice-send': 'send'})) $(button).append(icon(name));
$('pc-picker').append(icon('down'));
$('pair-pcs').hidden = !androidApp;

let host;
let providers = [];
let thread;
let readOnly = false;
let stream;
let ready = false;
let active = null;
let sending = false;
let opening = false;
let following = true;
let queue = [];
let editing = null;
let menu;
let modelMenu;
let settings = {};
let models = [];
let files = [];
let renderFrame = 0;
const turns = new Map();
const items = new Map();
const live = new Set();
const requests = new Map();
const drafts = new Map();
const attachmentDrafts = new Map();
const effortNames = {none: 'Aucun', minimal: 'Minimal', low: 'Faible', medium: 'Moyen', high: 'Élevé', xhigh: 'Très élevé', ultra: 'Ultra'};

async function api(route, body) {
  const options = body === undefined ? {} : {
    method: 'POST', headers: {'Content-Type': 'application/json', 'X-Codex-Remote': '1'},
    body: JSON.stringify(body)
  };
  const response = await fetch('/codex-remote/api/' + route, options);
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401 && route !== 'login') showLogin();
    throw new Error(data.error);
  }
  return data;
}

function feedback(message) {
  if (!thread) return message ? projects.error(message) : projects.clearError();
  const target = $('error');
  target.textContent = message || '';
  target.hidden = !message;
}

function setReady(value) {
  ready = value;
  $('connection').classList.toggle('online', value);
  $('connection').textContent = value ? 'Connecté' : 'Connexion…';
  renderControls();
}

function showLogin() {
  voice.cancel();
  stream?.close();
  projects.hide();
  $('workspace').hidden = true;
  $('login').hidden = false;
}

async function bootstrap() {
  try {
    host = await api('host');
    document.title = 'Codex à distance · ' + host.name;
    $('login').hidden = true;
    $('workspace').hidden = false;
    void api('providers').then(result => {
      providers = result.providers;
      document.documentElement.dataset.codexProviders = JSON.stringify(providers);
      repointHeader();
    }).catch(() => {});
    void api('relays').then(result => {
      document.documentElement.dataset.codexRelays = JSON.stringify(result.relays);
    }).catch(() => {});
    await showList();
  } catch (error) {
    showLogin();
    $('login-error').textContent = host ? error.message : '';
  }
}

$('pair').onsubmit = async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button');
  button.disabled = true;
  try {
    await api('login', {code: $('code').value});
    $('code').value = '';
    await bootstrap();
  } catch (error) {
    $('login-error').textContent = error.message;
  } finally { button.disabled = false; }
};

function repointHeader() {
  const viewingPc = androidApp && !thread;
  const providerName = providers.find(choice => choice.id === provider)?.name || provider;
  const pcName = [host?.name || 'PC distant', providerName].filter(Boolean).join(' · ');
  $('title').textContent = thread?.title || pcName;
  $('title').hidden = viewingPc;
  $('pc-picker').hidden = !viewingPc;
  $('pc-name').textContent = pcName;
  const folder = thread?.cwd.split(/[\\/]/).filter(Boolean).at(-1);
  $('host').hidden = !thread;
  $('host').replaceChildren(icon('folder'), el('span', '', [folder, pcName].filter(Boolean).join(' · ')));
  $('back').hidden = !thread;
  const action = $('new');
  const viewedThread = Boolean(thread);
  const actionLabel = viewedThread ? 'Voir l’écran du PC' : 'Ajouter un projet ou démarrer une session';
  if (action.getAttribute('aria-label') !== actionLabel) {
    action.setAttribute('aria-label', actionLabel);
    action.replaceChildren(icon(viewedThread ? 'screen' : 'plus'));
  }
}

function saveDraft() {
  if (thread && !editing) drafts.set(thread.id, prompt.value);
  if (thread) attachmentDrafts.set(thread.id, files);
  editing = null;
}

async function showList() {
  voice.cancel();
  saveDraft();
  stream?.close();
  stream = null;
  thread = null;
  readOnly = false;
  chat.hidden = $('footer').hidden = $('jump').hidden = true;
  $('sessions').hidden = false;
  repointHeader();
  await projects.show();
}

async function open(id, projectKey, reconnect = false) {
  if (opening) return;
  opening = $('new').disabled = true;
  $('reopen').disabled = true;
  try {
    const next = await api('open', {id, projectKey, provider, reconnect});
    if (next.released) {
      await showList();
      projects.notice('Cette session a été libérée sur Android.');
      return;
    }
    if (thread?.id !== next.id || next.preview) voice.cancel();
    saveDraft();
    stream?.close();
    thread = next;
    readOnly = Boolean(next.preview);
    $('footer').toggleAttribute('data-readonly', readOnly);
    $('readonly').hidden = !readOnly;
    $('close-codex').hidden = !readOnly || !next.canClose;
    projects.hide();
    $('sessions').hidden = true;
    chat.hidden = $('footer').hidden = false;
    active = null;
    models = [];
    settings = {};
    files = attachmentDrafts.get(next.id) || [];
    renderFiles();
    following = true;
    queue = [];
    requests.clear();
    $('requests').replaceChildren();
    $('error').hidden = $('issue').hidden = $('jump').hidden = true;
    $('transcript').replaceChildren(el('p', 'muted empty', 'Ouverture de la session…'));
    prompt.value = drafts.get(next.id) || '';
    repointHeader();
    setReady(false);
    renderQueue();
    if (readOnly) {
      update(next.preview);
      return;
    }
    const eventParams = new URLSearchParams({id: next.id});
    if (provider) eventParams.set('provider', provider);
    const current = new EventSource('/codex-remote/api/events?' + eventParams);
    stream = current;
    current.onmessage = event => { if (stream === current) update(JSON.parse(event.data)); };
    current.onerror = async () => {
      if (stream !== current) return;
      setReady(false);
      try { await api('host'); } catch { return; }
      if (stream === current && current.readyState === EventSource.CLOSED) {
        setTimeout(() => {
          if (stream === current) void open(next.id, undefined, true).catch(error => feedback(error.message));
        }, 1800);
      }
    };
  } finally { opening = $('new').disabled = $('reopen').disabled = false; }
}

function makeTurn(turn) {
  let view = turns.get(turn.id);
  if (!view) {
    view = {node: el('section', 'turn'), items: el('div'), end: el('p', 'turn-end')};
    view.node.append(view.items, view.end);
    turns.set(turn.id, view);
    $('transcript').append(view.node);
  }
  view.end.textContent = turn.status === 'interrupted' ? 'Interrompu'
    : turn.status === 'failed' ? turn.error || 'La réponse a échoué.' : '';
  view.end.hidden = !view.end.textContent;
  for (const item of turn.items) upsert(turn.id, item);
}

function upsert(turnId, item) {
  const turn = turns.get(turnId);
  if (!turn) return;
  let view = items.get(item.id);
  if (!view) {
    view = {node: el('div', 'item')};
    items.set(item.id, view);
    turn.items.append(view.node);
  }
  view.item = item;
  live.add(view);
  scheduleRender();
}

function update(event) {
  switch (event.kind) {
    case 'snapshot':
      turns.clear();
      items.clear();
      live.clear();
      requests.clear();
      $('transcript').replaceChildren();
      thread = event.thread;
      active = event.active;
      settings = event.settings || {};
      for (const turn of event.turns) makeTurn(turn);
      if (!event.turns.length) $('transcript').append(el('p', 'muted empty', readOnly ? 'Aucun message enregistré.' : 'Envoie un message pour commencer.'));
      for (const request of event.requests) requests.set(request.key, request);
      queue = event.queue;
      showIssue(event.issue);
      repointHeader();
      renderRequests();
      renderQueue();
      setReady(true);
      break;
    case 'turn':
      $('transcript').querySelector('.empty')?.remove();
      active = event.active;
      makeTurn(event.turn);
      renderControls();
      break;
    case 'item':
      upsert(event.turnId, event.item);
      thread = event.thread;
      repointHeader();
      break;
    case 'delta': {
      const view = items.get(event.itemId);
      if (!view) break;
      const {field, delta, summaryIndex} = event;
      if (field === 'summary') view.item.summary[summaryIndex] = (view.item.summary[summaryIndex] || '') + delta;
      else view.item[field] = (view.item[field] || '') + delta;
      live.add(view);
      break;
    }
    case 'queue': queue = event.queue; renderQueue(); break;
    case 'settings': settings = event.settings; renderControls(); break;
    case 'request': requests.set(event.request.key, event.request); renderRequests(); break;
    case 'resolved': requests.delete(event.key); renderRequests(); break;
    case 'issue': showIssue(event.issue); break;
    case 'released':
      void showList().then(() => projects.notice('Cette session a été libérée sur Android.'));
      break;
    case 'disconnect': setReady(false); break;
  }
  scheduleRender();
}

function showIssue(message) {
  $('issue').hidden = !message;
  $('issue').textContent = message || '';
}

function scheduleRender() {
  if (renderFrame) return;
  renderFrame = requestAnimationFrame(() => {
    renderFrame = 0;
    for (const view of live) drawItem(view);
    live.clear();
    if (following) chat.scrollTop = chat.scrollHeight;
  });
}

const itemType = {
  commandExecution: ['terminal', 'Commande'],
  fileChange: ['file', 'Fichiers modifiés'],
  webSearch: ['web', 'Recherche web'],
  mcpToolCall: ['tool', 'Outil'],
  dynamicToolCall: ['tool', 'Outil'],
  collabAgentToolCall: ['tool', 'Agent'],
  contextCompaction: ['tool', 'Contexte condensé'],
  imageView: ['file', 'Image consultée'],
  imageGeneration: ['file', 'Génération d’image'],
  enteredReviewMode: ['tool', 'Début de la revue'],
  exitedReviewMode: ['tool', 'Revue terminée']
};

function drawItem({node, item}) {
  const wasOpen = node.firstElementChild?.open;
  node.className = 'item ' + item.type;
  node.hidden = false;
  node.replaceChildren();
  const context = {id: thread?.id, lan: host?.lan, onLayout: scheduleRender};
  const appendMedia = parent => {
    for (const attachment of item.media || []) {
      const media = mediaElement(attachment.source, attachment.name, context, attachment.kind);
      if (media) parent.append(media);
    }
  };
  if (item.type === 'userMessage') {
    const bubble = el('div', 'bubble');
    if (item.text) bubble.append(el('div', '', item.text));
    appendMedia(bubble);
    node.append(bubble);
    return;
  }
  if (item.type === 'agentMessage' || item.type === 'plan') {
    if (item.type === 'plan') node.append(el('div', 'plan-label', 'Plan'));
    node.append(markdown(item.text, context));
    node.hidden = !item.text;
    return;
  }
  if (item.type === 'reasoning') {
    const summary = item.summary.filter(Boolean).join('\n\n');
    node.hidden = !summary;
    if (!node.hidden) node.append(el('div', 'reasoning-label', 'Réflexion'), markdown(summary, context));
    return;
  }
  const [glyph, label] = itemType[item.type];
  const row = el('div', 'tool-row');
  const name = item.type === 'fileChange' && item.paths?.length
    ? item.paths.length + (item.paths.length === 1 ? ' fichier concerné' : ' fichiers concernés') : item.label || label;
  row.append(icon(glyph), el('span', 'tool-name', name));
  const title = item.type === 'fileChange' && item.paths?.length === 1
    ? item.paths[0].split(/[\\/]/).at(-1) : item.title;
  if (title) row.append(el('span', 'tool-title', title));
  if (item.status === 'inProgress') row.append(el('span', 'spinner'));
  if (['failed', 'declined'].includes(item.status)) row.append(el('span', 'tool-title', item.status === 'failed' ? 'Échec' : 'Refusé'));
  if (item.command || item.paths?.length) {
    const details = el('details', 'tool-details');
    details.open = !!wasOpen;
    const summary = el('summary');
    summary.append(row, el('span', 'chevron', '›'));
    details.append(summary);
    if (item.command) {
      details.append(codeBlock(item.command, 'Commande'));
      if (item.output) details.append(codeBlock(item.output, 'Sortie'));
      if (item.exitCode != null) details.append(el('small', 'muted', 'Code de sortie ' + item.exitCode));
    } else {
      const paths = el('ul', 'paths');
      for (const path of item.paths) paths.append(el('li', '', path));
      details.append(paths);
    }
    node.append(details);
  } else node.append(row);
  appendMedia(node);
}

function renderRequests() {
  const root = $('requests');
  for (const card of [...root.children]) if (!requests.has(card.dataset.key)) card.remove();
  for (const request of requests.values()) {
    if ([...root.children].some(card => card.dataset.key === request.key)) continue;
    const form = el('form', 'request');
    form.dataset.key = request.key;
    form.append(el('strong', '', request.title || 'Codex attend ta réponse'));
    if (request.reason) form.append(el('p', '', request.reason));
    if (request.detail) form.append(el('pre', '', request.detail));
    if (request.type === 'questions') {
      for (const question of request.questions) {
        const label = el('label', '', question.question);
        const field = el('input');
        field.name = question.id;
        field.required = true;
        field.maxLength = 8000;
        if (question.options?.length) {
          const optionGroup = el('div', 'actions');
          for (const option of question.options) {
            const button = el('button', 'secondary', option.label);
            button.type = 'button';
            button.title = option.description || '';
            button.onclick = () => { field.value = option.label; field.focus(); };
            optionGroup.append(button);
          }
          label.append(optionGroup);
        }
        label.append(field);
        form.append(label);
      }
      form.append(el('button', 'primary', 'Répondre'));
    } else {
      const group = el('div', 'actions');
      const labels = {accept: 'Autoriser', decline: 'Refuser', cancel: 'Annuler'};
      for (const decision of request.decisions) {
        const button = el('button', decision === 'accept' ? 'primary' : 'secondary', labels[decision]);
        button.value = decision;
        group.append(button);
      }
      form.append(group);
    }
    form.onsubmit = event => {
      event.preventDefault();
      const answer = request.type === 'questions' ? Object.fromEntries(new FormData(form)) : event.submitter.value;
      void api('answer', {id: thread.id, key: request.key, answer}).catch(error => feedback(error.message));
    };
    root.append(form);
  }
  renderControls();
}

function renderQueue() {
  menu?.close();
  const root = $('queued');
  root.replaceChildren();
  if (editing) {
    const edit = el('div', 'edit-row', 'Modification du message en attente');
    const cancel = el('button', 'secondary', 'Retour');
    cancel.onclick = () => {
      editing = null;
      prompt.value = drafts.get(thread.id) || '';
      renderQueue();
      renderControls();
    };
    edit.append(cancel);
    root.append(edit);
  }
  for (const entry of queue) {
    const row = el('div', 'queue-row');
    const label = entry.text || (entry.attachments === 1 ? '1 pièce jointe' : entry.attachments + ' pièces jointes');
    row.title = label;
    row.append(icon('queue'), el('span', 'queue-text', label));
    const button = el('button', 'icon-button queue-menu');
    button.type = 'button';
    button.setAttribute('aria-label', 'Actions du message en attente');
    button.append(icon('more'));
    button.onclick = () => showQueueMenu(entry);
    row.append(button);
    root.append(row);
  }
}

function showQueueMenu(entry) {
  menu?.close();
  const dialog = el('dialog', 'queue-dialog');
  menu = dialog;
  const heading = el('h2', '', 'Message en attente');
  dialog.append(heading, el('p', 'muted', entry.text || 'Pièce jointe'));
  const actions = [
    ['Modifier le message', 'edit', entry.editable],
    ['Envoyer tout de suite', 'now', true],
    ['Annuler le message', 'delete', true],
    ['Fermer', 'close', true]
  ];
  for (const [label, action, available] of actions) {
    if (!available) continue;
    const button = el('button', 'menu-action ' + action, label);
    button.onclick = () => {
      dialog.close();
      if (action === 'edit') {
        if (!editing) drafts.set(thread.id, prompt.value);
        editing = entry.id;
        prompt.value = entry.text;
        renderQueue();
        renderControls();
        prompt.focus();
      } else if (action !== 'close') {
        void api('queue', {id: thread.id, key: entry.id, action}).catch(error => feedback(error.message));
      }
    };
    dialog.append(button);
  }
  dialog.addEventListener('close', () => {
    dialog.remove();
    if (menu === dialog) menu = null;
  }, {once: true});
  $('app').append(dialog);
  dialog.showModal();
}

function selectFiles(selected) {
  if (!thread || editing || sending || !ready) return;
  const accepted = /\.(?:png|jpe?g|webp|gif|mp4|m4v|webm|pdf|txt|md|csv|json)$/i;
  if (selected.some(file => !accepted.test(file.name) || !file.size)) {
    feedback('Choisis une image, une vidéo, un PDF ou un fichier texte pris en charge.');
    return;
  }
  const total = files.reduce((sum, {file}) => sum + file.size, 0) + selected.reduce((sum, file) => sum + file.size, 0);
  if (files.length + selected.length > 6 || total > 16 * 1024 * 1024) {
    feedback('Ajoute jusqu’à six pièces jointes, pour un maximum de 16 Mo.');
    return;
  }
  for (const file of selected) {
    const preview = /\.(?:png|jpe?g|webp|gif)$/i.test(file.name) ? URL.createObjectURL(file) : null;
    files.push({file, preview});
  }
  feedback('');
  renderFiles();
  renderControls();
}

function renderFiles() {
  const root = $('attachments');
  root.replaceChildren();
  root.hidden = !files.length || Boolean(editing);
  if (root.hidden) return;
  for (const item of files) {
    const card = el('div', 'attachment-card');
    if (item.preview) {
      const image = el('img');
      image.src = item.preview;
      image.alt = '';
      card.append(image);
    } else card.append(icon('file'));
    const name = el('span', '', item.file.name);
    name.title = item.file.name;
    const remove = el('button', 'remove-attachment', '×');
    remove.type = 'button';
    remove.setAttribute('aria-label', 'Retirer ' + item.file.name);
    remove.onclick = () => {
      if (item.preview) URL.revokeObjectURL(item.preview);
      files = files.filter(file => file !== item);
      renderFiles();
      renderControls();
    };
    card.append(name, remove);
    root.append(card);
  }
}

function readAttachment(file) {
  return new Promise((accept, reject) => {
    const reader = new FileReader();
    reader.onload = () => accept({name: file.name, data: reader.result.split(',', 2)[1]});
    reader.onerror = () => reject(new Error('Impossible de lire ' + file.name + '.'));
    reader.readAsDataURL(file);
  });
}

async function showModels() {
  if (!ready || modelMenu || !thread) return;
  const id = thread.id;
  const form = el('form', 'model-form');
  const dialog = el('dialog', 'queue-dialog');
  modelMenu = dialog;
  dialog.append(form);
  dialog.addEventListener('close', () => {
    dialog.remove();
    if (modelMenu === dialog) modelMenu = null;
  }, {once: true});
  const title = el('h2', '', 'Modèle Codex');
  const notice = el('p', 'muted', active ? 'Le choix s’applique au prochain tour.' : '');
  const select = el('select');
  const effort = el('select');
  const modelLabel = el('label', '', 'Modèle');
  const effortLabel = el('label', '', 'Effort de raisonnement');
  modelLabel.append(select);
  effortLabel.append(effort);
  const actions = el('div', 'actions');
  const cancel = el('button', 'secondary', 'Fermer');
  cancel.type = 'button';
  cancel.onclick = () => dialog.close();
  const apply = el('button', 'primary', 'Appliquer');
  apply.disabled = true;
  actions.append(cancel, apply);
  form.append(title, notice, modelLabel, effortLabel, actions);
  $('app').append(dialog);
  prompt.blur();
  dialog.showModal();
  try {
    const data = await api('models?id=' + encodeURIComponent(id));
    if (!dialog.open || thread?.id !== id) return;
    settings = data.settings || settings;
    models = data.models;
    for (const choice of models) {
      const option = el('option', '', choice.name);
      option.value = choice.id;
      select.append(option);
    }
    if (models.some(choice => choice.id === settings.model)) select.value = settings.model;
    const fillEffort = () => {
      const choice = models.find(entry => entry.id === select.value);
      if (!choice) return;
      effort.replaceChildren();
      for (const level of choice.efforts) {
        const option = el('option', '', effortNames[level] || level);
        option.value = level;
        effort.append(option);
      }
      effort.value = choice.id === settings.model && choice.efforts.includes(settings.effort) ? settings.effort : choice.defaultEffort;
      effortLabel.hidden = !choice.efforts.length;
    };
    select.onchange = fillEffort;
    fillEffort();
    apply.disabled = models.length === 0;
    if (apply.disabled) notice.textContent = 'Aucun modèle disponible.';
    renderControls();
  } catch (error) { notice.textContent = error.message; }
  form.onsubmit = async event => {
    event.preventDefault();
    if (apply.disabled || thread?.id !== id) return;
    apply.disabled = true;
    try {
      await api('model', {id, model: select.value, effort: effort.value || null});
      dialog.close();
    } catch (error) {
      notice.textContent = error.message;
      apply.disabled = false;
    }
  };
}

function renderControls() {
  const activity = $('activity');
  const headline = requests.size ? 'En attente de ta réponse' : 'Codex travaille';
  if (active && activity.dataset.state !== headline) {
    activity.dataset.state = headline;
    activity.replaceChildren(el('span', 'spinner'), el('span', '', headline));
  }
  activity.hidden = !active;
  const take = voice.take;
  const hasText = Boolean(prompt.value.trim());
  const hasDraft = hasText || Boolean(!editing && files.length);
  const canWrite = ready && !readOnly;
  $('stop').hidden = Boolean(take) || !active || hasDraft;
  $('stop').disabled = !canWrite;
  $('send').hidden = Boolean(take) || !hasDraft;
  $('send').disabled = !canWrite || sending || !hasDraft;
  $('attach').disabled = !canWrite || Boolean(editing) || sending;
  $('attach').hidden = prompt.hidden = Boolean(take);
  $('voice-start').hidden = Boolean(take) || hasText || Boolean(editing) || readOnly;
  $('voice-start').disabled = !canWrite || sending || !thread;
  $('voice-controls').hidden = !take;
  $('voice-cancel').disabled = take?.phase === 'sending';
  $('voice-send').disabled = !canWrite || !['recording', 'recorded'].includes(take?.phase);
  $('voice-status').textContent = ({requesting: 'Ouverture du micro…', recording: 'Enregistrement',
    stopping: 'Préparation du vocal…', recorded: 'Vocal prêt', sending: 'Envoi du vocal…'})[take?.phase] || '';
  $('model').disabled = !canWrite;
  const model = models.find(choice => choice.id === settings.model)?.name || settings.model?.replace(/^gpt-/i, 'GPT-');
  $('model').textContent = [model, effortNames[settings.effort]].filter(Boolean).join(' · ') || 'Modèle';
  $('attachments').hidden = !files.length || Boolean(editing);
  $('send').setAttribute('aria-label', editing ? 'Enregistrer le message' : active ? 'Mettre le message en attente' : 'Envoyer le message');
  prompt.style.height = 'auto';
  prompt.style.height = Math.min(prompt.scrollHeight, 130) + 'px';
}

composer.onsubmit = async event => {
  event.preventDefault();
  if ($('send').disabled || !thread) return;
  const id = thread.id;
  const changed = editing;
  const text = prompt.value;
  const attachments = changed ? [] : [...files];
  sending = true;
  feedback('');
  renderControls();
  try {
    if (changed) await api('queue', {id, key: changed, action: 'update', prompt: text});
    else {
      const payload = await Promise.all(attachments.map(({file}) => readAttachment(file)));
      await api('send', {id, prompt: text, attachments: payload});
    }
    if (thread?.id === id && prompt.value === text && editing === changed) {
      prompt.value = changed ? drafts.get(id) || '' : '';
      editing = null;
      renderQueue();
    }
    if (attachments.length) {
      for (const item of attachments) if (item.preview) URL.revokeObjectURL(item.preview);
      const remaining = (thread?.id === id ? files : attachmentDrafts.get(id) || []).filter(item => !attachments.includes(item));
      attachmentDrafts.set(id, remaining);
      if (thread?.id === id) {
        files = remaining;
        renderFiles();
      }
    }
    following = true;
  } catch (error) { feedback(error.message); }
  finally { sending = false; renderControls(); scheduleRender(); }
};

const voice = new VoiceRecorder($('voice-meter'), renderControls, feedback);
$('voice-start').onclick = () => {
  if ($('voice-start').disabled || !thread) return;
  feedback('');
  prompt.blur();
  void voice.start(thread.id);
};
$('voice-cancel').onclick = () => { voice.cancel(); feedback(''); };
$('voice-send').onclick = () => {
  if ($('voice-send').disabled) return;
  feedback('');
  void voice.finish(async ({id, blob}) => {
    const {data} = await readAttachment(new File([blob], 'le vocal', {type: blob.type}));
    if (thread?.id !== id || !voice.take) throw new Error('La session a changé.');
    await api('voice', {id, data, mime: blob.type});
    if (thread?.id === id) {
      following = true;
      scheduleRender();
    }
  });
};
document.addEventListener('visibilitychange', () => {
  if (document.hidden && voice.take?.phase === 'recording') voice.cancel();
});
window.addEventListener('pagehide', () => voice.cancel());

$('stop').onclick = () => void api('stop', {id: thread.id}).catch(error => feedback(error.message));
$('attach').append(icon('plus'));
$('attach').onclick = () => $('attachment-picker').click();
$('attachment-picker').onchange = event => {
  selectFiles([...event.target.files]);
  event.target.value = '';
};
$('model').onclick = () => void showModels().catch(error => feedback(error.message));
const projects = new ProjectMenu($('sessions'), {api, icon, open, connection: setReady, provider});
$('new').onclick = () => {
  if (thread) openViewer({kind: 'screen', url: '/codex-remote/api/screen'}, 'Écran du PC · En direct');
  else void projects.choose();
};
$('back').onclick = () => void showList();
$('reopen').onclick = () => {
  if (thread && readOnly) void open(thread.id).catch(error => feedback(error.message));
};
$('close-codex').onclick = async event => {
  if (!thread || !readOnly || opening) return;
  const button = event.currentTarget;
  const id = thread.id;
  button.disabled = true;
  try {
    const plan = await api('codex-close/plan', {id, provider});
    if (thread?.id !== id || !readOnly) return;
    if (plan.unlocked) return await open(id);
    if (!plan.count) {
      feedback('Windows n’a trouvé aucun autre processus Codex qu’il peut fermer dans cette session.');
      return;
    }
    const dialog = el('dialog', 'project-picker');
    const title = el('h2', '', 'Fermer Codex sur le PC ?');
    title.id = 'close-codex-title';
    dialog.setAttribute('aria-labelledby', title.id);
    const description = el('p', '', 'La fermeture de ' + plan.count +
      (plan.count === 1 ? ' processus Codex peut interrompre ses sessions en cours.' : ' processus Codex peut interrompre leurs sessions en cours.'));
    const cancel = el('button', 'secondary', 'Annuler');
    cancel.type = 'button';
    cancel.onclick = () => dialog.close();
    const confirm = el('button', 'secondary danger', 'Fermer et reprendre');
    confirm.type = 'button';
    confirm.onclick = async () => {
      confirm.disabled = cancel.disabled = true;
      try {
        const result = await api('codex-close/confirm', {token: plan.token});
        dialog.close();
        if (thread?.id !== id) return;
        await open(id);
        if (readOnly) feedback(result.failed ? 'Windows n’a pas pu fermer tous les processus Codex.' :
          'La session est encore verrouillée. Réessaie de la reprendre dans un instant.');
      } catch (error) {
        dialog.close();
        if (thread?.id === id) feedback(error.message);
      }
    };
    dialog.append(title, description, cancel, confirm);
    dialog.addEventListener('close', () => dialog.remove(), {once: true});
    $('app').append(dialog);
    dialog.showModal();
    cancel.focus();
  } catch (error) {
    if (thread?.id === id) feedback(error.message);
  } finally {
    button.disabled = false;
  }
};
prompt.oninput = renderControls;
prompt.onpaste = event => {
  const pasted = [...(event.clipboardData?.files || [])];
  if (pasted.length) selectFiles(pasted);
};
prompt.onkeydown = event => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
    event.preventDefault();
    composer.requestSubmit();
  }
};
chat.onscroll = () => {
  following = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 70;
  $('jump').hidden = following || !thread;
};
$('jump').onclick = () => { following = true; scheduleRender(); };

function fitViewport() {
  const viewport = window.visualViewport;
  const app = $('app');
  const previousHeight = chat.clientHeight;
  const previousTop = chat.scrollTop;
  app.style.setProperty('--visible-height', (viewport?.height || window.innerHeight) + 'px');
  app.style.setProperty('--visible-top', (viewport?.offsetTop || 0) + 'px');
  if (!chat.hidden && !following) {
    chat.scrollTop = previousTop + previousHeight - chat.clientHeight;
  }
  scheduleRender();
}
window.visualViewport?.addEventListener('resize', fitViewport);
window.visualViewport?.addEventListener('scroll', fitViewport);
window.addEventListener('resize', fitViewport);
fitViewport();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
void bootstrap();
