// Visible-area capture of the shared tab. The page is scanned for fields to black out in its isolated world;
// the browser captures that tab itself (in front or not) and the frame is masked in the extension before anything
// leaves it.

const MAX_EDGE = 2000;
const MAX_BASE64 = 4 * 1024 * 1024;

// Serialized by chrome.scripting into the shared top-level document: its viewport in device pixels, which bounds the
// tab stream so the frame is the viewport itself (larger bounds letterbox it).
export function captureSize(expectedOrigin) {
  if (window !== top || location.origin !== expectedOrigin) return null;
  return { width: Math.round(innerWidth * devicePixelRatio), height: Math.round(innerHeight * devicePixelRatio) };
}

// Serialized by chrome.scripting into the isolated world of the shared top-level document. `begin` waits for two
// painted frames, records the regions to black out, paints them black in the page's top layer together with a random
// black-and-white marker, rescans before every frame while they are shown and watches for scroll, resize and
// visibility changes; `end` (same document, same token) rescans, removes them and reports whether anything changed;
// `release` (same document, same token), sent when the share has ended, only removes them, without scanning again.
// The browser's frame is not otherwise tied to a scan: the marker and black regions in the image prove that it was
// painted while this capture's masks were shown, and every frame painted then was preceded by an identical scan.
// A background tab is hidden and paints nothing; while the extension holds its tab stream, the browser renders it
// as visible, so the same checks hold there. Hidden again before `end` (the stream ended) refuses the capture.
export async function captureScan(expectedOrigin, sensitiveFieldPattern, mode, token) {
  if (window !== top || location.origin !== expectedOrigin) return null;
  const sensitive = new RegExp(sensitiveFieldPattern, 'i');
  const fieldSelector = 'input,textarea,select,[contenteditable],[role=textbox],[role=searchbox],[role=combobox],[role=spinbutton]';
  // Their content is not inspectable here (and is never read as page text), so they are always covered.
  const opaqueSelector = 'iframe,frame,embed,object,portal,fencedframe';
  const shadowRoot = globalThis.chrome?.dom?.openOrClosedShadowRoot;
  // The autofill field name of an autocomplete value, after its optional section, billing/shipping and contact
  // tokens (and before an optional webauthn), e.g. "section-pay billing cc-number" -> "cc-number".
  const autofillName = element => (element.getAttribute('autocomplete') ?? '').trim().toLowerCase().split(/\s+/)
    .filter(part => part && part !== 'webauthn' && !part.startsWith('section-') &&
      !['shipping', 'billing', 'home', 'work', 'mobile', 'fax', 'pager'].includes(part)).at(-1) ?? '';
  // A form is guarded by the controls actually associated with it (`form.elements` also holds controls outside it
  // that name it with a `form` attribute) and by the controls inside it.
  // Cleared by every scan: a form can gain a control while a capture is in progress.
  let guardedForms;
  function guardedForm(form) {
    if (!(form instanceof HTMLFormElement)) return false;
    if (!guardedForms.has(form)) {
      guardedForms.set(form, [...form.elements, ...form.querySelectorAll('input,textarea,select')].some(control =>
        (control instanceof HTMLInputElement && ['password', 'file'].includes(control.type)) ||
        /^(cc-|one-time-code$|current-password$|new-password$)/.test(autofillName(control)) ||
        getComputedStyle(control).webkitTextSecurity !== 'none'));
    }
    return guardedForms.get(form);
  }

// The same signals that keep a field out of page text and control lists: type, form, name sources, autofill
  // purpose and masking.
  function sensitiveField(element) {
    if (element instanceof HTMLInputElement && ['password', 'file'].includes(element.type)) return true;
    if (guardedForm(element.form) || guardedForm(element.closest('form'))) return true;
    const root = element.getRootNode();
    const referenced = ids => (ids || '').split(/\s+/).filter(Boolean)
      .map(id => root.getElementById?.(id)?.textContent ?? '').join(' ');
    const hints = [...(element.labels ?? [])].map(label => label.textContent)
      .concat(['aria-label', 'aria-placeholder', 'placeholder', 'data-placeholder', 'id', 'name', 'title', 'type']
        .map(name => element.getAttribute(name)))
      .concat(referenced(element.getAttribute('aria-labelledby')), referenced(element.getAttribute('aria-describedby')))
      .join(' ');
    if (sensitive.test(hints)) return true;
    if (!['', 'off', 'on'].includes((element.getAttribute('autocomplete') ?? '').trim().toLowerCase())) return true;
    return getComputedStyle(element).webkitTextSecurity !== 'none';
  }

  // Every element, including open and closed shadow trees; undefined when it cannot be scanned completely. Only HTML
  // elements can host a shadow tree, and the browser's shadow root API accepts nothing else (it throws for SVG and
  // MathML elements); those elements are still checked like any other, and the walk enters their children, such as
  // HTML inside an SVG foreignObject.
  function scan() {
    const viewport = visualViewport;
    if (typeof shadowRoot !== 'function' || !document.documentElement ||
        (viewport && (viewport.scale !== 1 || viewport.offsetLeft || viewport.offsetTop))) return;
    const width = innerWidth;
    const height = innerHeight;
    // Regions end at the root scroll bars, which are painted above the top layer and cover what lies beneath.
    const scroller = document.scrollingElement ?? document.documentElement;
    const clipWidth = Math.min(width, scroller.clientWidth || width);
    const clipHeight = Math.min(height, scroller.clientHeight || height);
    guardedForms = new Map();
    const masks = [];
    const add = rect => {
      const x = Math.max(0, Math.floor(rect.left) - 2);
      const y = Math.max(0, Math.floor(rect.top) - 2);
      const right = Math.min(clipWidth, Math.ceil(rect.right) + 2);
      const bottom = Math.min(clipHeight, Math.ceil(rect.bottom) + 2);
      if (right > x && bottom > y && rect.width > 0 && rect.height > 0) masks.push({ x, y, width: right - x, height: bottom - y });
    };
    const roots = [document];
    let count = 0;
    for (let index = 0; index < roots.length; index++) {
      const walker = document.createTreeWalker(roots[index], NodeFilter.SHOW_ELEMENT);
      while (walker.nextNode()) {
        const element = walker.currentNode;
        if (++count > 50_000) return;
        // Only the shadow root API is limited to HTML elements; an SVG or MathML element is still a field when it is
        // marked as one (a textbox role, say) and explicitly sensitive.
        if (element instanceof HTMLElement) {
          const shadow = shadowRoot(element);
          if (shadow) roots.push(shadow);
        }
        if (element.matches(opaqueSelector) || (element.matches(fieldSelector) && sensitiveField(element))) {
          add(element.getBoundingClientRect());
          // Editable content can overflow its box.
          if (element.isContentEditable) {
            const range = document.createRange();
            range.selectNodeContents(element);
            add(range.getBoundingClientRect());
          }
        }
      }
    }
    return { masks, viewport: { width, height }, scroll: [scrollX, scrollY] };
  }
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  // A scan that throws could not cover the page: that is `cannot_mask`, never a page change. The error's name and the
  // stage stay in the panel for diagnosis; neither leaves the extension.
  const scanFailed = (stage, error) => ({ reason: 'cannot_mask', failure: { stage, error: String(error?.name ?? 'Error') } });
  const attempt = () => {
    try { return { result: scan() }; } catch (error) { return { error }; }
  };

  const frame = () => new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), 1000);
    requestAnimationFrame(() => { clearTimeout(timer); resolve(true); });
  });

  if (mode === 'begin') {
    // This begin owns the document's capture from here on: a later begin stops it, and after every wait below it
    // checks that it still owns it before it scans, masks or watches the page. A stopped begin removes only its own
    // overlay and listeners, so it leaves the newer capture's masks and listeners in place.
    globalThis.rainverCapture?.stop();
    const state = { token, moved: false, hidden: false };
    const moved = () => { state.moved = true; };
    const hidden = () => { state.hidden = true; };
    state.stop = () => {
      state.stopped = true;
      cancelAnimationFrame(state.watching);
      clearTimeout(state.expiry);
      state.overlay?.remove();
      removeEventListener('scroll', moved, { capture: true });
      removeEventListener('resize', moved, { capture: true });
      visualViewport?.removeEventListener('resize', moved);
      visualViewport?.removeEventListener('scroll', moved);
      document.removeEventListener('visibilitychange', hidden, { capture: true });
      removeEventListener('pagehide', hidden, { capture: true });
      if (globalThis.rainverCapture === state) delete globalThis.rainverCapture;
    };
    globalThis.rainverCapture = state;
    const superseded = () => {
      if (!state.stopped && globalThis.rainverCapture === state) return false;
      state.stop();
      return true;
    };
    // A background tab turns visible shortly after the extension's tab stream starts rendering it.
    if (document.visibilityState !== 'visible') {
      await new Promise(resolve => {
        const shown = () => { if (document.visibilityState === 'visible') done(); };
        const done = () => { clearTimeout(timer); document.removeEventListener('visibilitychange', shown); resolve(); };
        const timer = setTimeout(done, 1000);
        document.addEventListener('visibilitychange', shown);
      });
      if (superseded()) return { reason: 'page_unstable' };
      if (document.visibilityState !== 'visible') {
        state.stop();
        return { reason: 'tab_not_visible' };
      }
    }
    state.href = location.href;
    addEventListener('scroll', moved, { capture: true, passive: true });
    addEventListener('resize', moved, { capture: true, passive: true });
    visualViewport?.addEventListener('resize', moved);
    visualViewport?.addEventListener('scroll', moved);
    document.addEventListener('visibilitychange', hidden, { capture: true });
    addEventListener('pagehide', hidden, { capture: true });
    // Frames are produced only while the tab is shown; the scan then matches what was painted.
    const painted = await frame() && await frame();
    if (superseded()) return { reason: 'page_unstable' };
    if (!painted || state.hidden || document.visibilityState !== 'visible') {
      state.stop();
      return { reason: 'tab_not_visible' };
    }
    const first = attempt();
    if (first.error) {
      state.stop();
      return scanFailed('begin', first.error);
    }
    const result = first.result;
    const overlay = document.createElement('rainver-capture-mask');
    if (!result || typeof overlay.showPopover !== 'function') {
      state.stop();
      return { reason: 'cannot_mask' };
    }
    // Eight 8 px blocks in the top-left corner, at least two of each colour; never shown before this capture.
    const bits = crypto.getRandomValues(new Uint8Array(8)).map(value => value & 1);
    const ones = bits.reduce((sum, bit) => sum + bit, 0);
    if (ones < 2 || ones > 6) bits.fill(ones < 2 ? 1 : 0, 0, 2);
    const marker = [...bits].map((bit, index) => ({ x: (index % 4) * 8, y: Math.floor(index / 4) * 8, width: 8, height: 8, white: bit === 1 }));
    // Painted by the browser in the same frame as the page, in a closed shadow tree of a top-layer element the page's
    // styles cannot reach. A page that removes, covers or restyles it produces an image that fails the check below.
    overlay.setAttribute('popover', 'manual');
    overlay.setAttribute('style', 'all:initial!important;display:block!important;position:fixed!important;' +
      'left:0!important;top:0!important;width:0!important;height:0!important;margin:0!important;padding:0!important;' +
      'border:0!important;overflow:visible!important;background:transparent!important;pointer-events:none!important;' +
      'opacity:1!important;visibility:visible!important;filter:none!important;transform:none!important;' +
      'transition:none!important;animation:none!important;contain:none!important;z-index:2147483647!important');
    const shadow = overlay.attachShadow({ mode: 'closed' });
    for (const box of [...result.masks, ...marker]) {
      const block = document.createElement('div');
      block.style.cssText = `position:absolute;left:${box.x}px;top:${box.y}px;width:${box.width}px;` +
        `height:${box.height}px;background:${box.white ? '#fff' : '#000'}`;
      shadow.append(block);
    }
    state.overlay = overlay;
    state.scan = result;
    try {
      document.documentElement.append(overlay);
      overlay.showPopover();
    } catch {
      state.stop();
      return { reason: 'cannot_mask' };
    }
    // Before every frame that can show the overlay, the regions must still be the ones it covers.
    const watch = () => {
      if (state.stopped) return;
      const current = attempt();
      if (current.error) state.failed ??= current.error;
      else if (!overlay.isConnected || !overlay.matches(':popover-open') || !same(current.result, result)) state.moved = true;
      state.watching = requestAnimationFrame(watch);
    };
    state.watching = requestAnimationFrame(watch);
    // A capture that is never ended does not leave the overlay on the page.
    state.expiry = setTimeout(() => state.stop(), 5000);
    const shown = await frame() && await frame();
    if (superseded()) return { reason: 'page_unstable' };
    if (!shown || state.hidden || document.visibilityState !== 'visible') {
      state.stop();
      return { reason: 'tab_not_visible' };
    }
    if (state.failed) {
      state.stop();
      return scanFailed('watch', state.failed);
    }
    if (state.moved) {
      state.stop();
      return { reason: 'page_unstable' };
    }
    return { token, ...result, marker };
  }

  const state = globalThis.rainverCapture;
  if (mode === 'release') {
    if (!state || state.token !== token || state.stopped) return { released: false };
    state.stop();
    return { released: true };
  }
  if (mode !== 'end' || !state || state.token !== token || state.stopped) return { reason: 'page_unstable' };
  const shown = state.overlay.isConnected && state.overlay.matches(':popover-open');
  const final = attempt();
  state.stop();
  if (state.hidden || document.visibilityState !== 'visible') return { reason: 'tab_not_visible' };
  if (state.failed || final.error) return scanFailed(state.failed ? 'watch' : 'end', state.failed ?? final.error);
  if (state.moved || !shown || location.href !== state.href || !same(final.result, state.scan)) return { reason: 'page_unstable' };
  return { ok: true };
}

