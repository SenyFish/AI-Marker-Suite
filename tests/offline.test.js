'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { env, load, vm } = require('./_audit-harness.js');
const { checkHeader, checkRequests, checkText } = require('../scripts/verify-offline.cjs');

function localModels(saved = {}) {
    const e = env();
    const requests = [];
    e.sb.GM_getValue = (name, fallback) => saved[name] ?? fallback;
    e.sb.GM_setValue = (name, value) => { saved[name] = value; };
    e.sb.GM_xmlhttpRequest = request => {
        requests.push(request.url);
        throw Error('本地操作不应发起模型请求');
    };
    load(e, 'src/core/ai-engine.js');
    const { pm, wm } = vm.runInContext('({ pm: ProviderManager, wm: WorkflowManager })', e.sb);
    return { pm, wm, requests, sb: e.sb };
}

test('初始化、重载与单评双评模型选择只读取本地配置', () => {
    const { pm, wm, requests, sb } = localModels();
    assert.deepEqual(Object.keys(pm.data.providers), ['DeepSeek', 'Kimi', 'OpenAI兼容']);
    assert.equal(pm.data.activeProvider, 'DeepSeek');
    assert.equal(pm.hasAnyConfiguredProvider(), false);
    assert.equal(pm.getCallConfig('DeepSeek', 'deepseek-flash').endpoint, 'https://api.deepseek.com/chat/completions');
    assert.equal(pm.getCallConfig('Kimi', 'kimi-k3').endpoint, 'https://api.moonshot.cn/v1/chat/completions');
    pm.init();
    wm.init();
    const wf = wm.getWorkflow('dual');
    for (const role of ['primary', 'secondary', 'arbitration']) {
        const choice = sb.getGradingModelChoice(wf, {}, 'normal', role);
        assert.ok(choice.models.some(model => model.id === choice.model.model));
        assert.ok(pm.getCallConfig(choice.model.provider, choice.model.model));
    }
    assert.deepEqual(requests, []);
});

test('旧账号的凭据不进入新接口，双评三种角色恢复本地模型', () => {
    const old = '5plus1官方';
    const role = { provider: old, model: 'retired', reasoningEffort: 'minimal' };
    const saved = {
        'ai-grading-providers-v2': JSON.stringify({
            providers: { [old]: { endpoint: 'https://api.ai.five-plus-one.com/v1', apiKey: 'old', models: {} } },
            activeProvider: old, activeModel: 'retired'
        }),
        'ai-grading-workflows': JSON.stringify({ workflows: {
            '双评模式(高精度)': { id: 'dual', isBuiltin: true, model: role, dualEval: { enabled: true, secondary: role, arbitration: role } }
        } })
    };
    const { pm, wm, requests } = localModels(saved);
    assert.equal(pm.getProvider(old), null);
    assert.equal(pm.hasAnyConfiguredProvider(), false);
    const wf = wm.getWorkflow('dual');
    const roles = [wf.model, wf.dualEval.secondary, wf.dualEval.arbitration];
    assert.deepEqual(roles.map(model => model.provider), ['DeepSeek', 'Kimi', 'Kimi']);
    for (const role of roles) assert.equal(pm.getCallConfig(role.provider, role.model).apiKey, '');
    assert.equal(JSON.parse(saved['ai-grading-providers-v2']).providers[old], undefined);
    assert.deepEqual(requests, []);
});

