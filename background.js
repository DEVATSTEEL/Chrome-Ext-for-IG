chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || (message.action !== 'downloadThumbnail' && message.action !== 'downloadFile')) {
        return false;
    }

    const { url, filename } = message;
    if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
        sendResponse({ ok: false, error: 'Invalid download URL' });
        return false;
    }

    const safeFilename = (filename || `ig-reel-${Date.now()}`)
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');

    chrome.downloads.download(
        {
            url,
            filename: safeFilename,
            saveAs: false,
            conflictAction: 'uniquify'
        },
        (downloadId) => {
            if (chrome.runtime.lastError || !downloadId) {
                sendResponse({
                    ok: false,
                    error: chrome.runtime.lastError?.message || 'Download failed'
                });
            } else {
                sendResponse({ ok: true, downloadId });
            }
        }
    );

    // Keep message channel open for async sendResponse
    return true;
});
