import { checkedPageUrl } from './page.js';

export const rainverSitePermission = url => `${url.protocol}//${url.hostname}/*`;

export async function findRainverPage(server) {
  const tabs = await chrome.tabs.query({ url: rainverSitePermission(new URL(server)) });
  return tabs.find(tab => checkedPageUrl(tab.url)?.origin === server)?.id;
}

export async function exchangeFromRainverPage(tabId, server, payload, wait = false) {
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId },
    injectImmediately: true,
    func: sendExchange,
    args: [server, payload, wait],
  });
  return injection?.result;
}

// Runs in the Rainver document's isolated extension world. Both the recipient
// and the operation are fixed here, including when the tab is navigating.
async function sendExchange(expectedOrigin, payload, wait) {
  if (location.origin !== expectedOrigin) return null;
  const response = await fetch(`${expectedOrigin}/api/v1/browser-page/exchange${wait ? '?wait=1' : ''}`, {
    method: 'POST',
    credentials: 'same-origin',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(wait ? 11_000 : 5000),
  });
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    return { status: 401 };
  }
  const data = response.ok ? await response.json() : undefined;
  return { status: response.status, data };
}
