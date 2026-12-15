// Page world, at document start, only where the driver asked: hands the answers of the page's POST requests to
// watch-relay.js. It only reads: no request is changed.
(() => {
    const limit = 200_000;
    const report = (url, body) => {
        if (typeof body === 'string' && body.length <= limit) {
            window.postMessage({ socialgateJson: { url: new URL(url, location.href).href, body } }, location.origin);
        }
    };
    const fetch = window.fetch;
    window.fetch = async function (input, init) {
        const response = await fetch.apply(this, arguments);
        const method = (init?.method ?? input?.method ?? 'GET').toUpperCase();
        if (method === 'POST') {
            response.clone().text().then((body) => report(response.url || input?.url || String(input), body), () => undefined);
        }
        return response;
    };
    const { open, send } = XMLHttpRequest.prototype;
    XMLHttpRequest.prototype.open = function (method, url) {
        this.socialgatePost = String(method).toUpperCase() === 'POST' ? url : undefined;
        return open.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
        const url = this.socialgatePost;
        if (url !== undefined) {
            this.addEventListener('load', () => {
                if (this.responseType === '' || this.responseType === 'text') report(url, this.responseText);
                else if (this.responseType === 'json') report(url, JSON.stringify(this.response));
            });
        }
        return send.apply(this, arguments);
    };
})();
