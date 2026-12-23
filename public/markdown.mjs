import {mediaElement} from './media.mjs';

export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function inline(text, context, depth = 0) {
  const fragment = document.createDocumentFragment();
  if (depth > 8) {
    fragment.append(text);
    return fragment;
  }
  const tokens = /(\x60+)(.+?)\1|(!?)\[([^\]\n]*)\]\(([^)\n]+)\)|\*\*(.+?)\*\*|__(.+?)__|~~(.+?)~~|\*([^*\n]+)\*|_([^_\n]+)_|<(https?:\/\/[^>\s]+)>|\\([\\*_\[\]])|(https?:\/\/[^\s<>)]+[^\s<>).,;!?])/g;
  let cursor = 0;
  for (const match of text.matchAll(tokens)) {
    const [raw, fence, code, image, label, href, bold, otherBold, strike, emphasis, otherEmphasis, url, escaped, bare] = match;
    fragment.append(text.slice(cursor, match.index));
    cursor = match.index + raw.length;
    if (fence) {
      fragment.append(el('code', '', code));
    } else if (href || url || bare) {
      const source = url || bare || href.trim().replace(/^<|>$/g, '');
      const embedded = mediaElement(source, label || '', context, image ? 'image' : undefined);
      if (embedded) {
        fragment.append(embedded);
        continue;
      }
      let target;
      try { target = new URL(source); } catch {}
      if (!image && target && ['https:', 'http:', 'mailto:'].includes(target.protocol)) {
        const link = el('a');
        link.href = target.href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.append(label && label !== source ? inline(label, context, depth + 1) : source);
        fragment.append(link);
      } else fragment.append(label || source);
    } else if (escaped) fragment.append(escaped);
    else {
      const node = el(bold || otherBold ? 'strong' : strike ? 'del' : 'em');
      node.append(inline(bold || otherBold || strike || emphasis || otherEmphasis, context, depth + 1));
      fragment.append(node);
    }
  }
  fragment.append(text.slice(cursor));
  return fragment;
}

export function codeBlock(text, language = '') {
  const block = el('div', 'code-block');
  const head = el('div', 'code-head');
  const copy = el('button', 'copy', 'Copier');
  copy.type = 'button';
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(text);
      copy.textContent = 'Copié';
    } catch {
      copy.textContent = 'Copie indisponible';
    }
  };
  head.append(el('span', '', language || 'Code'), copy);
  const pre = el('pre');
  const code = el('code');
  if (language && !['text', 'txt', 'log'].includes(language)) {
    const pattern = /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(\/\/[^\n]*|#[^\n]*)|\b(const|let|var|function|return|if|else|import|from|export|class|async|await|def|print|true|false|null|None|True|False|for|in|while)\b|\b(\d+(?:\.\d+)?)\b/g;
    let start = 0;
    for (const match of text.matchAll(pattern)) {
      code.append(text.slice(start, match.index));
      code.append(el('span', match[1] ? 'syntax-string' : match[2] ? 'syntax-comment' : match[3] ? 'syntax-keyword' : 'syntax-number', match[0]));
      start = match.index + match[0].length;
    }
    code.append(text.slice(start));
  } else code.textContent = text;
  pre.append(code);
  block.append(head, pre);
  return block;
}

const fencePattern = /^\s{0,3}(\x60{3,}|~{3,})\s*([\w+-]*)/;
const listPattern = /^(\s*)([-+*]|\d+[.)])\s+(.+)/;
const headingPattern = /^\s{0,3}(#{1,6})\s+(.+)/;
const rulePattern = /^\s{0,3}(?:[-*_]\s*){3,}$/;
const tableRule = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const tableCells = line => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/);

export function markdown(source, context, depth = 0) {
  const fragment = document.createDocumentFragment();
  if (!source) return fragment;
  if (depth > 8) {
    fragment.append(el('p', '', source));
    return fragment;
  }
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  let index = 0;
  while (index < lines.length) {
    const line = lines[index++];
    if (!line.trim()) continue;
    const fence = line.match(fencePattern);
    const heading = line.match(headingPattern);
    const list = line.match(listPattern);
    if (fence) {
      const code = [];
      const close = new RegExp('^\\s{0,3}' + fence[1][0] + '{' + fence[1].length + ',}\\s*$');
      while (index < lines.length && !close.test(lines[index])) code.push(lines[index++]);
      if (index < lines.length) index++;
      fragment.append(codeBlock(code.join('\n'), fence[2]));
    } else if (heading) {
      const node = el('h' + Math.min(6, heading[1].length + 1));
      node.append(inline(heading[2].replace(/\s+#+\s*$/, ''), context));
      fragment.append(node);
    } else if (rulePattern.test(line)) {
      fragment.append(el('hr'));
    } else if (/^>\s?/.test(line)) {
      const quote = [line.replace(/^>\s?/, '')];
      while (index < lines.length && /^>/.test(lines[index])) quote.push(lines[index++].replace(/^>\s?/, ''));
      const node = el('blockquote');
      node.append(markdown(quote.join('\n'), context, depth + 1));
      fragment.append(node);
    } else if (list) {
      const ordered = /^\d/.test(list[2]);
      const node = el(ordered ? 'ol' : 'ul');
      if (ordered) node.start = parseInt(list[2], 10);
      let current = list;
      while (current) {
        const item = el('li');
        const task = current[3].match(/^\[([x ])\]\s+(.*)/i);
        if (task) {
          const checkbox = el('input');
          checkbox.type = 'checkbox';
          checkbox.checked = task[1].toLowerCase() === 'x';
          checkbox.disabled = true;
          item.append(checkbox, ' ');
        }
        item.append(inline(task ? task[2] : current[3], context));
        const continuation = [];
        while (index < lines.length && lines[index].trim() && lines[index].match(/^\s*/)[0].length > list[1].length) {
          continuation.push(lines[index++].slice(list[1].length + 2));
        }
        if (continuation.length) item.append(markdown(continuation.join('\n'), context, depth + 1));
        node.append(item);
        const next = lines[index]?.match(listPattern);
        current = next && next[1].length === list[1].length && /^\d/.test(next[2]) === ordered ? next : null;
        if (current) index++;
      }
      fragment.append(node);
    } else if (line.includes('|') && tableRule.test(lines[index] || '')) {
      index++;
      const wrap = el('div', 'table-wrap');
      const table = el('table');
      const header = table.createTHead().insertRow();
      for (const value of tableCells(line)) {
        const cell = el('th');
        cell.append(inline(value.trim(), context));
        header.append(cell);
      }
      const body = table.createTBody();
      while (index < lines.length && lines[index].includes('|')) {
        const row = body.insertRow();
        for (const value of tableCells(lines[index++])) row.insertCell().append(inline(value.trim(), context));
      }
      wrap.append(table);
      fragment.append(wrap);
    } else {
      const paragraph = [line];
      while (index < lines.length && lines[index].trim() && !fencePattern.test(lines[index]) &&
          !headingPattern.test(lines[index]) && !rulePattern.test(lines[index]) &&
          !listPattern.test(lines[index]) && !/^>/.test(lines[index])) paragraph.push(lines[index++]);
      const node = el('p');
      paragraph.forEach((part, number) => {
        if (number) node.append(/ {2}$/.test(paragraph[number - 1]) ? el('br') : ' ');
        node.append(inline(part.trimEnd(), context));
      });
      fragment.append(node);
    }
  }
  return fragment;
}
