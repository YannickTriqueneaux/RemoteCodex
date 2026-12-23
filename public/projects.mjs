import {el} from './markdown.mjs';

const pageSize = 8;
const labels = {
  running: 'En cours',
  idle: 'Au repos',
  error: 'En erreur',
  releasePending: 'Libération en cours',
  released: 'Libérée',
  unknown: 'État indisponible',
  checking: 'Vérification…'
};
const dateFormat = new Intl.DateTimeFormat('fr', {dateStyle: 'medium'});

export class ProjectMenu {
  #groups = new Map();
  #projects = [];
  #initial = true;
  #active = false;
  #loading;
  #checking = false;
  #interval;
  #scrollTimer;
  #chooser;

  constructor(root, {api, icon, open, connection, provider}) {
    this.root = root;
    this.api = api;
    this.icon = icon;
    this.open = open;
    this.connection = connection;
    this.provider = provider;
    this.list = root.querySelector('#project-list');
    this.message = root.querySelector('#project-message');
    this.notification = root.querySelector('#project-notice');
    this.alert = root.querySelector('#project-error');
    this.retry = root.querySelector('#project-retry');
    this.retry.onclick = () => void this.refresh();
    this.root.addEventListener('scroll', () => {
      clearTimeout(this.#scrollTimer);
      this.#scrollTimer = setTimeout(() => void this.#checkStatuses(), 120);
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && this.#active) void this.refresh();
    });
  }

  async show() {
    this.#active = true;
    this.clearError();
    this.#interval ??= setInterval(() => void this.refresh(), 8000);
    await this.refresh();
  }

  hide() {
    this.#active = false;
    clearInterval(this.#interval);
    clearTimeout(this.#scrollTimer);
    this.#interval = null;
    this.#chooser?.close();
  }

  clearError() {
    this.alert.textContent = '';
    this.alert.hidden = this.retry.hidden = true;
  }

  notice(message) {
    this.notification.textContent = message || '';
    this.notification.hidden = !message;
  }

  error(message, retry = false) {
    this.alert.textContent = message;
    this.alert.hidden = false;
    this.retry.hidden = !retry;
    if (this.#initial) this.message.hidden = true;
  }

  refresh() {
    if (document.hidden || !this.#active) return;
    this.#loading ??= this.#refresh().finally(() => { this.#loading = undefined; });
    return this.#loading;
  }

  async #refresh() {
    if (this.#initial) {
      this.message.textContent = 'Chargement des projets…';
      this.message.hidden = false;
    }
    try {
      const {projects} = await this.api('projects');
      if (!this.#active) return;
      this.#initial = false;
      this.#projects = projects;
      this.connection(true);
      if (!this.retry.hidden) this.clearError();
      this.message.hidden = true;
      this.#draw();
      void this.#checkStatuses();
    } catch (error) {
      if (!this.#active) return;
      this.connection(false);
      this.error(error.message, true);
    }
  }

  async choose() {
    if (!this.#projects.length) await this.refresh();
    if (!this.#active || this.#chooser?.open) return;
    const dialog = el('dialog', 'project-picker');
    const heading = el('h2', '', 'Projets');
    heading.id = 'choose-project-title';
    dialog.setAttribute('aria-labelledby', heading.id);
    const add = el('button', 'project-choice');
    add.append(this.icon('plus'), el('strong', '', 'Ajouter un projet'));
    add.onclick = () => this.#chooseFolder(dialog);
    dialog.append(heading, add);
    if (this.#projects.length) dialog.append(el('p', 'muted', 'Démarrer une session dans un projet existant'));
    for (const project of this.#projects) {
      const choice = el('button', 'project-choice');
      const label = el('span', 'project-identity');
      label.append(el('strong', '', project.name), el('small', '', project.cwd));
      choice.append(this.icon('folder'), label);
      choice.onclick = () => {
        dialog.close();
        void this.#launch(null, project.key);
      };
      dialog.append(choice);
    }
    const cancel = el('button', 'secondary', 'Annuler');
    cancel.onclick = () => dialog.close();
    dialog.append(cancel);
    dialog.addEventListener('close', () => {
      dialog.remove();
      this.#chooser = undefined;
    }, {once: true});
    this.root.append(dialog);
    this.#chooser = dialog;
    dialog.showModal();
  }

  #chooseFolder(dialog) {
    const heading = el('h2', '', 'Ajouter un projet');
    heading.id = 'choose-project-title';
    const form = el('form', 'project-folder-form');
    const label = el('label', '', 'Dossier sur le PC');
    const input = el('input');
    input.type = 'text';
    input.autocomplete = 'off';
    input.setAttribute('autocapitalize', 'none');
    input.spellcheck = false;
    input.required = true;
    label.append(input);

    const navigation = el('div', 'project-folder-actions');
    const browse = el('button', 'secondary', 'Ouvrir le chemin');
    browse.type = 'button';
    const up = el('button', 'secondary', 'Remonter');
    up.type = 'button';
    up.hidden = true;
    navigation.append(browse, up);
    const status = el('p', 'muted');
    status.setAttribute('role', 'status');
    const folders = el('div', 'project-folders');
    const newFolderLabel = el('label', '', 'Nom du nouveau dossier (facultatif)');
    const newFolder = el('input');
    newFolder.type = 'text';
    newFolder.autocomplete = 'off';
    newFolder.maxLength = 255;
    newFolder.spellcheck = false;
    newFolderLabel.append(newFolder);
    const actions = el('div', 'project-folder-actions');
    const cancel = el('button', 'secondary', 'Annuler');
    cancel.type = 'button';
    cancel.onclick = () => dialog.close();
    const save = el('button', 'primary', 'Ajouter le projet');
    newFolder.oninput = () => {
      save.textContent = newFolder.value.trim() ? 'Créer le dossier et le projet' : 'Ajouter le projet';
    };
    actions.append(cancel, save);
    form.append(label, navigation, folders, newFolderLabel, status, actions);
    dialog.replaceChildren(heading, form);

    const busy = value => {
      folders.inert = value;
      input.readOnly = value;
      newFolder.readOnly = value;
      for (const button of [browse, up, save]) button.disabled = value;
    };
    const load = async path => {
      busy(true);
      status.textContent = 'Chargement des dossiers…';
      try {
        const route = path === undefined ? 'project-folders' : 'project-folders?' + new URLSearchParams({path});
        const result = await this.api(route);
        if (!dialog.open) return;
        input.value = result.path;
        up.hidden = result.parent === null;
        up.onclick = () => void load(result.parent);
        folders.replaceChildren(...result.folders.map(folder => {
          const button = el('button', 'project-choice');
          button.type = 'button';
          button.append(this.icon('folder'), el('span', '', folder.name));
          button.onclick = () => void load(folder.path);
          return button;
        }));
        folders.scrollTop = 0;
        status.textContent = result.folders.length ? '' : 'Aucun sous-dossier.';
      } catch (error) {
        status.textContent = error.message;
      } finally {
        busy(false);
      }
    };
    browse.onclick = () => void load(input.value.trim());
    form.onsubmit = async event => {
      event.preventDefault();
      const path = input.value.trim();
      if (save.disabled || !path) return;
      const folderName = newFolder.value.trim();
      busy(true);
      status.textContent = folderName ? 'Création du dossier et ajout du projet…' : 'Ajout du projet…';
      try {
        await this.api('projects', {path, folderName: folderName || undefined});
        if (dialog.open) dialog.close();
        await this.#loading;
        await this.refresh();
      } catch (error) {
        status.textContent = error.message;
      } finally {
        busy(false);
      }
    };
    void load();
  }

  async #launch(id, projectKey) {
    this.clearError();
    this.notice('');
    try { await this.open(id, projectKey); }
    catch (error) {
      this.error(error.message);
      this.root.scrollTo({top: 0});
    }
  }

  #group(project) {
    const section = el('section', 'project');
    const header = el('div', 'project-header');
    const title = el('h2');
    const toggle = el('button', 'project-toggle');
    const name = el('strong');
    const path = el('small');
    const identity = el('span', 'project-identity');
    identity.append(name, path);
    const caret = this.icon('chevron');
    toggle.append(this.icon('folder'), identity, caret);
    title.append(toggle);
    const add = el('button', 'icon-button project-new');
    add.append(this.icon('plus'));
    add.onclick = () => void this.#launch(null, project.key);
    header.append(title, add);
    const content = el('div', 'project-content');
    const body = el('div', 'project-threads');
    const empty = el('p', 'project-empty', 'Aucune session pour ce projet.');
    const more = el('button', 'project-more');
    content.append(body, empty, more);
    section.append(header, content);
    const group = {section, name, path, toggle, add, content, body, empty, more, rows: new Map(), limit: pageSize, opened: true};
    toggle.setAttribute('aria-expanded', 'true');
    toggle.onclick = () => {
      group.opened = !group.opened;
      content.hidden = !group.opened;
      toggle.setAttribute('aria-expanded', String(group.opened));
      if (group.opened) void this.#checkStatuses();
    };
    more.onclick = () => {
      group.limit += pageSize;
      this.#draw();
      void this.#checkStatuses();
    };
    return group;
  }

  #row(thread) {
    const button = el('button', 'thread-button');
    const label = el('span', 'thread-identity');
    const date = el('small');
    const title = el('strong');
    const badge = el('span', 'thread-status');
    label.append(title, date);
    button.append(label, badge);
    let press;
    let suppressClick = false;
    const cancelPress = () => {
      clearTimeout(press?.timer);
      press = undefined;
    };
    const showActions = () => {
      cancelPress();
      suppressClick = true;
      this.#threadActions(thread.id, title.textContent);
    };
    button.addEventListener('pointerdown', event => {
      if (!event.isPrimary || event.button !== 0) return;
      cancelPress();
      suppressClick = false;
      press = {x: event.clientX, y: event.clientY, timer: setTimeout(showActions, 550)};
    });
    button.addEventListener('pointermove', event => {
      if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) cancelPress();
    });
    for (const type of ['pointerup', 'pointercancel', 'pointerleave']) button.addEventListener(type, cancelPress);
    button.addEventListener('contextmenu', event => {
      event.preventDefault();
      showActions();
    });
    button.onclick = () => {
      if (suppressClick) {
        suppressClick = false;
        return;
      }
      void this.#launch(thread.id);
    };
    return {node: button, title, date, badge, updatedAt: undefined, checkedAt: 0};
  }

  #threadActions(id, title) {
    if (!this.#active || this.#chooser?.open) return;
    const dialog = el('dialog', 'project-picker');
    const heading = el('h2', '', title);
    heading.id = 'thread-actions-title';
    dialog.setAttribute('aria-labelledby', heading.id);
    const close = el('button', 'secondary', 'Annuler');
    const release = el('button', 'project-choice', 'Libérer la session');
    close.onclick = () => dialog.close();
    release.onclick = async () => {
      release.disabled = true;
      this.clearError();
      this.notice('');
      try {
        const {status} = await this.api('thread-release', {id});
        dialog.close();
        if (!this.#active) return;
        const message = status === 'released' ? 'Session libérée. Tu peux la reprendre sur le PC.'
          : status === 'releasePending' ? 'CodexRemote a quitté la session. Le badge indique quand Codex libère le verrou.'
          : 'Cette session est déjà libre du côté de CodexRemote.';
        this.notice(message);
        await this.refresh();
      } catch (error) {
        dialog.close();
        if (this.#active) this.error(error.message);
      }
    };
    dialog.append(heading, release, close);
    dialog.addEventListener('close', () => {
      dialog.remove();
      this.#chooser = undefined;
    }, {once: true});
    this.root.append(dialog);
    this.#chooser = dialog;
    dialog.showModal();
  }

  #draw() {
    const projects = this.provider ? this.#projects.map(project => ({
      ...project, threads: project.threads.filter(thread => thread.modelProvider === this.provider)
    })).filter(project => project.registered || project.threads.length) : this.#projects;
    if (this.provider) {
      this.message.textContent = 'Aucune session pour ce fournisseur.';
      this.message.hidden = projects.length > 0;
    }
    const present = new Set();
    projects.forEach((project, index) => {
      present.add(project.key);
      if (!this.#groups.has(project.key)) this.#groups.set(project.key, this.#group(project));
      const group = this.#groups.get(project.key);
      group.name.textContent = project.name;
      group.path.textContent = project.cwd;
      group.add.setAttribute('aria-label', 'Nouvelle session dans ' + project.name);
      group.empty.hidden = project.threads.length > 0;
      const visible = project.threads.slice(0, group.limit);
      const sessionIds = new Set(visible.map(thread => thread.id));
      for (const [id, row] of group.rows) {
        if (!sessionIds.has(id)) {
          row.node.remove();
          group.rows.delete(id);
        }
      }
      visible.forEach((thread, order) => {
        if (!group.rows.has(thread.id)) group.rows.set(thread.id, this.#row(thread));
        const row = group.rows.get(thread.id);
        row.title.textContent = thread.title;
        row.node.title = thread.title;
        row.date.textContent = thread.updatedAt ? dateFormat.format(thread.updatedAt * 1000) : '';
        const changed = row.updatedAt !== thread.updatedAt;
        if (changed || thread.status || row.status === 'running' || !row.status) {
          this.#badge(row, thread.status);
        }
        row.needsCheck = !thread.status && (changed || Date.now() - row.checkedAt > 4000);
        row.updatedAt = thread.updatedAt;
        if (group.body.children[order] !== row.node) group.body.insertBefore(row.node, group.body.children[order] || null);
      });
      const remaining = project.threads.length - visible.length;
      group.more.hidden = !remaining;
      group.more.textContent = remaining === 1 ? 'Afficher 1 autre session' : 'Afficher ' + remaining + ' autres sessions';
      if (this.list.children[index] !== group.section) this.list.insertBefore(group.section, this.list.children[index] || null);
    });
    for (const [key, group] of this.#groups) {
      if (!present.has(key)) {
        group.section.remove();
        this.#groups.delete(key);
      }
    }
  }

  #badge(row, status) {
    row.status = status;
    const state = status || 'checking';
    row.badge.dataset.state = state;
    row.badge.textContent = labels[state];
  }

  async #checkStatuses() {
    if (!this.#active || document.hidden || this.#checking) return;
    const bounds = this.root.getBoundingClientRect();
    const pending = new Map();
    for (const group of this.#groups.values()) {
      if (!group.opened) continue;
      for (const [id, row] of group.rows) {
        if (!row.needsCheck) continue;
        const rect = row.node.getBoundingClientRect();
        if (rect.bottom < bounds.top - 360 || rect.top > bounds.bottom + 360) continue;
        pending.set(id, {row, updatedAt: row.updatedAt});
      }
    }
    const ids = [...pending.keys()];
    if (!ids.length) return;
    this.#checking = true;
    try {
      for (let index = 0; index < ids.length && this.#active; index += 48) {
        const {statuses} = await this.api('thread-status', {ids: ids.slice(index, index + 48)});
        for (const {id, status} of statuses) {
          const {row, updatedAt} = pending.get(id);
          if (row.needsCheck && row.updatedAt === updatedAt) {
            this.#badge(row, status);
            row.needsCheck = false;
            row.checkedAt = Date.now();
          }
        }
      }
    } catch {
      // The next refresh will retry visible sessions.
    } finally {
      this.#checking = false;
    }
  }
}
