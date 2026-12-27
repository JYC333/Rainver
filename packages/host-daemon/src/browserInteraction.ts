// Fixed fragment of browserTask's Playwright program. It runs only inside
// the current task page guard and shares its one-use target lifetime.
export const browserInteraction = String.raw`
  async function describe(e) {
    if (
      !e.isConnected ||
      !e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) ||
      e.closest(
        '[inert],[disabled],[readonly],[aria-disabled=true],[aria-readonly=true],[data-sensitive],[contenteditable=false]',
      )
    )
      return;
    const edit =
      e.isContentEditable || e.matches('textarea,input[type=text],input:not([type]),input[type=search]');
    if (
      e.matches('input:not([type=text],[type=search],[type=button],[type=submit]):is([type])') ||
      e.closest(
        '[autocomplete=one-time-code],[autocomplete=current-password],[autocomplete=new-password]',
      )
    )
      return;
    if (!edit && !e.matches('button,[role=button],input[type=button],input[type=submit]')) return;
    if (
      edit &&
      (e.querySelector('input,textarea,[contenteditable=false],[data-sensitive]') ||
        e.closest('form:has(input[type=password])'))
    )
      return;
    const label = (
      e.getAttribute('aria-label') ||
      e.labels?.[0]?.innerText ||
      e.placeholder ||
      (edit ? '(unnamed editor)' : e.innerText || e.value) ||
      ''
    )
      .trim()
      .slice(0, 180);
    if (
      !label ||
      /password|secret|token|credit.card|otp|pin|密码|验证码/i.test(
        [
          label,
          e.name,
          e.id,
          e.autocomplete,
          e.dataset.placeholder,
          e.getAttribute('aria-placeholder'),
        ].join(' '),
      )
    )
      return;
    return {
      kind: edit ? 'insert_text' : 'click',
      label,
      focused: e === document.activeElement || undefined,
    };
  }
  if (['list_controls', 'prepare', 'prepare_focused'].includes(c.action)) {
    const elements = await page.mainFrame().$$(
      'button,[role=button],input,textarea,[contenteditable]:not([contenteditable=false])',
    );
    for (const el of elements) s.handles.add(el);
    if (elements.length > 1000) return { status: 'too_many_controls' };
    const rows = [];
    for (const el of elements) {
      const info = await el.evaluate(describe);
      if (info && (!summary || input.labels?.includes(info.label))) rows.push({ el, info });
      if (rows.length > 60) break;
    }
    if (!await safeObservation()) return changed;
    if (c.action === 'list_controls') {
      s.controls = rows.slice(0, 60);
      return {
        status: 'controls',
        controls: s.controls.map(({ info }, i) => ({
          ...info,
          occurrence: rows
            .slice(0, i + 1)
            .filter((r) => r.info.label === info.label && r.info.kind === info.kind).length,
        })),
        truncated: rows.length > 60 || undefined,
      };
    }
    const matches = (r) =>
      c.action === 'prepare_focused'
        ? r.info.focused && r.info.kind === 'insert_text'
        : r.info.label === c.label && r.info.kind === c.kind;
    const choices = rows.filter(matches);
    if (c.occurrence === undefined && choices.length > 1) return { status: 'ambiguous' };
    const row = choices[(c.occurrence || 1) - 1];
    if (!row) return { status: 'no_match' };
    if (c.occurrence !== undefined) {
      const old = s.controls?.filter(matches)[c.occurrence - 1];
      if (!old || !(await row.el.evaluate((e, old) => e === old, old.el)))
        return { status: 'controls_changed' };
    }
    if (!await safeObservation()) return changed;
    s.target = { ...row, id: nonce };
    return { status: 'prepared', target: nonce };
  }
  if (c.action === 'click_point') {
    if (
      !target?.width ||
      target.id !== c.capture_id ||
      target.data !== (await target.shot()) ||
      !current()
    )
      return { status: 'target_expired' };
    const allowed = await page.evaluate(
      ([x, y]) => {
        const el = document.elementFromPoint(x, y);
        return (
          !!el &&
          !el.closest(
            'input,textarea,select,[role=textbox],[contenteditable],[data-sensitive],iframe,frame,object,embed,portal,fencedframe,a[href],button[type=submit],button:not([type])[form],form button:not([type]),[inert],[disabled]',
          )
        );
      },
      [target.width * c.x, target.height * c.y],
    );
    if (!allowed || !await safeObservation()) return changed;
    s.dirty = effectStarted = true;
    s.events = new Map([['pointerdown', 0]]);
    try {
      await page.mouse.click(target.width * c.x, target.height * c.y);
    } finally {
      s.events = null;
    }
    return await safeCurrent() ? { status: 'acted' } : uncertain();
  }
  if (
    !target?.el ||
    target.id !== c.target ||
    target.info.kind !== (c.action === 'click' ? 'click' : 'insert_text') ||
    JSON.stringify(await target.el.evaluate(describe)) !== JSON.stringify(target.info) ||
    !current()
  )
    return { status: 'target_expired' };
  async function perform(action, events, form) {
    if (!await safeObservation()) return false;
    let formRequest;
    if (form && settings.forms) {
      const dest = new URL(form.url);
      if (!onOrigin(dest.href) || dest.href.includes('#') || !['GET', 'POST'].includes(form.method)) return false;
      let settled, accept, commit;
      const started = new Promise(resolve => { accept = resolve; });
      const complete = new Promise(resolve => { settled = resolve; });
      const committed = new Promise(resolve => { commit = resolve; });
      formRequest = s.navigation = {
        allowed: authorized,
        complete, startedSignal: started, accept, commit, committed,
        settle: settled,
        matches: r => {
          const actual = new URL(r.url());
          return r.method() === form.method && (form.method === 'POST'
            ? actual.href === dest.href && /^application\/x-www-form-urlencoded(?:;|$)/i.test(r.headers()['content-type'] || '')
            : actual.pathname === dest.pathname);
        },
      };
    }
    s.events = new Map(events);
    try {
      s.dirty = effectStarted = true;
      await action();
      if (formRequest && !formRequest.started)
        await Promise.race([formRequest.startedSignal, new Promise(resolve => setTimeout(resolve, 400))]);
      if (formRequest) {
        if (!formRequest.started) return false;
        await formRequest.complete;
        if (formRequest.redirect) return await navigate(formRequest.redirect);
        if (!formRequest.fulfilled || !await Promise.race([
          formRequest.committed.then(() => true),
          new Promise(resolve => setTimeout(() => resolve(false), 6000)),
        ])) return false;
        await page.waitForLoadState('domcontentloaded', { timeout: 6000 });
      }
      return await safeCurrent();
    } finally {
      s.events = null;
      s.navigation = null;
    }
  }
  const ordinaryForm = (e) => {
    const form = e.form;
    if (!form || e.type === 'button') return null;
    const submit = e.type === 'submit' ? e : form.querySelector('button[type=submit],button:not([type]),input[type=submit]');
    if (form.querySelector('input[type=password],input[type=file],[data-sensitive],[autocomplete=one-time-code],[autocomplete^=cc-],[autocomplete=current-password],[autocomplete=new-password]') ||
        (submit?.getAttribute('formtarget') || form.target || document.querySelector('base[target]')?.target || '_self') !== '_self' ||
        (submit?.getAttribute('formenctype') || form.enctype) !== 'application/x-www-form-urlencoded')
      return { unsupported: true };
    return {
      url: submit?.hasAttribute('formaction') ? submit.formAction : form.action,
      method: (submit?.getAttribute('formmethod') || form.method).toUpperCase(),
    };
  };
  if (c.action === 'click') {
    // Check the hit target before a single mouse dispatch. Playwright's click
    // retry (including trial clicks) dispatches input while checking actionability.
    if (!await safeCurrent()) return changed;
    // Waiting for complete rest would throw on a page that keeps moving, and pause it.
    // The control only has to be uncovered and stay under its own center.
    const point = await target.el.evaluate(async (e) => {
      const aim = () => {
        const { x, y, width, height } = e.getBoundingClientRect();
        const at = [x + width / 2, y + height / 2];
        return e.contains(document.elementFromPoint(...at)) ? { at, width, height } : null;
      };
      if (!aim()) e.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const deadline = Date.now() + 800;
      let last = aim();
      do {
        await new Promise((resolve) => setTimeout(resolve, 50));
        const next = aim();
        if (last && next && Math.abs(next.at[0] - last.at[0]) < next.width / 4 &&
            Math.abs(next.at[1] - last.at[1]) < next.height / 4) return next.at;
        last = next;
      } while (Date.now() < deadline);
      return null;
    });
    if (!point) return changed;
    const form = await target.el.evaluate(ordinaryForm);
    if (form?.unsupported || (form && !settings.forms)) return changed;
    if (!await perform(() => page.mouse.click(...point), [['pointerdown', 0]], form))
      return effectStarted ? uncertain() : changed;
  } else {
    await target.el.focus();
    if (!current() || !(await target.el.evaluate(describe))?.focused) return changed;
    // Keep the old and expected control values inside the browser. Only a
    // boolean escapes this ephemeral handle, even if the site rewrites input.
    const verifier = await target.el.evaluateHandle((e, text) => {
      const read = () => e.isContentEditable ? e.textContent : e.value;
      let offset;
      if (!e.isContentEditable) {
        if (e.selectionStart !== e.selectionEnd) return null;
        offset = e.selectionStart;
      } else {
        const selection = getSelection();
        if (!selection?.isCollapsed || !e.contains(selection.anchorNode)) return null;
        const range = document.createRange();
        range.selectNodeContents(e);
        range.setEnd(selection.anchorNode, selection.anchorOffset);
        offset = range.toString().length;
      }
      if (offset === null || !e.matches(':focus')) return null;
      const old = read();
      const expected = old.slice(0, offset) + text + old.slice(offset);
      return () => e.isConnected && e.matches(':focus') && read() === expected;
    }, c.text);
    s.handles.add(verifier);
    if (await verifier.evaluate(v => v === null) || !await safeCurrent()) return changed;
    if (!await perform(() => page.keyboard.insertText(c.text), [['beforeinput', 'insertText']]))
      return uncertain();
    verified = await verifier.evaluate(check => check());
    if (!verified || !await safeCurrent()) return uncertain();
    if (c.action === 'insert_text_and_enter') {
      const info = await target.el.evaluate(describe);
      const form = await target.el.evaluate(ordinaryForm);
      if (!info?.focused || info.label !== target.info.label || form?.unsupported ||
          (form && !settings.forms)) return uncertain();
      const inputType = await target.el.evaluate(e => e.isContentEditable ? 'insertParagraph' : 'insertLineBreak');
      if (!await perform(() => page.keyboard.press('Enter'), [['keydown', 'Enter'], ['beforeinput', inputType]], form))
        return uncertain();
    }
  }
  return { status: 'acted', ...(verified ? { receipt: 'text_verified' } : {}) };
`;
