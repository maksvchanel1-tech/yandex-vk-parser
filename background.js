chrome.runtime.onMessage.addListener((message, sender) => {
  if (message?.action === 'CLOSE_VK_CHECKER_TAB' && sender.tab?.id) {
    chrome.tabs.remove(sender.tab.id);
  }
});