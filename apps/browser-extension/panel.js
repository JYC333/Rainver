import { captureScan, captureSize, maskedImage } from './capture.js';
import { interactWithPage, sensitiveFieldPattern } from './interact.js';
import { capturePage, checkedPageUrl, pageSnapshot, readSnapshot } from './page.js';
import { exchangeFromRainverPage, findRainverPage, rainverSitePermission } from './rainver.js';

const tabId = Number(location.hash.slice(1));
const $ = id => document.getElementById(id);
const form = $('pair');
const status = $('status');
const code = $('code');
const connect = $('connect');
const shareButton = $('share');
const interaction = $('interaction');
const pairAgain = $('pair-again');
const disconnect = $('disconnect');
const chinese = navigator.language.startsWith('zh');
const say = (en, zh) => chinese ? zh : en;
const detailedStatuses = ['no_match', 'too_many_controls', 'controls_changed', 'target_expired'];
const openRainver = say('Open a signed-in Rainver page or app in this browser, then try again.',
  '请用同一浏览器打开已登录的 Rainver 网页或应用，再重试。');

document.documentElement.lang = say('en', 'zh');
$('title').textContent = say('Share browser tab', '共享浏览器标签页');
$('description').textContent = say(
  'Share this tab with Rainver. If you ask in a Room, its members can see the result.',
  '将此标签页共享给 Rainver。在 Room 发起时，成员可以看到操作结果。',
);
$('label').textContent = say('Rainver pairing code', 'Rainver 配对码');
connect.textContent = say('Connect', '连接');
shareButton.textContent = say('Share this tab', '共享此标签页');
pairAgain.textContent = say('Use a new pairing code', '使用新的配对码');
disconnect.textContent = say('Stop sharing', '停止共享');

const site = await chrome.tabs.get(tabId).then(tab => checkedPageUrl(tab.url), () => null);
$('site').textContent = site?.origin ?? say('Tab unavailable', '标签页不可用');
let tabAvailable = Boolean(site);
let { browserBinding: savedBinding } = await chrome.storage.local.get('browserBinding');
let enteringCode = false;
let session;

function updateControls() {
  form.hidden = Boolean(session || (savedBinding && !enteringCode));
  connect.disabled = !tabAvailable;
  shareButton.hidden = Boolean(session || !savedBinding);
  shareButton.disabled = !tabAvailable;
  pairAgain.hidden = Boolean(session || !savedBinding || enteringCode);
  disconnect.hidden = !session;
  interaction.hidden = !session?.supportsInteraction || session.server === site?.origin;
  interaction.textContent = session?.interactive
    ? say('Turn off click and text input', '关闭点击和文本输入')
    : say('Allow click and text input on this tab', '允许在此标签页点击和输入文本');
}

function exchange(current, data, wait = false) {
  return exchangeFromRainverPage(current.relayTabId, current.server, {
    token: current.token,
    origin: site.origin,
    tab_id: current.id,
    ...data,
  }, wait);
}

function stop(message) {
  const current = session;
  session = undefined;
  if (current) {
    clearTimeout(current.timer);
    // Ends a capture in progress at once (see captureTab).
    current.revoked.abort();
    if (current.attached) void exchange(current, { disconnect: true }).catch(() => {});
  }
  updateControls();
  status.textContent = message;
}

function loseTab(message) {
  tabAvailable = false;
  stop(message);
}

function selectDocument() {
  return chrome.tabs.get(tabId).then(tab => {
    if (!tab.url || checkedPageUrl(tab.url)?.origin !== site.origin ||
        (tab.pendingUrl && checkedPageUrl(tab.pendingUrl)?.origin !== site.origin)) {
      loseTab(say('The tab left the shared site.', '标签页已离开共享站点。'));
      return null;
    }
    return tab;
  }, () => {
    loseTab(say('The shared tab was closed.', '共享的标签页已关闭。'));
    return null;
  });
}

