'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const detector = require.resolve('../scripts/sync/official-dependencies.cjs');

// 真实的临时 Git 树，不依赖上游分支或本地远端。
function fixture(t) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-dependencies-'));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(cwd, '.git/no-global'), GIT_CONFIG_NOSYSTEM: '1' };
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CONFIG_COUNT']) delete env[key];
    const options = { cwd, env, encoding: 'utf8', windowsHide: true, stdio: 'pipe' };
    const git = (...args) => execFileSync('git', args, options).trim();
    git('init', '-q');
    function create(files) {
        for (const [name, text] of Object.entries(files)) {
            const file = path.join(cwd, name);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, text + '\n');
        }
        git('add', '-A');
        return git('write-tree');
    }
    function scan(id) {
        const command = 'console.log(JSON.stringify(require(process.argv[1]).officialDependencies(process.argv[2])))';
        return JSON.parse(execFileSync(process.execPath, ['-e', command, detector, id], options));
    }
    return { create, scan };
}

test('按指定 Git 树检查云公告和账号入口，包括未冲突的新文件，不执行候选代码', t => {
    const { create, scan } = fixture(t);
    const services = {
        'build.js': "throw Error('不应执行'); const modules = ['cloud-notices.js'];",
        'src/core/cloud-notices.js': 'function refreshCloudNotices() {}',
        'src/core/config.js': 'const API_NOTICES_URL = makeUrl();',
        'src/core/main.js': 'if (!ensureCloudVersionAllowed()) return;',
        'src/core/ui-button.js': "panel.querySelector('#cloud-notice-banners');",
        'src/core/ui-settings.js': 'bindMarkerAccountControls();',
        'src/core/ai-engine.js': 'refreshOfficialModelCatalog();',
        'src/core/新服务.js': "fetch('https://api.aimarking.FIVE-PLUS-ONE.com/v1/endpoint');",
        'src/adapters/demo/adapter.js': 'GradingTelemetry.record();',
        'package-lock.json': '{"resolved":"https://five-plus-one.github.io/plugin.tgz"}'
    };
    const id = create(services);
    const clean = create(Object.fromEntries(Object.keys(services).map(key => [key, 'removed'])));
    assert.deepEqual(scan(id), Object.keys(services).sort());
    assert.deepEqual(scan(clean), []);
    assert.throws(() => scan('missing-ref'), /rev-parse/);
});

test('本地版迁移、黑名单、文档、第三方模型和一般离线违规均不触发官方依赖修复', t => {
    const { create, scan } = fixture(t);
    const id = create({
        'package.json': '{"author":"5plus1","dependencies":{"@fiveplusone/embedded-ui":"file:vendor/ui.tgz"}}',
        'README.md': '原项目 https://aimarking.five-plus-one.com/',
        'tests/offline.test.js': "assert.throws(() => checkText('', 'https://r-l.ink/contact'));",
        'src/core/config.js': "const CHANGELOG = ['【移除】五加一官方 API 与云端公告'];",
        'src/core/ai-engine.js': 'if (/five-plus-one\\.(?:com|github\\.io)/i.test(url.hostname)) throw Error();',
        'src/offline/providers.js': 'const legacy = /^(?:5plus1(?:官方|API)?|fiveplusone)$/i;',
        'src/core/local.js': "const endpoints = ['https://api.deepseek.com', 'https://api.moonshot.cn', 'http://localhost:8000/v1'];",
        'src/adapters/demo/adapter.js': "checkForUpdatedScores('https://foo.five-plus-one.com.example.org');",
        'src/core/custom.js': "const ASSET_MANIFEST_URL = 'https://other-five-plus-one.com/custom-telemetry.js';",
        'src/core/broken.js': "fetch('https://cdn.jsdelivr.net/npm/foo'); ???"
    });
    assert.deepEqual(scan(id), []);
});
