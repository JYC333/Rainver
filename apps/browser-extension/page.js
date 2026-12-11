// Runs in the extension's isolated world in the selected top-level document.
export function capturePage(expectedOrigin, limit, sensitiveFieldPattern) {
  if (location.origin !== expectedOrigin || !document.body) return null;

  const excluded = 'script, style, noscript, template, form, input, textarea, select, option, [hidden], [aria-hidden="true"], [inert]';
  const fieldSelector = '[contenteditable], [role="textbox"]';
  const sensitive = new RegExp(sensitiveFieldPattern, 'i');
  const fieldSafety = new WeakMap();
  function readableField(field) {
    if (!fieldSafety.has(field)) {
      const labelledBy = (field.getAttribute('aria-labelledby') || '').split(/\s+/)
        .map(id => document.getElementById(id)?.textContent).join(' ');
      const hints = ['aria-label', 'aria-placeholder', 'placeholder', 'id', 'name', 'title', 'type', 'data-placeholder']
        .map(attr => field.getAttribute(attr)).concat(labelledBy).join(' ');
      const bodyLabel = (field.getAttribute('aria-label') || labelledBy).trim();
      const namedNoteBody = /^(?:note body|note content|笔记正文)$/i.test(bodyLabel) &&
        field.matches('div,span,p,article,section') && (!field.hasAttribute('role') || field.matches('[role="textbox"]')) &&
        (['false', 'plaintext-only'].includes(field.contentEditable) ||
          field.matches('[role="textbox"][aria-readonly="true"]'));
      const ordinaryEditor = field.contentEditable === 'true' || field.contentEditable === 'false' &&
        field.parentElement?.isContentEditable && !field.matches('[role="textbox"]');
      fieldSafety.set(field, (ordinaryEditor || namedNoteBody) && !sensitive.test(hints) &&
        ['', 'off'].includes(field.getAttribute('autocomplete') || '') &&
        getComputedStyle(field).webkitTextSecurity === 'none');
    }
    return fieldSafety.get(field);
  }
  function visible(element) {
    if (!element || element.closest(excluded) ||
        !element.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) return false;
    const enclosingField = element.closest(fieldSelector);
    if (enclosingField && getComputedStyle(element).webkitTextSecurity !== 'none') return false;
    for (let field = enclosingField; field; field = field.parentElement?.closest(fieldSelector)) {
      if (!readableField(field)) return false;
    }
    return true;
  }
  const text = [];
  let size = 0;
  let visited = 0;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let truncated = false;
  while (walker.nextNode()) {
    if (++visited > 5000) { truncated = true; break; }
    const node = walker.currentNode;
    if (!visible(node.parentElement)) continue;
    const value = node.textContent.trim();
    if (!value) continue;
    const remaining = limit - size - (text.length ? 1 : 0);
    if (value.length > remaining) {
      if (remaining > 0) text.push(value.slice(0, remaining).replace(/[\uD800-\uDBFF]$/, ''));
      truncated = true;
      break;
    }
    size += value.length + (text.length ? 1 : 0);
    text.push(value);
  }
  const links = [];
  visited = 0;
  for (const anchor of document.querySelectorAll('a[href]')) {
    if (++visited > 1000 || links.length === 40) break;
    if (!(anchor instanceof HTMLAnchorElement) || anchor.hasAttribute('download') ||
        anchor.closest(fieldSelector) || anchor.querySelector(excluded + ', ' + fieldSelector) || !visible(anchor)) continue;
    if (!URL.canParse(anchor.href, location.href)) continue;
    const href = new URL(anchor.href, location.href);
    if (href.origin !== expectedOrigin || !['https:', 'http:'].includes(href.protocol) ||
        href.username || href.password || href.href.length > 4096) continue;
    const label = (anchor.innerText.trim() || anchor.getAttribute('aria-label')?.trim() || '').slice(0, 180);
    if (label) links.push({ href: href.href, label });
  }
  return { url: location.href, title: document.title.slice(0, 240), text: text.join('\n'), links, truncated };
}

// Cursors can be retried and identify a part of one tab inspection only.
export function pageSnapshot(page, continuation) {
  const parts = [];
  let start = 0;
  do {
    let end = Math.min(start + 12_000, page.text.length);
    if (end < page.text.length && /[\uD800-\uDBFF]/.test(page.text[end - 1])) end--;
    parts.push({ cursor: parts.length ? crypto.randomUUID() : undefined, text: page.text.slice(start, end) });
    start = end;
  } while (continuation && start < page.text.length);
  return { url: page.url, title: page.title, links: page.links, truncated: continuation && page.truncated, parts };
}

export function readSnapshot(snapshot, cursor) {
  const index = snapshot.parts.findIndex(part => part.cursor === cursor);
  if (index < 0) return { status: 'page_changed' };
  const next = snapshot.parts[index + 1];
  return {
    status: 'page',
    page: {
      title: snapshot.title, text: snapshot.parts[index].text,
      links: snapshot.links.map(({ label }, i) => ({ number: i + 1, label })),
      ...(next ? { next_cursor: next.cursor } : snapshot.truncated ? { truncated: true } : {}),
    },
  };
}

export const checkedPageUrl = (value) => {
  try {
    const url = new URL(value);
    if (url.username || url.password || (url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))) return null;
    return url;
  } catch {
    return null;
  }
};