async function browserCommand(current, input) {
  const tab = await selectDocument();
  if (!tab || session !== current) return { status: 'unavailable' };
  if (tab.status !== 'complete') return { status: 'page_changed' };
  if (['list_controls', 'prepare', 'prepare_focused', 'click', 'insert_text', 'insert_text_and_enter'].includes(input.action)) {
    // The shared tab need not be in front: every injection targets this tab (and an acting one its prepared document).
    if (!current.interactive || !current.supportsInteraction ||
        current.server === site.origin) return { status: 'interaction_disabled' };
    const prepared = current.prepared;
    current.prepared = undefined;
    const discovery = current.discovery;
    if (input.action === 'list_controls') current.discovery = undefined;
    const acting = ['click', 'insert_text', 'insert_text_and_enter'].includes(input.action);
    if (acting && (!prepared || prepared.handle !== input.target)) return { status: 'target_expired' };
    // A repeated-label occurrence is bound to the document and candidates of this caller's last list.
    const bound = input.action === 'prepare' && input.occurrence !== undefined;
    if (bound && !discovery) return { status: 'controls_changed' };
    current.snapshot = undefined;
    const navigation = current.navigation;
    const handle = ['prepare', 'prepare_focused'].includes(input.action) ? crypto.randomUUID() : input.target ?? null;
    const documentId = acting ? prepared.documentId : bound ? discovery.documentId : undefined;
    const injection = await chrome.scripting.executeScript({
      target: documentId ? {tabId, documentIds: [documentId]} : {tabId},
      func: interactWithPage, args: [site.origin, input, handle, sensitiveFieldPattern],
    }).then(([result]) => result, () => undefined);
    const result = injection?.result;
    const stillCurrent = session === current && current.navigation === navigation;
    if (!result) return { status: acting ? 'target_expired' : bound ? 'controls_changed' : 'page_changed' };
    if (result.status === 'controls' && stillCurrent) current.discovery = {documentId: injection.documentId};
    // Servers before focused fields accept list entries without the focus mark.
    if (result.status === 'controls' && !current.focusedField) result.controls.forEach(control => delete control.focused);
    // Servers before wide occurrences accept at most 60; a focused control listed first can be numbered beyond.
    if (result.status === 'controls' && !current.wideOccurrence && result.controls.some(control => control.occurrence > 60)) {
      result.controls = result.controls.filter(control => !(control.occurrence > 60));
      result.truncated = true;
    }
    if (result.status === 'prepared') {
      // Report prepared only while this panel actually holds the target for the same document.
      if (!stillCurrent) return { status: 'page_changed' };
      current.prepared = {handle, documentId: injection.documentId};
    }
    return result;
  }
  current.prepared = undefined;
  if (input.action === 'capture') return captureTab(current, tab);
  if (input.action === 'inspect') {
    if (input.cursor) {
      return current.snapshot?.url === tab.url ? readSnapshot(current.snapshot, input.cursor) : { status: 'page_changed' };
    }
    const navigation = current.navigation;
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId },
      func: capturePage,
      args: [site.origin, current.continuation ? 60_000 : 12_000, sensitiveFieldPattern],
    });
    const page = injection?.result;
    if (!page || page.url !== tab.url || session !== current || current.navigation !== navigation) return { status: 'page_changed' };
    current.snapshot = pageSnapshot(page, current.continuation);
    return readSnapshot(current.snapshot);
  }

  const samePage = current.snapshot?.url === tab.url;
  const previous = current.back.at(-1);
  const target = input.action === 'back' && tab.url === previous?.to ? previous.from
    : input.action === 'follow_link' && samePage ? current.snapshot.links[input.link - 1]?.href : undefined;
  if (!target || target === tab.url || checkedPageUrl(target)?.origin !== site.origin) return { status: 'page_changed' };
  // Navigate only to an address captured from this exact tab or saved by an earlier such navigation.
  await chrome.tabs.update(tabId, { url: target });
  if (input.action === 'back') current.back.pop();
  else {
    current.back.push({ from: tab.url, to: target });
    if (current.back.length > 20) current.back.shift();
  }
  current.snapshot = undefined;
  return { status: 'navigated' };
}

