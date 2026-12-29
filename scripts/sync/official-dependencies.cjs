'use strict';

const { git, read, sha } = require('./git.cjs');

// 只识别五加一的服务地址、模块和接口。署名、旧配置迁移、更新日志中的中文描述、
// 普通网络请求或第三方 CDN 都不能触发 Copilot。完整的离线验收仍由 verify-offline 负责。
const services = [
    '(^|[^a-z0-9_-])(five-plus-one\\.(com|github\\.io)|r-l\\.ink)\\.*([^a-z0-9_.-]|$)',
    '(raw\\.githubusercontent\\.com|cdn\\.jsdelivr\\.net/gh)/five-plus-one/',
    '(^|[^a-z0-9_-])(marker-account|telemetry|ui-tools|updater|cloud-notices)\\.js([^a-z0-9_.-]|$)',
    '(^|[^a-z0-9_])(aimarker-(fast|pro)|API_(MODELS|ROUTING|NOTICES)_URL|MANIFEST_URL|UPDATE_CHECK_URL)([^a-z0-9_]|$)',
    'Marker(Account|ManagedAccount|Preset|Service|Wallet)|MARKER_(SERVICE|TOOLS)_ORIGIN|data-marker-(login|account)',
    'OfficialApi(Key|Line|Route|Routing|Connection|Endpoint|Fallback)|OfficialModel(Provider|Access|Catalog|Request|Cache)',
    'Official(Endpoint|Route|AccountId)|saveOfficialConnection|OFFICIAL_MODEL_CACHE',
    'Cloud[-_]?(Notice|Preset)|CloudVersion(Allowed|Policy|Update)',
    '(^|[^a-z0-9_])(GradingTelemetry|checkForUpdates?|uploadDiagnosticPackage)([^a-z0-9_]|$)'
].join('|');

function officialDependencies(tree) {
    // 仅扫描 Git 对象，包含无冲突的新文件。不要加载候选代码、读取工作区或运行文本转换器。
    const id = sha(read('rev-parse', '--verify', '--end-of-options', tree + '^{tree}'));
    const result = git(['grep', '--no-textconv', '--no-color', '-l', '-z', '-a', '-i', '-E', '-e', services,
        id, '--', 'src', 'build.js', 'scripts/katex-css.cjs', 'package.json', 'package-lock.json'],
        { accepted: [0, 1] });
    return result.stdout.split('\0').filter(Boolean).map(name => name.slice(id.length + 1));
}

module.exports = { officialDependencies };
