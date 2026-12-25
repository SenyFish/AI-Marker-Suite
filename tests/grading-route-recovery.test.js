const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const primary = 'https://api.deepseek.com/chat/completions';
const custom = 'https://custom.example/v1/chat/completions';
const id = '20260101000000123456789abcdef12Abcde123';
const message = '数据库出错，请联系管理员';
const outage = (detail = message, code = '', type = 'new_api_error') => ({
    status: 500,
    responseHeaders: 'Content-Type: application/json\r\nX-Oneapi-Request-Id: ' + id + '\r\n',
    responseText: JSON.stringify({ error: { type, code, message: detail + ' (request id: ' + id + ')' } })
});
const ok = { status: 200, responseText: '{"choices":[{"message":{"content":"收到"}}]}' };
const stream = 'data: {"choices":[{"delta":{"content":"部分内容"}}]}\n\n';
const network = req => req.onerror({ status: 0, responseText: '' });

function setup(...responses) {
    const urls = [], updates = [], delays = [];
    let now = 1000;
    const context = vm.createContext({
        SCRIPT_CONFIG: { DEFAULT_ENDPOINT: primary, DEFAULT_MODEL: 'deepseek-flash' },
        console: { log() {}, warn() {}, error() {} }, URL, TextEncoder,
        window: { aiGradingState: {} }, document: {}, showInsufficientBalanceDialog() {},
        Date: class extends Date { static now() { return now; } },
        setTimeout(callback, ms) {
            if (ms === 120000) return setTimeout(callback, ms).unref();
            delays.push(ms);
            return setTimeout(callback, 0);
        },
        clearTimeout,
        GM_xmlhttpRequest(req) {
            urls.push(req.url);
            const response = responses.shift();
            assert.equal(req.method, 'POST');
            assert.equal(req.redirect, 'error');
            assert.ok(response, '出现额外的评分请求');
            queueMicrotask(() => typeof response === 'function' ? response(req) : req.onload({ finalUrl: req.url, ...response }));
            return { abort() { req.onabort?.(); } };
        }
    });
    for (const file of ['runtime', 'ai-engine']) {
        vm.runInContext(fs.readFileSync('src/core/' + file + '.js', 'utf8'), context, { filename: file + '.js' });
    }
    return {
        urls, updates, delays, context, tick(ms) { now += ms; },
        call: (config = {}) => context.callAI('评分练习', ['image'], {
            endpoint: primary, apiKey: 'fixture', model: 'deepseek-flash', ...config
        }, update => updates.push(update))
    };
}

test('流式过滤后连接中断仍提示检查敏感词，保留当前线路', async () => {
    const a = setup(req => {
        req.onprogress({ responseText: stream + 'data: {"choices":[{"finish_reason":"content_filter"}]}\n\n' });
        network(req);
    }, ok);
    assert.equal(await a.call(), '收到');
    assert.deepEqual(a.delays, [5000]);
    assert.deepEqual(a.urls, [primary, primary]);
});

test('请求异常结束时识别回调中的过滤原因，普通断网仍提示检查网络', async () => {
    for (const failure of [
        req => req.onerror({ responseText: '{"error":{"code":"content_filter"}}' }),
        req => req.ontimeout({ responseText: stream + 'data: {"error":{"type":"content_filter"}}' }),
        req => req.onabort({ responseText: 'content_filter' }),
    ]) {
        const a = setup(failure);
        await assert.rejects(a.call({ retryPolicy: { maxRetries: 0 } }), { code: 'AI_CONTENT_FILTER' });
        assert.deepEqual(a.urls, [primary]);
        assert.deepEqual(a.updates, []);
    }
    const a = setup(network);
    await assert.rejects(a.call({ retryPolicy: { maxRetries: 0 } }), { code: 'AI_NETWORK' });
});