// The browser captures the shared tab itself through a tab stream (whether or not it is in front, without switching
// tabs or focus), bound to the document scanned for this capture, with no navigation or layout change in between,
// and the frame must show the masks painted for this capture. Otherwise nothing is returned. The stream is video
// only, opened for this one capture (a few frames at most) and closed before the result leaves the panel.
// Ending the share (stopping, leaving the site, closing the tab or panel) ends the capture at once: the tracks are
// stopped, a stream that opens later is stopped when it opens, and no later step opens, reads or injects anything
// except removing the masks of a scan already started (once it has painted them), which does not rescan the page.
async function captureTab(current, tab) {
  const { signal } = current.revoked;
  const unavailable = { status: 'unavailable' };
  if (signal.aborted) return unavailable;
  // A scan that failed to run (cannot_mask) leaves its stage and error name in this panel's console only; the result
  // carries just the protocol reason.
  const refuse = (reason, failure) => {
    if (failure) console.warn('Rainver capture scan failed', failure);
    return { status: 'capture_refused', reason };
  };
  // Settles as the step does, or rejects as soon as the share ends.
  const step = promise => new Promise((resolve, reject) => {
    const revoked = () => reject(signal.reason);
    if (signal.aborted) return revoked();
    signal.addEventListener('abort', revoked, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', revoked));
  });
  const navigation = current.navigation;
  let stream, token, scanning, documentIds;
  const close = () => stream?.getTracks().forEach(track => track.stop());
  const revoke = () => {
    close();
    // Only this capture's masks, in the scanned document, are removed; the page is not scanned again.
    if (scanning) void scanning.then(() => run('release', token));
  };
  signal.addEventListener('abort', revoke, { once: true });
  const run = (mode, scanToken) => chrome.scripting.executeScript({
    target: { tabId, documentIds }, func: captureScan, args: [site.origin, sensitiveFieldPattern, mode, scanToken],
  }).then(([result]) => result?.result, () => undefined);
  try {
    const sized = await step(chrome.scripting.executeScript({
      target: { tabId }, func: captureSize, args: [site.origin],
    }).then(([result]) => result, () => undefined));
    if (!sized?.result) return { status: 'page_changed' };
    documentIds = [sized.documentId];
    try {
      // Granted only by the person's invocation of the extension on this tab (activeTab), until it leaves the site.
      const streamId = await step(chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }));
      const opening = navigator.mediaDevices.getUserMedia({ audio: false, video: { mandatory: {
        chromeMediaSource: 'tab', chromeMediaSourceId: streamId,
        minWidth: 1, minHeight: 1, maxWidth: sized.result.width, maxHeight: sized.result.height,
      } } });
      opening.then(opened => {
        stream = opened;
        if (signal.aborted) close();
      }, () => {});
      await step(opening);
    } catch {
      return signal.aborted ? unavailable : refuse('capture_failed');
    }
    const [track] = stream.getVideoTracks();
    if (!track || stream.getAudioTracks().length) return refuse('capture_failed');
    const frames = new ImageCapture(track);
    // Frames follow the tab's paints: a new stream has none for a moment, so a grab is retried briefly.
    const grab = async () => {
      for (const until = Date.now() + 3000; Date.now() < until; await step(new Promise(resolve => setTimeout(resolve, 100)))) {
        const frame = await step(Promise.race([frames.grabFrame(), new Promise(resolve => setTimeout(resolve, 1000))])
          .catch(() => undefined));
        if (frame) return frame;
      }
    };
    // A first frame means the browser is rendering the tab for this stream; a tab it does not render is refused.
    const first = await grab();
    if (!first) return refuse('tab_not_visible');
    first.close();
    token = crypto.randomUUID();
    scanning = run('begin', token);
    const scan = await step(scanning);
    if (!scan) return { status: 'page_changed' };
    if (scan.reason) return refuse(scan.reason, scan.failure);
    // A frame taken while the masks are shown carries them, so one painted before them is replaced by a later one.
    // Every frame is taken before the final scan, which confirms nothing changed while any of them was painted.
    let masked;
    for (let attempt = 0; attempt < 3 && masked?.image === undefined; attempt++) {
      const frame = await grab();
      masked = frame ? await step(maskedImage(frame, scan).catch(() => ({ reason: 'capture_failed' }))) : { reason: 'capture_failed' };
      if (masked.reason !== 'page_unstable') break;
    }
    const end = await step(run('end', token));
    const after = await step(chrome.tabs.get(tabId).catch(() => null));
    if (current.navigation !== navigation || after?.url !== tab.url || !end) return refuse('page_unstable');
    if (!end.ok) return refuse(end.reason, end.failure);
    // The image is released only if it shows the masks painted for this capture (see captureScan).
    return masked.image ? { status: 'image', image: masked.image, masked: scan.masks.length } : refuse(masked.reason);
  } catch (error) {
    if (signal.aborted) return unavailable;
    throw error;
  } finally {
    signal.removeEventListener('abort', revoke);
    close();
  }
}