test('自定义端点即使沿用旧名称也保留原有密钥与工作流，不覆盖同名项目', () => {
    const name = '5plus1官方';
    const saved = {
        'ai-grading-providers-v2': JSON.stringify({
            providers: {
                [name]: { endpoint: 'http://localhost:8080/v1', apiKey: 'local', models: { vision: {} } },
                '旧版自定义接口': { endpoint: 'https://custom.test', apiKey: 'other', models: { other: {} } }
            },
            activeProvider: name, activeModel: 'vision'
        }),
        'ai-grading-workflows': JSON.stringify({ workflows: { classroom: {
            id: 'classroom', model: { provider: name, model: 'vision' }
        } } })
    };
    const { pm, wm, requests } = localModels(saved);
    pm.init();
    wm.init();
    const config = wm.getWorkflowModelConfig('classroom');
    assert.equal(config.endpoint, 'http://localhost:8080/v1/chat/completions');
    assert.equal(config.apiKey, 'local');
    assert.equal(config.model, 'vision');
    assert.equal(pm.getCurrentEndpoint(), config.endpoint);
    assert.equal(pm.getProvider('旧版自定义接口').apiKey, 'other');
    assert.equal(pm.getProvider('Kimi').apiKey, '');
    assert.deepEqual(requests, []);
});

test('停用域名、子域、旧站点、嵌入登录信息和不合法协议不进入传输层', async () => {
    const { sb, requests } = localModels();
    for (const endpoint of [
        'https://FIVE-PLUS-ONE.COM./v1', 'https://api-sh.ai.five-plus-one.com/v1',
        'https://five-plus-one.github.io/', 'https://api%2eai%2efive-plus-one.com',
        'https://demo@example.test/v1', 'ftp://example.test', 'file:///tmp/m'
    ]) {
        await assert.rejects(sb.callAIOnce('测试', [], { endpoint, apiKey: 'fixture', model: 'vision' }),
            /已停用|不含登录信息/);
    }
    assert.deepEqual(requests, []);
    assert.equal(sb.normalizeChatCompletionsEndpoint('https://custom.test/compatible-mode/v1/'),
        'https://custom.test/compatible-mode/v1/chat/completions');
});

const header = [
    '// ==UserScript==', '// @namespace local://ai-marker-suite/', '// @version 1',
    '// @connect api.deepseek.com', '// @connect api.moonshot.cn', '// @connect 127.0.0.1',
    '// @connect localhost', '// @downloadURL none', '// ==/UserScript=='
].join('\n');

test('离线门禁拒绝远程更新、资源、脚本和权限回归', () => {
    assert.equal(checkHeader(header), '1');
    for (const field of ['@updateURL https://example.test', '@downloadURL https://example.test',
        '@require https://example.test', '@icon https://example.test', '@resource remote https://example.test',
        '@connect *', '@grant GM_openInTab']) {
        assert.throws(() => checkHeader(header.replace('// @version', '// ' + field + '\n// @version')));
    }
    assert.throws(() => checkHeader(header.replace('// @downloadURL none\n', '')));
    for (const sample of ['https://tools.aimarking.five-plus-one.com', 'cdn.jsdelivr.net', 'GradingTelemetry.start()',
        'GM_openInTab()', 'checkForUpdate()', 'https://five-plus-one.github.io']) {
        assert.throws(() => checkText('测试', sample));
    }
});

test('离线门禁按网络调用方式核对请求，区分下载答卷与新增上报', () => {
    const image = "GM_xmlhttpRequest({method: 'GET', url, responseType: 'blob'});";
    const ai = "GM_xmlhttpRequest({method: 'POST', url: targetEndpoint, redirect: 'error'});";
    assert.equal(checkRequests('src/core/image.js', image).images, 1);
    assert.equal(checkRequests('src/core/ai-engine.js', ai).models, 1);
    assert.throws(() => checkRequests('src/core/ai-engine.js', ai.replace('error', 'follow')));
    for (const source of [
        'fetch(url)', 'window.fetch(url)', 'navigator["sendBeacon"](url, data)', 'new XMLHttpRequest()',
        'new WebSocket(url)', 'GM.xmlHttpRequest(options)', 'GM_xmlhttpRequest(options)', image, ai,
        'GM_xmlhttpRequest({method:"GET",url})', 'import(url)', 'const host="five-plus-one\\x2ecom"'
    ]) {
        assert.throws(() => checkRequests('src/core/new.js', source));
    }
});
