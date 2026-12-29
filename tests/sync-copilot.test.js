'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { parseAnswer, repair } = require('../scripts/sync/copilot.cjs');
const { changes, resolveFile } = require('../scripts/sync/resolution.cjs');

test('Copilot 只接收与冲突或官方依赖有关的源码路径，不运行越权操作', () => {
    assert.throws(() => repair({ files: [] }), /无需 Copilot/);
    for (const path of ['.github/workflows/a.yml', 'tests/foo.test.js', 'scripts/verify-offline.cjs',
        'src/offline/providers.js', 'scripts/sync/copilot.cjs', 'src/core/../../unsafe.js', 'src/core/x.js\n']) {
        assert.throws(() => changes('', '', [path]), /超出 Copilot/);
    }
    assert.throws(() => parseAnswer('Merge complete'), /有效的 JSON/);
    assert.deepEqual(parseAnswer('[{"file":"build.js"}]'), [{ file: 'build.js' }]);
});

test('依次处理增删行及混合冲突，逐字应用唯一匹配，保留末尾换行', () => {
    const review = {
        file: 'src/core/score.js',
        local: 'old\nlocal\nmore\nremove\n',
        merged: 'new\nextra\nupstream\nmore\n',
        hunks: [
            { id: 1, start: 0, count: 1, from: 0, length: 2 },
            { id: 2, start: 1, count: 1, from: 2, length: 1 },
            { id: 3, start: 3, count: 1, from: 4, length: 0 }
        ]
    };
    const choice = { keep: [2], take: [1, 3] };
    const edits = [{ find: 'local', replace: 'both $&' }];
    assert.equal(resolveFile(review, { ...choice, edits }), 'new\nextra\nboth $&\nmore\n');
    assert.throws(() => resolveFile(review, { ...choice, keep: [2, 2] }), /明确选择/);
    assert.throws(() => resolveFile(review, { ...choice, take: [1, 2] }), /明确选择/);
    for (const find of ['missing', 'e', '']) {
        assert.throws(() => resolveFile(review, { ...choice, edits: [{ find, replace: '' }] }), /未唯一匹配/);
    }
});

test('仅独立修复任务获得 Copilot 授权，普通推送及验证和发布任务均不调用模型', () => {
    const workflow = readFileSync(join(__dirname, '../.github/workflows/sync-upstream.yml'), 'utf8');
    const [inspect, repair, verify, publish] = workflow.split(/\n  (?:repair|verify|publish):\r?\n/);
    assert.match(inspect, /workflow_dispatch/);
    assert.match(inspect, /sync-upstream\.cjs inspect/);
    assert.match(repair, /if: needs\.inspect\.outputs\.repair == 'true'/);
    assert.match(repair, /copilot-requests: write/);
    assert.match(repair, /persist-credentials: false/);
    assert.match(repair, /GITHUB_TOKEN: \$\{\{ github\.token \}\}/);
    assert.doesNotMatch(repair, /contents: write|secrets\.|git checkout|npm test/);
    assert.doesNotMatch(inspect + verify + publish, /copilot-requests|@github\/copilot|sync-upstream\.cjs repair/);
    assert.match(verify, /needs\.repair\.result == 'success'/);
    assert.match(verify, /needs\.repair\.result == 'skipped'/);
    assert.match(verify, /\$\{UPSTREAM_SHA:\?/);
    assert.match(verify, /\$\{NEEDS_REPAIR:\?/);
    assert.match(verify, /\$\{RESOLUTION:\?/);
    assert.match(verify, /RESOLUTION: \$\{\{ needs\.repair\.outputs\.resolution \}\}/);
    assert.match(publish, /RESOLUTION: \$\{\{ needs\.verify\.outputs\.resolution \}\}/);
});