async function poll(current, selecting = false) {
  try {
    const tab = await selectDocument();
    if (!tab || session !== current) return;
    // Only a server that advertises a poll field accepts it: one advertising just focused-list marks rejects it, and a
    // capture reaches only polls declaring masked_capture, which extension 0.8.2 sends once supports_masked_capture is set.
    const request = selecting ? { select: true, ...(current.interactive && {interactive: true}) }
      : { ...(current.focusedFieldPoll && { focused_field: true }), ...(current.supportsCapture && { masked_capture: true }) };
    const response = await exchange(current, request, !selecting && current.supportsWait);
    if (!response || response.status === 401) {
      if (session === current) stop(openRainver);
      return;
    }
    if (response.status === 403) {
      if (session !== current) return;
      stop(say(
        'Rainver refused this pairing. Check your signed-in account or generate a fresh code for that account.',
        'Rainver 拒绝了此次配对。请确认登录的是配对账号，或为当前账号生成新码。',
      ));
      return;
    }
    if (response.status !== 200) {
      if (response.status === 410 && session === current) {
        stop(say('This tab is no longer shared. Select it again to resume.', '此标签页的共享已结束，可重新选择并共享。'));
        return;
      }
      if (session === current) stop(say(
        `Rainver refused the browser connection (HTTP ${response.status}).`,
        `Rainver 拒绝了浏览器连接（HTTP ${response.status}）。`,
      ));
      return;
    }
    const { command, session_token } = response.data;
    if (selecting) current.supportsWait = response.data.supports_wait === true;
    if (selecting) current.continuation = response.data.supports_continuation === true;
    if (selecting) current.supportsInteraction = response.data.supports_interaction === true;
    if (selecting) current.interactionFeedback = response.data.supports_interaction_feedback === true;
    if (selecting) current.focusedField = response.data.supports_focused_field === true;
    if (selecting) current.focusedFieldPoll = response.data.supports_focused_field_poll === true;
    if (selecting) current.wideOccurrence = response.data.supports_wide_occurrence === true;
    if (selecting) current.supportsCapture = response.data.supports_masked_capture === true;
    current.attached = true;
    updateControls();
    if (session_token) {
      current.token = session_token;
      savedBinding = { server: current.server, token: session_token };
      await chrome.storage.local.set({ browserBinding: savedBinding });
      enteringCode = false;
      code.value = '';
    }
    if (session !== current) {
      if (selecting) void exchange(current, { disconnect: true }).catch(() => {});
      return;
    }
    status.textContent = say('Sharing this tab. Keep this window open.', '正在共享此标签页，请保持此窗口打开。');
    if (command) {
      if (command.context_id !== current.contextId) {
        current.contextId = command.context_id;
        current.snapshot = undefined;
        current.back = [];
        current.prepared = undefined;
        current.discovery = undefined;
      }
      let outcome = await browserCommand(current, command.input).catch(() => ({ status: 'unavailable' }));
      // Servers before interaction feedback accept only the earlier statuses.
      if (!current.interactionFeedback && detailedStatuses.includes(outcome.status)) outcome = { status: 'page_changed' };
      if (session !== current) return;
      const delivered = await exchange(current, { result: { id: command.id, outcome } });
      if (delivered?.status !== 200) throw new Error();
    }
    current.timer = setTimeout(() => void poll(current), 1100);
  } catch {
    if (session === current) stop(openRainver);
  }
}

async function start(binding, interactive = false) {
  if (!tabAvailable || session) return;
  const current = { ...binding, interactive, id: crypto.randomUUID(), back: [], navigation: 0, revoked: new AbortController() };
  session = current;
  updateControls();
  status.textContent = say('Connecting…', '正在连接…');
  current.relayTabId = await findRainverPage(current.server).catch(() => undefined);
  if (session !== current) return;
  if (current.relayTabId === undefined) return stop(openRainver);
  void poll(current, true);
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (!tabAvailable || session) return;
  const server = checkedPageUrl(code.value.trim());
  const token = server?.hash.slice(1);
  if (!server || server.pathname !== '/' || server.search || !/^[a-f0-9]{64}$/.test(token ?? '')) {
    status.textContent = say('Paste a pairing code from Rainver Connectors.', '请粘贴 Rainver 连接器页生成的配对码。');
    return;
  }
  connect.disabled = true;
  try {
    const origins = [rainverSitePermission(server)];
    if (!await chrome.permissions.request({ origins })) throw new Error();
    void start({ server: server.origin, token });
  } catch {
    updateControls();
    status.textContent = say('Allow this extension to connect to your Rainver address.', '请允许扩展连接到你的 Rainver 地址。');
  }
});

interaction.addEventListener('click', () => {
  if (!session?.supportsInteraction || !savedBinding || session.server === site.origin) return;
  const enable = !session.interactive;
  stop('');
  void start(savedBinding, enable);
});
shareButton.addEventListener('click', () => { if (savedBinding) void start(savedBinding); });
pairAgain.addEventListener('click', () => {
  enteringCode = true;
  updateControls();
  code.focus();
});
disconnect.addEventListener('click', () => stop(say('Sharing stopped.', '已停止共享。')));
addEventListener('pagehide', () => stop(''));
chrome.tabs.onRemoved.addListener(id => {
  if (id === tabId) loseTab(say('The shared tab was closed.', '共享的标签页已关闭。'));
  else if (id === session?.relayTabId) stop(openRainver);
});
chrome.tabs.onUpdated.addListener((id, change) => {
  if (id !== tabId || !site) return;
  if (change.url && checkedPageUrl(change.url)?.origin !== site.origin) {
    loseTab(say('The tab left the shared site.', '标签页已离开共享站点。'));
  } else if (session && (change.url || change.status === 'loading')) {
    // Same-site navigation keeps this share and its interaction setting. Earlier targets and snapshots expire.
    session.navigation++;
    session.snapshot = undefined;
    session.prepared = undefined;
    session.discovery = undefined;
  }
});

updateControls();
if (savedBinding) void start(savedBinding);
