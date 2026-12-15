// Page side of the driver, in the isolated world. All input is synthetic (isTrusted = false).
(() => {
    if (window.socialgateDriver) return;
    window.socialgateDriver = true;

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const between = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
    const normalize = (text) => (text ?? '').replace(/\s+/g, ' ').trim();
    const toRegex = (source) => {
        const [, pattern, flags] = source.match(/^\/(.*)\/([a-z]*)$/s);
        return new RegExp(pattern, flags);
    };

    const isVisible = (el) => {
        const box = el.getBoundingClientRect();
        return box.width > 0 && box.height > 0 && getComputedStyle(el).visibility !== 'hidden';
    };
    const isEnabled = (el) => !el.disabled && el.getAttribute('aria-disabled') !== 'true';
    const isReady = (el) => isVisible(el) && !el.closest('[inert]') && isEnabled(el);

    const accessibleName = (el) => {
        const labelledby = el.getAttribute('aria-labelledby');
        if (labelledby) {
            const text = labelledby.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
            if (normalize(text)) return normalize(text);
        }
        return normalize(
            el.getAttribute('aria-label') ||
                [...(el.labels ?? [])].map((label) => label.textContent).join(' ') ||
                (el.tagName === 'INPUT' ? (['submit', 'button'].includes(el.type) ? el.value : el.placeholder) : el.textContent) ||
                el.getAttribute('title'),
        );
    };

    const roles = {
        button: 'button, [role="button"], input[type="submit"], input[type="button"]',
        textbox: 'textarea, [role="textbox"], input:not([type]), input[type="text"], input[type="email"], input[type="tel"], input[type="url"]',
    };

    /** The first match inside `scope`, as Playwright's locator(selector).first() for the selectors the gateway uses. */
    const findIn = (scope, selector) => {
        const role = selector.match(/^(?:internal:)?role=(\w+)\[name=(\/.*\/[a-z]*|".*")\]$/);
        if (role) {
            const wanted = role[2].startsWith('/') ? toRegex(role[2]) : undefined;
            const matches = (text) => (wanted ? wanted.test(text) : text.toLowerCase() === role[2].slice(1, -1).toLowerCase());
            return [...scope.querySelectorAll(roles[role[1]])].find((el) => !el.closest('[aria-hidden="true"]') && isVisible(el) && matches(accessibleName(el)));
        }
        if (selector.startsWith('text=')) {
            const pattern = toRegex(selector.slice(5));
            const matches = (el) => !/^(SCRIPT|STYLE|NOSCRIPT)$/.test(el.tagName) && pattern.test(normalize(el.textContent));
            return [...scope.querySelectorAll(scope === document ? 'body *' : '*')].find((el) => matches(el) && ![...el.children].some(matches));
        }
        const hasText = selector.match(/^(.*?):has-text\((\/.*\/[a-z]*)\)$/s);
        if (hasText) {
            const pattern = toRegex(hasText[2]);
            return [...scope.querySelectorAll(hasText[1])].find((el) => pattern.test(normalize(el.textContent)));
        }
        return scope.querySelector(selector) ?? undefined;
    };
    /** `outer >> inner` looks for `inner` inside the first `outer`. */
    const find = (selector) => selector.split(' >> ').reduce((scope, part) => scope && findIn(scope, part), document) ?? undefined;
    const firstReady = (selectors) => {
        for (const selector of selectors) {
            try {
                const el = find(selector);
                if (el && isReady(el)) return el;
            } catch {
                // not a selector this engine knows: the next one
            }
        }
    };
    const textOf = (el) => normalize(el.innerText);

    let cursor = { x: between(50, 400), y: between(50, 300) };
    const mouse = (target, type, x, y, extra = {}) => {
        const Event = type.startsWith('pointer') ? PointerEvent : MouseEvent;
        target.dispatchEvent(new Event(type, { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, ...extra }));
    };
    const moveTo = async (x, y) => {
        const steps = between(8, 25);
        const from = { ...cursor };
        for (let step = 1; step <= steps; step++) {
            cursor = { x: from.x + ((x - from.x) * step) / steps, y: from.y + ((y - from.y) * step) / steps };
            const under = document.elementFromPoint(cursor.x, cursor.y) ?? document.body;
            mouse(under, 'pointermove', cursor.x, cursor.y);
            mouse(under, 'mousemove', cursor.x, cursor.y);
            await sleep(between(8, 20));
        }
    };

    const clickElement = async (el) => {
        el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        const box = el.getBoundingClientRect();
        const x = box.x + box.width * (0.3 + Math.random() * 0.4);
        const y = box.y + box.height * (0.3 + Math.random() * 0.4);
        await moveTo(x, y);
        const hit = document.elementFromPoint(x, y);
        const target = hit && el.contains(hit) ? hit : el;
        mouse(target, 'pointerover', x, y);
        mouse(target, 'mouseover', x, y);
        mouse(target, 'pointerdown', x, y, { button: 0, buttons: 1 });
        mouse(target, 'mousedown', x, y, { button: 0, buttons: 1, detail: 1 });
        el.focus();
        await sleep(between(50, 120));
        mouse(target, 'pointerup', x, y, { button: 0 });
        mouse(target, 'mouseup', x, y, { button: 0, detail: 1 });
        mouse(target, 'click', x, y, { button: 0, detail: 1 });
    };

    const keyCodes = { Enter: 13, Escape: 27 };
    const key = (el, type, value) =>
        el.dispatchEvent(new KeyboardEvent(type, { key: value, bubbles: true, cancelable: true, composed: true, ...(keyCodes[value] && { keyCode: keyCodes[value], which: keyCodes[value] }) }));

    const typeInto = async (el, value) => {
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        // The native setter bypasses the framework's value tracker, so the input event counts as a change
        const set = Object.getOwnPropertyDescriptor(proto, 'value').set;
        el.focus();
        for (const char of value) {
            key(el, 'keydown', char);
            key(el, 'keypress', char);
            el.dispatchEvent(new InputEvent('beforeinput', { data: char, inputType: 'insertText', bubbles: true, cancelable: true, composed: true }));
            set.call(el, el.value + char);
            el.dispatchEvent(new InputEvent('input', { data: char, inputType: 'insertText', bubbles: true, composed: true }));
            await sleep(between(30, 90));
            key(el, 'keyup', char);
            await sleep(Math.random() < 0.1 ? between(350, 900) : between(110, 260));
        }
        el.dispatchEvent(new Event('change', { bubbles: true }));
    };

    const press = (value) => {
        const el = document.activeElement ?? document.body;
        const proceed = key(el, 'keydown', value) && (value !== 'Enter' || key(el, 'keypress', value));
        key(el, 'keyup', value);
        // A synthetic Enter never submits a form by itself
        if (value === 'Enter' && proceed && el.form) el.form.requestSubmit();
    };

    /** A file as it arrives: in pieces, the last one puts it into the file field. */
    let parts = [];
    const upload = ({ selector, name, type, chunk, index, total }) => {
        if (index === 0) parts = [];
        const binary = atob(chunk);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        parts.push(bytes);
        if (index < total - 1) return true;
        const field = find(selector);
        if (!field) return false;
        const transfer = new DataTransfer();
        transfer.items.add(new File(parts, name, { type }));
        parts = [];
        field.files = transfer.files;
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
    };

    /** Replaces the content of a rich text editor (contenteditable). */
    const editText = async ({ selector, text }) => {
        const editor = find(selector);
        if (!editor) return false;
        await clickElement(editor);
        editor.focus();
        document.execCommand('selectAll');
        await sleep(between(100, 300));
        document.execCommand('delete');
        for (const [index, line] of text.split('\n').entries()) {
            if (index > 0) {
                // Editors such as Draft.js take the key themselves, a plain contenteditable needs the command
                if (key(editor, 'keydown', 'Enter')) document.execCommand('insertParagraph');
                key(editor, 'keyup', 'Enter');
                await sleep(between(50, 150));
            }
            if (line) document.execCommand('insertText', false, line);
            await sleep(between(50, 150));
        }
        return true;
    };

    const actions = {
        probe: ({ targets }) => Object.entries(targets).find(([, selectors]) => firstReady(selectors))?.[0],
        inspect: ({ selector }) => {
            const el = find(selector);
            return el ? { visible: isVisible(el), enabled: isEnabled(el), text: (el.innerText ?? '').trim() } : null;
        },
        fill: async ({ selectors, value }) => {
            const el = firstReady(selectors);
            if (!el) return false;
            await clickElement(el);
            await sleep(between(150, 400));
            await typeInto(el, value);
            return true;
        },
        click: async ({ selectors }) => {
            const el = firstReady(selectors);
            if (!el) return false;
            await clickElement(el);
            return true;
        },
        press: ({ key: value = 'Enter' }) => press(value),
        upload,
        editText,
        wander: async ({ ms }) => {
            const until = Date.now() + ms;
            while (Date.now() < until) {
                await moveTo(between(40, Math.max(41, innerWidth - 40)), between(40, Math.max(41, innerHeight - 40)));
                if (Math.random() < 0.2) window.scrollBy(0, between(-120, 120));
                await sleep(between(300, 1200));
            }
        },
        text: ({ selector }) => {
            const found = selector.startsWith('text=') ? [find(selector)].filter(Boolean) : [...document.querySelectorAll(selector)];
            return [...new Set(found.map(textOf).filter(Boolean))].join(' / ').slice(0, 200);
        },
    };

    chrome.runtime.onMessage.addListener(({ action, ...args }, _sender, respond) => {
        if (!actions[action]) return;
        Promise.resolve()
            .then(() => actions[action](args))
            .then((result) => respond({ result }), (error) => respond({ error: String(error.message ?? error) }));
        return true;
    });
})();
