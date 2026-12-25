'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parse } = require('acorn');
const { retired } = require('./sync-upstream.cjs');

const grants = new Set(['GM_xmlhttpRequest', 'GM_setValue', 'GM_getValue', 'GM_listValues',
    'GM_deleteValue', 'GM_registerMenuCommand', 'unsafeWindow']);
const forbidden = [
    /five-plus-one\.(?:com|github\.io)|r-l\.ink|cdn\.jsdelivr\.net|raw\.githubusercontent\.com/i,
    /\b(?:MANIFEST_URL|UPDATE_CHECK_URL|API_MODELS_URL|API_ROUTING_URL|GM_openInTab|GM_addValueChangeListener)\b/,
    /\b(?:checkForUpdate|MarkerAccount|GradingTelemetry|markerServiceRequest|verifyOfficialApiKey|isOfficialModelProvider|OfficialModelCatalog|showCloudPresetDialog|uploadDiagnosticPackage|saveOfficialConnection|officialApiLine)\b/i,
    /\b(?:aimarker-fast|aimarker-pro)\b/,
    /(?:src|href)=["']https?:\/\/[^"']+\.(?:js|css|woff2?)(?:[?#"'])/i
];
const network = new Set(['fetch', 'sendBeacon', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'WebTransport',
    'GM_xmlhttpRequest', 'xmlHttpRequest', 'GM_download', 'GM_openInTab', 'openInTab', 'importScripts']);

function checkText(label, text) {
    for (const pattern of forbidden) {
        const match = pattern.exec(text);
        if (match) throw Error(label + ' 带回了外部服务或已删除的功能，位置 ' + match.index + '，规则 ' + pattern.source);
    }
}

function checkHeader(script) {
    const block = script.match(/^\/\/ ==UserScript==\r?\n([\s\S]*?)^\/\/ ==\/UserScript==\r?$/m);
    if (!block || block.index !== 0) throw Error('缺少用户脚本头');
    const fields = new Map();
    for (const line of block[1].trimEnd().split(/\r?\n/)) {
        const field = /^\/\/\s+@([\w-]+)\s+(.+?)\s*$/.exec(line);
        if (!field) throw Error('脚本头格式异常');
        const key = field[1].toLowerCase();
        if (!fields.has(key)) fields.set(key, []);
        fields.get(key).push(field[2]);
    }
    const values = key => fields.get(key) || [];
    if (values('namespace').join() !== 'local://ai-marker-suite/' || values('downloadurl').join() !== 'none' ||
        ['updateurl', 'require', 'resource', 'icon', 'icon64'].some(key => fields.has(key))) {
        throw Error('脚本头必须关闭更新，且不得加载远程脚本、图标或资源');
    }
    for (const name of values('grant')) if (!grants.has(name)) throw Error('未经审核的脚本权限 ' + name);
    for (const host of values('connect')) if (!/^[a-z0-9.-]+$/i.test(host)) throw Error('禁止通配连接权限');
    for (const host of ['api.deepseek.com', 'api.moonshot.cn', 'localhost', '127.0.0.1']) {
        if (!values('connect').includes(host)) throw Error('缺少模型访问权限 ' + host);
    }
    return values('version').join();
}

function property(object, key) {
    return object?.properties?.find(item => (item.key?.name || item.key?.value) === key)?.value;
}

// 区分平台本身已有的 XHR 监听器、KaTeX 词法分析器的 fetch() 和真正的网络调用。
function checkRequests(label, text, bundle = false) {
    const stack = [parse(text, { ecmaVersion: 'latest' })];
    const counts = { images: 0, models: 0 };
    while (stack.length) {
        const node = stack.pop();
        for (const item of Object.values(node)) if (item && typeof item === 'object') stack.push(item);
        const fail = description => { throw Error(label + ' 位置 ' + node.start + ' ' + description); };
        if (node.type === 'ImportExpression') fail('禁止动态加载外部代码');
        if (node.type === 'Literal' && typeof node.value === 'string') checkText(label, node.value);
        if (node.type !== 'CallExpression' && node.type !== 'NewExpression') continue;
        const target = node.callee;
        const name = target.name || target.property?.name || target.property?.value;
        if (!network.has(name)) continue;
        if (bundle && name === 'fetch' && target.object && !node.arguments.length) continue;
        if (name !== 'GM_xmlhttpRequest') fail('发现未经审核的网络调用 ' + name);
        const options = node.arguments[0];
        const method = property(options, 'method')?.value;
        const url = property(options, 'url');
        if (options?.properties?.some(item => item.type === 'SpreadElement' || item.computed) || url?.type !== 'Identifier') {
            fail('请求必须显式给出参数，并由本地变量提供地址');
        }
        if (method === 'GET' && ['blob', 'arraybuffer'].includes(property(options, 'responseType')?.value) &&
            (bundle || label === 'src/core/image.js' || label.startsWith('src/adapters/'))) {
            counts.images++;
        } else if (method === 'POST' && property(options, 'redirect')?.value === 'error' &&
            (bundle || (label === 'src/core/ai-engine.js' && url.name === 'targetEndpoint'))) {
            counts.models++;
        } else {
            fail('仅允许阅卷图片下载和明确配置的模型请求');
        }
    }
    return counts;
}

function verify(root = path.join(__dirname, '..')) {
    const read = file => fs.readFileSync(path.join(root, file), 'utf8');
    for (const file of retired) {
        if (fs.existsSync(path.join(root, file))) throw Error('已停用的文件重新出现 ' + file);
    }
    for (const file of ['build.js', 'scripts/katex-css.cjs', 'package.json', 'package-lock.json', 'dist/manifest.json']) {
        checkText(file, read(file));
    }
    const total = { images: 0, models: 0 };
    for (const name of fs.readdirSync(path.join(root, 'src'), { recursive: true })) {
        if (!name.endsWith('.js')) continue;
        const file = 'src/' + name.split(path.sep).join('/');
        const text = read(file);
        checkText(file, text);
        const counts = checkRequests(file, text);
        total.images += counts.images;
        total.models += counts.models;
    }
    const file = 'dist/ai_marker.user.js';
    const script = read(file);
    checkText(file, script);
    const version = checkHeader(script);
    const built = checkRequests(file, script, true);
    if (total.models !== 1 || built.models !== 1 || total.images !== built.images || !total.images) {
        throw Error('源码与成品的请求入口不符或出现额外模型通道');
    }
    const manifest = JSON.parse(read('dist/manifest.json'));
    if (manifest.version !== version || Object.keys(manifest).some(key => /url/i.test(key))) {
        throw Error('版本清单不匹配或包含更新地址');
    }
    for (const value of ['data:font/woff2;base64,', 'https://api.deepseek.com/chat/completions',
        'https://api.moonshot.cn/v1/chat/completions', 'OpenAI兼容', 'btn-new-provider']) {
        if (!script.includes(value)) throw Error('缺少离线资源或模型入口 ' + value);
    }
    console.log('离线检查通过 ' + version + '，模型请求入口 1 个，图片下载入口 ' + built.images + ' 个');
}

if (require.main === module) verify();
module.exports = { checkText, checkHeader, checkRequests, verify };
