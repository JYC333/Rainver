// Chrome serializes injected functions without their module scope. Pass this pattern to both.
export const sensitiveFieldPattern = /passw|secret|credential|凭据|token|api.?key|credit.?card|card.?number|security.?code|one.?time|\botp\b|\bcvv\b|密码|口令|验证码|密钥|卡号/.source;

// Serialized by chrome.scripting into the isolated world of one top-level document.
// Only the opaque handle crosses the relay. DOM references stay in this world.
export function interactWithPage(origin, input, handle, sensitiveFieldPattern) {
  const changed = { status: 'page_changed' };
  const previous = globalThis.rainverPreparedControl;
  previous?.clear();
  // The shared tab may be in the background: hit tests, focus and insertion work in its own document there.
  if (window !== top || location.origin !== origin) return changed;

  const sensitive = new RegExp(sensitiveFieldPattern, 'i');
  const clickRoles = '[role=button],[role=option],[role=link],[role=menuitem],[role=tab],[role=treeitem]';
  const controls = 'button,a,' + clickRoles + ',textarea,input,[contenteditable]';
  const sameOrigin = value => {
    try {
      const url = new URL(value, location.href);
      return url.origin === location.origin && ['http:', 'https:'].includes(url.protocol);
    } catch { return false; }
  };
  // The effective browsing context: an explicit target, else the page's <base target>. Only this tab qualifies.
  const thisTab = (...explicit) => {
    const value = explicit.find(item => item !== null) ?? document.querySelector('base[target]')?.getAttribute('target') ?? '';
    return ['', '_self'].includes(value.trim().toLowerCase());
  };
  // Same-origin links navigate this tab only. Downloads, other windows and other sites stay excluded.
  const ownLink = node => node instanceof HTMLAnchorElement && (!node.hasAttribute('href') ? node.matches('[role=button]')
    : sameOrigin(node.href) && !node.hasAttribute('download') && thisTab(node.getAttribute('target')));
  // Forms with password, file, payment-card or one-time-code fields are never used.
  const guardedForm = form => form?.querySelector(
    'input[type=password],input[type=file],[autocomplete^="cc-"],[autocomplete="one-time-code"]');
  // A form submit button may submit only by GET or POST to this site in this tab. Reset buttons stay excluded.
  const submission = (node, form) => ({
    method: node.hasAttribute('formmethod') ? node.formMethod : form.method,
    action: node.hasAttribute('formaction') ? node.formAction : form.action,
    enctype: node.hasAttribute('formenctype') ? node.formEnctype : form.enctype,
  });
  const ownSubmit = (node, form) => node.type === 'submit' && !guardedForm(form) &&
    ['get', 'post'].includes(submission(node, form).method) && sameOrigin(submission(node, form).action) &&
    thisTab(node.getAttribute('formtarget'), form.getAttribute('target'));
  // Names come only from rendered text outside fields, including text nested inside an editor or other field.
  // Hidden or field text may still mark a control sensitive.
  const fields = 'input,textarea,select,[contenteditable]';
  const shownText = element => element instanceof HTMLElement && !element.closest(fields) && !element.querySelector(fields) &&
    !element.closest('[hidden],[inert],[aria-hidden="true"]') &&
    element.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true }) ? element.innerText : '';
  // An editor's protected widgets: non-editable subtrees inside it, which text never enters or replaces.
  const widgetSelector = '[contenteditable="false" i]';
  // Inside another editor, including in one of its widgets (such as an editable caption in a protected figure).
  const insideEditor = node => {
    for (let up = node.parentElement?.closest('[contenteditable]'); up; up = up.parentElement?.closest('[contenteditable]')) {
      if (up.isContentEditable) return true;
    }
    return node.parentElement?.isContentEditable;
  };
  // Name sources besides labels and rendered names: these mark a control, or an element inside an editor, sensitive.
  const nameSources = element => {
    const referenced = name => (element.getAttribute(name) || '').split(/\s+/).filter(Boolean)
      .map(id => document.getElementById(id)?.textContent).join(' ');
    return [referenced('aria-labelledby'), referenced('aria-describedby'), element.id,
      ...['aria-label', 'title', 'name', 'placeholder', 'aria-placeholder', 'data-placeholder'].map(name => element.getAttribute(name))];
  };
  // An editable region with no name of its own, typically a rich text editor's body, is listed under this fixed name.
  // It carries no page text; `occurrence` tells several apart and `focused` marks the one with focus.
  const unnamedEditor = '(unnamed editor)';
  // A field reached through focus alone may have no name; every other check still applies to it.
  function describe(node, unnamed = false) {
    if (!(node instanceof HTMLElement) || !node.isConnected || node.matches(':disabled') ||
        node.closest('[hidden],[inert],[aria-hidden="true"],[aria-disabled="true"],label[for],fieldset:disabled') ||
        node.parentElement?.closest('a,button,summary') ||
        !node.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) return;
    const editable = node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement ||
      node.isContentEditable;
    // A field is hit-tested at the centre of its part inside the viewport (an editor body can be taller than the
    // viewport), and whatever lies there inside it, such as an editor's paragraph, link or widget, is part of it.
    // A click target is hit-tested at its centre and must be the nearest control there.
    const rect = node.getBoundingClientRect();
    const left = Math.max(rect.left, 0), right = Math.min(rect.right, innerWidth);
    const top = Math.max(rect.top, 0), bottom = Math.min(rect.bottom, innerHeight);
    if (editable && (right <= left || bottom <= top)) return;
    const hit = editable ? document.elementFromPoint((left + right) / 2, (top + bottom) / 2)
      : document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    if (!hit || !node.contains(hit) || (!editable && hit.closest(controls) !== node)) return;
    const form = node.form ?? node.closest('form');
    if (guardedForm(form)) return;

    if (editable) {
      // An editor may hold nested text structure and protected widgets, but no form field.
      if ((node instanceof HTMLInputElement && !['text', 'search'].includes(node.type)) || node.readOnly ||
          (node.isContentEditable && !node.matches('div,span,p,article,section')) ||
          getComputedStyle(node).webkitTextSecurity !== 'none' ||
          node.matches('[aria-readonly=true]') || insideEditor(node) ||
          node.querySelector('input,textarea,select')) return;
    } else {
      // The extension reproduces only a link's or submit button's own default. Controls inside a link, button,
      // summary or label, and popover or command buttons, whose native defaults it does not run, are not offered.
      const submit = node instanceof HTMLButtonElement && form && node.type !== 'button';
      if (!(node instanceof HTMLButtonElement || ownLink(node) || (node.matches('div,span,li') && node.matches(clickRoles))) ||
          node.closest('label,[contenteditable]') || node.querySelector('input,textarea,select,a,[contenteditable]') ||
          node.matches('[popovertarget],[commandfor]') || submit && !ownSubmit(node, form)) return;
    }
    const labels = [...(node.labels ?? [])];
    const referenced = (node.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean)
      .map(id => document.getElementById(id));
    const labelText = labels.map(shownText).find(Boolean) || '';
    // Any hidden, missing or field reference makes aria-labelledby unusable rather than partially shown.
    const labelledBy = referenced.map(shownText).every(Boolean) ? referenced.map(shownText).join(' ') : '';
    const label = (node.getAttribute('aria-label') || labelledBy || labelText || node.getAttribute('placeholder') ||
      node.getAttribute('aria-placeholder') || node.getAttribute('data-placeholder') || node.getAttribute('title') ||
      (!editable && node.innerText) || '').trim().replace(/\s+/g, ' ') || (node.isContentEditable ? unnamedEditor : '');
    const hints = [label, ...labels.map(item => item.textContent), ...nameSources(node)].join(' ');
    if ((!label && !(unnamed && editable)) || label.length > 180 || sensitive.test(hints) ||
        editable && !['', 'off', 'on'].includes(node.getAttribute('autocomplete') ?? '')) return;
    return { kind: editable ? 'insert_text' : 'click', label };
  }

  // Every visible eligible control in document order, or undefined when the page exceeds the scan limit.
  function eligibleControls() {
    const nodes = document.querySelectorAll(controls);
    if (nodes.length > 1000) return;
    const found = [];
    for (const node of nodes) {
      const info = describe(node);
      if (info) found.push({ node, ...info, key: info.kind + '\n' + info.label });
    }
    return found;
  }
  const tooMany = { status: 'too_many_controls' };

  if (input.action === 'list_controls') {
    delete globalThis.rainverDiscovery;
    const found = eligibleControls();
    if (!found) return tooMany;
    // Occurrence numbers belong to this document, address and candidate set only, and a number is
    // usable only if this list actually returned it: never for a unique label or beyond the 60-item cut.
    const groups = new Map();
    for (const { node, key } of found) groups.set(key, [...(groups.get(key) ?? []), node]);
    const listed = new Map();
    globalThis.rainverDiscovery = { href: location.href, groups, listed };
    // The focused control comes first, then editable fields before clickable controls, so neither many fields
    // nor a long menu or toolbar can push it past the 60-item cut. An occurrence is the control's document-order
    // position among its label's candidates, whatever its place in this list.
    const focusedFirst = found.filter(item => item.node === document.activeElement);
    const ordered = [...focusedFirst, ...found.filter(item => item.kind === 'insert_text' && !focusedFirst.includes(item)),
      ...found.filter(item => item.kind === 'click' && !focusedFirst.includes(item))];
    const controlsFound = ordered.slice(0, 60).map(({ node, kind, label, key }) => {
      const focused = node === document.activeElement ? { focused: true } : {};
      if (groups.get(key).length === 1) return { kind, label, ...focused };
      const occurrence = groups.get(key).indexOf(node) + 1;
      listed.set(key, (listed.get(key) ?? new Set()).add(occurrence));
      return { kind, label, occurrence, ...focused };
    });
    return { status: 'controls', controls: controlsFound, ...(found.length > 60 ? { truncated: true } : {}) };
  }

  if (input.action === 'prepare') {
    const found = eligibleControls();
    if (!found) return tooMany;
    const key = input.kind + '\n' + input.label;
    const matches = found.filter(info => info.key === key).map(info => info.node);
    if (input.occurrence !== undefined) {
      // A repeated-label number is valid only while the discovered candidates are still exactly these.
      const discovery = globalThis.rainverDiscovery;
      const bound = discovery?.href === location.href ? discovery.groups.get(key) ?? [] : undefined;
      if (!bound || bound.length !== matches.length || bound.some((node, index) => node !== matches[index])) {
        return { status: 'controls_changed' };
      }
      if (!discovery.listed.get(key)?.has(input.occurrence)) return { status: 'no_match' };
    } else if (matches.length > 1) return { status: 'ambiguous' };
    const match = matches[(input.occurrence ?? 1) - 1];
    if (!match) return { status: 'no_match' };
    return bind(match, input.kind, input.label);
  }

  if (input.action === 'prepare_focused') {
    // The page's own focused field, for example a title field a menu just opened in place, needs no name.
    // It must pass the same visibility, hit, form and sensitivity checks as a listed text target, but it may
    // lack a label or placeholder, as a bare title field often does.
    const node = document.activeElement;
    const info = node && node !== document.body ? describe(node, true) : undefined;
    if (info?.kind !== 'insert_text') return { status: 'no_match' };
    return bind(node, info.kind, info.label);
  }

  function bind(match, kind, label) {
    const clear = () => {
      observer.disconnect();
      clearTimeout(timer);
      delete globalThis.rainverPreparedControl;
    };
    const observer = new MutationObserver(clear);
    observer.observe(document.documentElement, { subtree: true, attributes: true, childList: true, characterData: true });
    const timer = setTimeout(clear, 60_000);
    globalThis.rainverPreparedControl = { node: match, label, kind,
      href: location.href, handle, expires: Date.now() + 60_000, clear };
    return { status: 'prepared', target: handle };
  }

  const expired = { status: 'target_expired' };
  const entering = input.action === 'insert_text_and_enter';
  if (!previous || previous.handle !== handle || handle !== input.target || previous.href !== location.href ||
      previous.expires <= Date.now() || previous.kind !== (entering ? 'insert_text' : input.action)) return expired;
  const node = previous.node;
  const eligible = () => {
    const info = describe(node, previous.label === '');
    return info?.kind === previous.kind && info.label === previous.label;
  };
  if (!eligible()) return expired;
  if (input.action === 'click') {
    if (!clickControl(node, eligible)) return expired;
  } else if (input.action === 'insert_text' || entering) {
    if (typeof input.text !== 'string' || !input.text.length || input.text.length > 4000 ||
        /[\u0000-\u0008\u000b-\u001f\u007f]/u.test(input.text)) return expired;
    // Text is inserted at the caret, and in an editor only where it is itself editable: a caret inside one of its
    // protected widgets (including an editable part nested in one), or inside an element of the editor marked
    // read-only, disabled, hidden, masked, autofill-coded or sensitive by its name sources, is refused, before focus
    // could move it elsewhere. A selection is collapsed to its end first, so nothing already in the editor is replaced,
    // and that final caret is checked again.
    const selection = window.getSelection();
    const caretGuard = widgetSelector + ',[aria-readonly="true" i],[aria-disabled="true" i],[hidden],[inert],[aria-hidden="true" i]';
    const restricted = element => !element.isContentEditable || element.matches(caretGuard) ||
      getComputedStyle(element).webkitTextSecurity !== 'none' ||
      !['', 'off', 'on'].includes((element.getAttribute('autocomplete') ?? '').trim().toLowerCase()) ||
      sensitive.test(nameSources(element).join(' '));
    // Chrome writes at the earliest equivalent position: at the start of a text node or between nodes, text goes into
    // the element of the preceding rendered text in the same block (text typed just after a span joins the span).
    // That element, if editable, is checked as well.
    const flow = element => /^(inline|contents|none)$/.test(getComputedStyle(element).display);
    const blockOf = element => {
      let up = element;
      while (up !== node && flow(up)) up = up.parentElement;
      return up;
    };
    const upstream = (container, offset) => {
      const text = container.nodeType === Node.TEXT_NODE;
      if (text && offset > 0) return;
      const home = blockOf(text ? container.parentElement : container);
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
      let current;
      if (text || offset < container.childNodes.length) {
        walker.currentNode = text ? container : container.childNodes[offset];
        current = walker.previousNode();
      } else {
        for (current = container; current.lastChild; current = current.lastChild);
        walker.currentNode = current;
      }
      for (; current; current = walker.previousNode()) {
        if (current.nodeType === Node.TEXT_NODE) {
          const element = current.parentElement;
          if (!/[^\t\n\f\r ]/.test(current.data) || !element.checkVisibility()) continue;
          return blockOf(element) === home && element.isContentEditable ? element : undefined;
        }
        if (current === node || current.matches('br,hr,img') || !flow(current)) return;
      }
    };
    // Both the caret's own element and the element the text would actually land in are checked, before focus and
    // again once focus and collapsing have settled the caret.
    const protectedCaret = () => {
      const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
      const point = range?.endContainer;
      const at = point?.nodeType === Node.ELEMENT_NODE ? point : point?.parentElement;
      if (!at || !node.contains(at) || !at.isContentEditable) return true;
      return [at, upstream(point, range.endOffset)].filter(Boolean).some(element => {
        for (let up = element; up && up !== node; up = up.parentElement) if (restricted(up)) return true;
        return false;
      });
    };
    if (node.isContentEditable && selection?.rangeCount && node.contains(selection.getRangeAt(0).endContainer) &&
        protectedCaret()) return expired;
    node.focus({ preventScroll: true });
    if (document.activeElement !== node || location.href !== previous.href || !eligible()) return expired;
    if (node.isContentEditable) {
      if (!selection?.rangeCount || !node.contains(selection.anchorNode) || !node.contains(selection.focusNode)) return expired;
      if (!selection.isCollapsed) selection.collapseToEnd();
      if (protectedCaret()) return expired;
    }
    if (!document.execCommand('insertText', false, input.text)) return expired;
    if (entering) {
      // Enter goes only to the field that just received the text, while it is still focused and eligible.
      if (document.activeElement !== node || location.href !== previous.href || !eligible()) return expired;
      pressEnter(node, eligible);
    }
  } else return expired;
  return { status: 'acted' };

  // One Enter as untrusted keydown, keypress and keyup on the field, with the legacy key codes. Page key handlers
  // run, but the browser performs no default: no line break and no implicit form submission. A handler that
  // cancels the key, changes the address, removes the field, moves focus away or leaves the field otherwise
  // ineligible has handled it, and the field receives no further key event.
  function pressEnter(field, eligible) {
    const before = location.href;
    const init = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true, view: window };
    const handled = () => location.href !== before || !field.isConnected || document.activeElement !== field || !eligible();
    if (!field.dispatchEvent(new KeyboardEvent('keydown', init)) || handled()) return;
    if (!field.dispatchEvent(new KeyboardEvent('keypress', { ...init, charCode: 13 })) || handled()) return;
    field.dispatchEvent(new KeyboardEvent('keyup', init));
  }

  // Every click is a plain cancelable `click` Event, not a MouseEvent, after the untrusted press above. Page listeners run as for a click, but
  // only a MouseEvent click has a native activation behavior, so no link, form, summary or popover default can
  // run, whatever listeners change during dispatch. A listener that cancels the click, changes the address or
  // removes the control handled it. Otherwise the extension performs the control's own default itself, from
  // its state after the listeners ran, and only within this site and this tab.
  function clickControl(node, eligible) {
    const before = location.href;
    // A button may submit only the form that owned it before the page listeners ran, so record that owner now.
    const owner = node instanceof HTMLButtonElement ? node.form : null;
    const handled = () => location.href !== before || !node.isConnected;
    // A primary-button press comes first, as from a mouse, for menus and options that open or select on
    // pointerdown or pointerup. Untrusted pointer and mouse events have no native default. As in a browser,
    // a cancelled pointerdown suppresses only the compatibility mouse events, not the click. Each later event
    // goes only to a control that is still eligible: one the press left hidden, disabled, covered or renamed,
    // such as an option that closed its menu on pointerup, was handled and receives nothing further.
    const rect = node.getBoundingClientRect();
    const point = { bubbles: true, cancelable: true, composed: true, view: window, button: 0,
      clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2 };
    const pointer = { ...point, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    let pressed = true;
    const press = [
      () => { pressed = node.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, buttons: 1 })); },
      () => pressed && node.dispatchEvent(new MouseEvent('mousedown', { ...point, buttons: 1 })),
      () => node.dispatchEvent(new PointerEvent('pointerup', pointer)),
      () => pressed && node.dispatchEvent(new MouseEvent('mouseup', point)),
    ];
    for (const step of press) {
      step();
      if (handled() || !eligible()) return true;
    }
    const click = new Event('click', { bubbles: true, cancelable: true, composed: true });
    if (!node.dispatchEvent(click) || handled()) return true;
    if (node instanceof HTMLAnchorElement && node.hasAttribute('href')) {
      if (!ownLink(node)) return false;
      location.assign(node.href);
      return true;
    }
    // A disabled button, or one of type button, has no navigating default.
    if (!(node instanceof HTMLButtonElement) || node.matches(':disabled') || node.type === 'button') return true;
    // A listener that gave the button another form owner, including one where it had none, moved the click.
    if (node.form !== owner) return false;
    const form = owner;
    if (!form) return true;
    if (!ownSubmit(node, form)) return false;
    if (!node.formNoValidate && !form.noValidate && !form.reportValidity()) return true;
    const submit = new SubmitEvent('submit', { bubbles: true, cancelable: true, submitter: node });
    // A synthetic submit event never submits natively. A page handler that cancels it handled the form.
    if (!form.dispatchEvent(submit) || location.href !== before) return true;
    if (node.form !== form || !form.isConnected || !ownSubmit(node, form)) return false;
    // Read the destination before FormData fires the page's formdata handlers.
    const { method, action, enctype } = submission(node, form);
    const entries = [...new FormData(form, node)];
    if (entries.some(([, value]) => typeof value !== 'string')) return false;
    if (method === 'get') {
      const url = new URL(action);
      url.search = new URLSearchParams(entries).toString();
      location.assign(url.href);
      return true;
    }
    // POST through a carrier whose every attribute the extension set. submit() fires no submit event, and its
    // non-composed formdata event stays inside a closed shadow root, so no page handler can retarget the carrier.
    const host = document.createElement('div');
    const carrier = document.createElement('form');
    for (const [name, value] of [['method', 'post'], ['action', action], ['enctype', enctype], ['target', '_self'],
      ['accept-charset', form.getAttribute('accept-charset') || document.characterSet], ['hidden', '']]) {
      carrier.setAttribute(name, value);
    }
    for (const [name, value] of entries) {
      const field = document.createElement('input');
      field.type = 'hidden';
      field.name = name;
      field.value = value;
      carrier.append(field);
    }
    host.hidden = true;
    host.attachShadow({ mode: 'closed' }).append(carrier);
    document.documentElement.append(host);
    try { HTMLFormElement.prototype.submit.call(carrier); } finally { host.remove(); }
    return true;
  }
}
