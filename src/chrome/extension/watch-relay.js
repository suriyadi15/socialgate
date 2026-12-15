window.addEventListener('message', ({ source, data }) => {
    if (source === window && data?.socialgateJson) chrome.runtime.sendMessage({ json: data.socialgateJson });
});