// Checks that the captured frame (an ImageBitmap, which this closes) shows this capture's marker and black regions,
// then draws it at the delivered size, blacks out the regions and the marker again and encodes it within the
// protocol limits. Returns the image, or the refusal reason.
export async function maskedImage(bitmap, scan) {
  const scale = bitmap.width / scan.viewport.width;
  // The regions are in viewport pixels; an image that is not the viewport cannot be masked reliably.
  if (!(scale > 0) || Math.abs(bitmap.height - scan.viewport.height * scale) > Math.max(2, scale * 2)) {
    bitmap.close();
    return { reason: 'capture_failed' };
  }
  const full = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', { willReadFrequently: true });
  full.drawImage(bitmap, 0, 0);
  // Every pixel of a box, inside a margin for edge smoothing, must be black (or white for white marker blocks). The
  // marker is painted above the masks, so a mask is checked as drawn: its part under the marker corner (with the same
  // margin) is left to the marker blocks' own checks. The margin is the tolerance of this check: pixels within `inset`
  // device pixels of a drawn edge — a box's own edges, each marker block's edges and the marker corner's outer edge —
  // are not checked. The delivered image is blacked out again over every region and the marker, so the tolerance
  // bounds only how precisely the frame is tied to the scan, not what the image shows inside the regions.
  const inset = Math.ceil(scale) + 1;
  const cornerX = Math.ceil(Math.max(...scan.marker.map(block => block.x + block.width)) * scale) + inset;
  const cornerY = Math.ceil(Math.max(...scan.marker.map(block => block.y + block.height)) * scale) + inset;
  const shows = (box, white, belowMarker = false) => {
    const x = Math.ceil(box.x * scale) + inset;
    const y = Math.ceil(box.y * scale) + inset;
    const width = Math.min(bitmap.width, Math.floor((box.x + box.width) * scale) - inset) - x;
    const height = Math.min(bitmap.height, Math.floor((box.y + box.height) * scale) - inset) - y;
    if (width <= 0 || height <= 0) return !white;
    const { data } = full.getImageData(x, y, width, height);
    for (let index = 0; index < data.length; index += 4) {
      const pixel = index / 4;
      if (belowMarker && x + pixel % width < cornerX && y + Math.floor(pixel / width) < cornerY) continue;
      const low = Math.min(data[index], data[index + 1], data[index + 2]);
      const high = Math.max(data[index], data[index + 1], data[index + 2]);
      if (white ? low < 208 : high > 48) return false;
    }
    return true;
  };
  if (!scan.marker.every(block => shows(block, block.white)) || !scan.masks.every(mask => shows(mask, false, true))) {
    bitmap.close();
    return { reason: 'page_unstable' };
  }
  const fit = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * fit));
  const height = Math.max(1, Math.round(bitmap.height * fit));
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d');
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  context.fillStyle = '#000';
  const factor = scale * fit;
  for (const mask of [...scan.masks, ...scan.marker]) {
    const x = Math.floor(mask.x * factor);
    const y = Math.floor(mask.y * factor);
    context.fillRect(x, y, Math.ceil((mask.x + mask.width) * factor) - x, Math.ceil((mask.y + mask.height) * factor) - y);
  }
  for (const [type, quality] of [['image/png'], ['image/jpeg', 0.85], ['image/jpeg', 0.6]]) {
    const bytes = new Uint8Array(await (await canvas.convertToBlob({ type, quality })).arrayBuffer());
    if (Math.ceil(bytes.length / 3) * 4 > MAX_BASE64) continue;
    let binary = '';
    for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
    return { image: { mime_type: type, data: btoa(binary), width, height } };
  }
  return { reason: 'capture_failed' };
}
