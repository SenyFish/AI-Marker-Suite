'use strict';

const storage = new Map();
const requests = [];
const unexpected = [];
let expected;

window.GM_getValue = (key, fallback) => storage.get(key) ?? fallback;
window.GM_setValue = (key, value) => storage.set(key, value);
window.GM_deleteValue = key => storage.delete(key);
window.GM_listValues = () => [...storage.keys()];
window.GM_registerMenuCommand = () => {};
window.addEventListener('error', event => unexpected.push(event.message));
window.addEventListener('unhandledrejection', event => unexpected.push(event.reason?.message));
window.GM_xmlhttpRequest = request => {
    const url = new URL(request.url);
    requests.push(url.origin);
    if (!expected || request.method !== 'POST' || request.redirect !== 'error' ||
        request.url !== expected.endpoint || request.headers.Authorization !== 'Bearer ' + expected.apiKey ||
        JSON.parse(request.data).model !== expected.model) {
        unexpected.push('意外的请求或模型凭据不匹配 ' + url.hostname);
        throw Error(unexpected.at(-1));
    }
    expected = undefined;
    queueMicrotask(() => request.onload({
        status: 200, responseText: JSON.stringify({ choices: [{ message: { content: '测试回复' }, finish_reason: 'stop' }] })
    }));
    return { abort() {} };
};

async function verifyLocalSettings(run) {
    const runId = new URLSearchParams(location.search).get('run');
    const report = { runId, passed: false, width: innerWidth, checks: [] };
    const check = (ok, label) => {
        if (!ok) throw Error(label);
        report.checks.push(label);
    };
    const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    try {
        if (document.readyState === 'loading') await new Promise(resolve =>
            document.addEventListener('DOMContentLoaded', resolve, { once: true }));
        ensureUIIsolation();
        initMarkdownRenderer();
        injectMarkdownStyles();
        ProviderManager.init();
        WorkflowManager.init();
        createSettingsPanel({ deferOpen: true });
        await run({
            check, get: id => document.getElementById(id), requests, storage, frame,
            respond(config) { expected = config; }
        });
        await frame();
        check(!expected, '每次显式调用均发出了对应请求');
        check(!unexpected.length, unexpected.length ? unexpected.join(' / ') : '没有意外请求或异步错误');
        report.passed = true;
    } catch (error) {
        report.error = error.message;
        report.stack = error.stack;
    }
    document.getElementById('result').textContent = btoa(unescape(encodeURIComponent(JSON.stringify(report))));
}
