chrome.action.onClicked.addListener(tab => {
  if (typeof tab.id !== 'number') return;
  void chrome.windows.create({
    url: chrome.runtime.getURL(`panel.html#${tab.id}`),
    type: 'popup',
    width: 420,
    height: 365,
  }).catch(() => {});
});
