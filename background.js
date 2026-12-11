// Открывает (или фокусирует) страницу расширения. Права "tabs" для этого не нужны:
// собственные вкладки находим через chrome.runtime.getContexts (Chrome 116+).
chrome.action.onClicked.addListener(async () => {
  const url = chrome.runtime.getURL("uploader.html");
  let existing = null;

  try {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["TAB"],
      documentUrls: [url]
    });
    existing = contexts[0] || null;
  } catch (_) { /* запасной путь ниже */ }

  if (existing && existing.tabId >= 0) {
    try {
      await chrome.tabs.update(existing.tabId, { active: true });
      if (existing.windowId >= 0) await chrome.windows.update(existing.windowId, { focused: true });
      return;
    } catch (_) { /* вкладка закрыта — откроем новую */ }
  }

  await chrome.tabs.create({ url, active: true });
});