for (const [provider, endpoint, model] of [
    ['DeepSeek', primary, 'deepseek-flash'],
    ['Kimi', 'https://api.moonshot.cn/v1/chat/completions', 'kimi-k3'],
    ['自定义', custom, 'local-vision']
]) {
    for (const failure of [network, outage(), {status: 502, responseText: ''}]) {
        test(provider + ' 仅在用户选择的接口重试 ' + (failure.status || '断网'), async () => {
            const a = setup(failure, ok);
            assert.equal(await a.call({ provider, endpoint, model }), '收到');
            assert.deepEqual(a.urls, [endpoint, endpoint]);
            assert.equal(a.delays.length, 1);
        });
    }
    test(provider + ' 额度用完后停止请求，后续批改不切换线路', async () => {
        const a = setup(network, ok);
        await assert.rejects(a.call({ provider, endpoint, model, retryPolicy: {maxRetries: 0} }), { code: 'AI_NETWORK' });
        assert.deepEqual(a.urls, [endpoint]);
        assert.equal(await a.call({ provider, endpoint, model }), '收到');
        assert.deepEqual(a.urls, [endpoint, endpoint]);
    });
    test(provider + ' 无人值守重试先核验答卷并消耗原有次数', async () => {
        const a = setup(network, ok);
        let verifies = 0;
        const unattendedRetryBudget = { remaining: 1, async retry() {
            verifies++;
            this.remaining--;
            return true;
        } };
        assert.equal(await a.call({ provider, endpoint, model, unattendedRetryBudget }), '收到');
        assert.equal(unattendedRetryBudget.remaining, 0);
        assert.equal(verifies, 1);
        assert.deepEqual(a.urls, [endpoint, endpoint]);
    });
}

test('等待期间暂停或更换答卷时停止评分', async () => {
    const controller = new AbortController();
    const a = setup(outage());
    await assert.rejects(a.call({ signal: controller.signal, unattendedRetryBudget: {
        remaining: 3, async retry() { controller.abort(); return true; }
    } }), /主动暂停/);
    assert.deepEqual(a.urls, [primary]);
    const b = setup(outage());
    await assert.rejects(b.call({ unattendedRetryBudget: {
        remaining: 3, async retry() { throw Object.assign(new Error('已换卷'), { code: 'GRADING_CONTEXT_CHANGED' }); }
    } }), { code: 'GRADING_CONTEXT_CHANGED' });
    assert.deepEqual(b.urls, [primary]);
});

test('其他服务端错误、缺少编号、上下文不符或第三方响应沿用原重试策略', async () => {
    const db = outage();
    for (const response of [outage('模型计算失败'), outage(message, 'unknown'), outage(message, '', 'upstream'),
        { ...db, responseHeaders: '' }, { ...db, responseHeaders: db.responseHeaders.replace(id, id.slice(0, -1) + 'X') },
        { ...db, responseHeaders: db.responseHeaders + 'X-Oneapi-Request-Id: other\r\n' },
        { ...db, responseText: JSON.stringify({ ...JSON.parse(db.responseText), usage: {} }) },
        { status: 429, responseText: '{}' }, { status: 500, responseText: '数据库出错，请联系管理员' }]) {
        const a = setup(response, ok);
        await a.call();
        assert.deepEqual(a.urls, [primary, primary]);
    }
    const b = setup(db, ok);
    await b.call({ endpoint: custom });
    assert.deepEqual(b.urls, [custom, custom]);
});

test('已收到流式内容后网络连接中断，不向其他接口重发答卷', async () => {
    for (const response of [
        req => { req.onreadystatechange({ readyState: 2, status: 200 }); req.onerror(); },
        req => req.onerror({ responseText: stream }),
        req => req.onerror({ responseHeaders: 'Content-Type: text/event-stream' }),
        req => { req.onprogress({ loaded: 128 }); req.onerror(); },
        req => req.onabort(),
        req => { req.onprogress({ responseText: stream }); req.onerror(); }
    ]) {
        const a = setup(response);
        await assert.rejects(a.call(), { code: 'AI_NETWORK' });
        assert.deepEqual(a.urls, [primary]);
    }
});


test('计费限制、令牌失效或模型权限问题保留原因', async () => {
    for (const status of [401, 402, 403]) {
        const a = setup({ status, responseText: '{}' });
        await assert.rejects(a.call(), { status });
        assert.deepEqual(a.urls, [primary]);
    }
    const b = setup(outage(message, 'insufficient_quota'));
    await assert.rejects(b.call(), { code: 'BILLING_LIMIT' });
    assert.deepEqual(b.urls, [primary]);
});

test('服务器响应刚开始时主动暂停，后续回调与超时均不会再次评分', async () => {
    const controller = new AbortController();
    const a = setup(req => {
        req.onprogress({ responseText: stream });
        controller.abort();
        req.onerror();
        req.ontimeout();
        req.onload(outage());
    });
    await assert.rejects(a.call({ signal: controller.signal }), /主动暂停/);
    assert.deepEqual(a.urls, [primary]);
});
