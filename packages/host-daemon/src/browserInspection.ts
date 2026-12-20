// Fixed fragment of browserTask's Playwright program. It runs only inside
// the current task page guard and shares its one-use target lifetime.
export const browserInspection = String.raw`
  if (c.action === 'inspect') {
    let snapshot;
    if (c.cursor) {
      if (previous?.cursor !== c.cursor) return changed;
      snapshot = previous;
    } else {
      snapshot = await page.evaluate((origin) => {
        const exclude =
          'input,textarea,select,[contenteditable],[role=textbox],[data-sensitive],[aria-hidden=true],script,style,noscript';
        const visible = (e) =>
          !e.closest(exclude) && e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let text = '',
          count = 0;
        while (walker.nextNode() && text.length < 48001 && ++count <= 10000) {
          const e = walker.currentNode.parentElement;
          if (e && visible(e)) text += walker.currentNode.textContent.slice(0, 48001).trim() + ' ';
        }
        const links = [];
        for (const a of document.querySelectorAll('a[href]')) {
          if (
            a.origin !== origin ||
            !visible(a) ||
            a.hasAttribute('download') ||
            a.href.includes('#') ||
            a.querySelector(exclude) ||
            a.username ||
            a.password ||
            a.href.length > 2048
          )
            continue;
          links.push({ label: a.innerText.slice(0, 180), href: a.href });
          if (links.length === 40) break;
        }
        return {
          text: text.slice(0, 48000),
          title: document.title.slice(0, 240),
          links,
          truncated: text.length > 48000 || count > 10000,
        };
      }, origin);
    }
    if (!await safeObservation()) return changed;
    s.inspected = true;
    s.requiresInspection = false;
    if (summary) {
      s.links = snapshot.links;
      const signals = [
        /error|failed|错误|失败/i,
        /success|completed|成功|完成/i,
        /sign in|log in|登录/i,
        /pending|waiting|等待|待处理/i,
      ];
      const text = input.details
        ? [
            snapshot.text.length,
            snapshot.links.length,
            ...signals.map((r) => Number(r.test(snapshot.text))),
          ].join(',')
        : String(snapshot.text.length);
      return { status: 'page', page: { title: '', text, links: [] } };
    }
    s.links = snapshot.links;
    const text = snapshot.text.slice(0, 12000);
    if (snapshot.text.length > 12000)
      s.snapshot = { ...snapshot, text: snapshot.text.slice(12000), cursor: nonce };
    return {
      status: 'page',
      page: {
        title: snapshot.title,
        text,
        next_cursor: s.snapshot?.cursor,
        truncated: snapshot.truncated || undefined,
        links: snapshot.links.map(({ label }, i) => ({ label, number: i + 1 })),
      },
    };
  }
  if (c.action === 'follow_link' || c.action === 'back') {
    const url = c.action === 'back' ? s.history.pop() : s.links?.[c.link - 1]?.href;
    if (!url || new URL(url).origin !== origin || !current()) return denied;
    if (c.action === 'follow_link') s.history = [...s.history.slice(-49), s.url];
    s.links = [];
    s.controls = null;
    if (!await navigate(url, c.action === 'back')) return changed;
    return current() ? { status: 'navigated' } : changed;
  }
  if (c.action === 'capture') {
    const embeds = page.mainFrame().locator('iframe,frame,object,embed,portal,fencedframe');
    const fields = page.mainFrame().locator('input,textarea,select,[role=textbox],[contenteditable],[data-sensitive]');
    if (await embeds.count()) return { status: 'capture_refused', reason: 'cannot_mask' };
    const check = async () => page.evaluate(() => [innerWidth, innerHeight, scrollX, scrollY]);
    const [width, height, x, y] = await check();
    const masked = await fields.count();
    if (Math.max(width, height) > 2000 || !sameObservation())
      return { status: 'capture_refused', reason: 'cannot_mask' };
    const shot = async () =>
      (
        await page.screenshot({
          type: 'png',
          scale: 'css',
          mask: [fields],
          maskColor: '#000000',
          style: 'iframe,frame,object,embed,portal,fencedframe { visibility: hidden !important; }',
          timeout: 6000,
        })
      ).toString('base64');
    const data = await shot();
    if (data !== (await shot())) return { status: 'capture_refused', reason: 'page_unstable' };
    if (
      !await safeObservation() ||
      masked !== (await fields.count()) || (await embeds.count()) ||
      String(await check()) !== String([width, height, x, y])
    )
      return { status: 'capture_refused', reason: 'page_unstable' };
    s.target = { id: nonce, width, height, data, shot };
    return {
      status: 'image',
      image: { mime_type: 'image/png', data, width, height },
      masked,
      capture_id: nonce,
    };
  }
`;
