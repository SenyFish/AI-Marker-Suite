'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');
const { upstreamURL } = require('../scripts/sync-upstream.cjs');

const script = path.resolve(__dirname, '../scripts/sync-upstream.cjs');
const repository = 'SenyFish/AI-Marker-Suite';
const origin = 'https://github.com/' + repository;

// 真实 Git 分支、对象和推送。两个远端均映射到临时目录，测试进程只允许 file 协议。
function repo(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-sync-test-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const cwd = path.join(root, 'work');
    fs.mkdirSync(cwd);
    const env = {
        ...process.env, GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_GLOBAL: path.join(root, 'no-global'),
        GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GITHUB_REPOSITORY: repository,
        GITHUB_REF: 'refs/heads/dev', GITHUB_EVENT_NAME: 'schedule'
    };
    for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CONFIG_COUNT']) delete env[name];
    function run(cmd, args, extra = {}) {
        const r = spawnSync(cmd, args, { cwd, env: { ...env, ...extra }, windowsHide: true, encoding: 'utf8' });
        if (r.error) throw r.error;
        if (r.status !== 0) throw Error(r.stderr || r.stdout || '非零退出状态 ' + r.status);
        return r.stdout.trim();
    }
    const git = (...args) => run('git', args);
    const sync = (mode, base, tested, extra) => run(process.execPath, [script, mode],
        { GITHUB_SHA: base, TESTED_COMMIT: tested, ...extra });
    function commit(files) {
        for (const [name, content] of Object.entries(files)) {
            const file = path.join(cwd, name);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            if (content === null) fs.unlinkSync(file);
            else fs.writeFileSync(file, content + '\n');
        }
        git('add', '-A');
        git('commit', '-qm', 'fixture');
        return git('rev-parse', 'HEAD');
    }
    git('init', '-q', '-b', 'dev');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.invalid');
    for (const [name, url] of [['origin', origin], ['upstream', upstreamURL]]) {
        const remote = path.join(root, name + '.git');
        git('init', '--bare', '-q', '-b', 'dev', remote);
        git('config', 'url.' + pathToFileURL(remote).href + '.insteadOf', url);
        git('remote', 'add', name, url);
    }
    const common = commit({
        'README.md': 'upstream', 'src/core/telemetry.js': 'old',
        'src/core/score.js': 'one', 'src/core/config.js': "VERSION: '1',\n\nCHANNELS: {}"
    });
    git('push', 'upstream', 'HEAD:dev');
    const base = commit({
        'README.md': 'local', 'src/core/telemetry.js': null, 'src/core/score.js': 'local scoring',
        'src/core/config.js': "VERSION: '1',\n\nDEFAULT_MODEL: 'deepseek-flash'"
    });
    git('push', 'origin', 'HEAD:dev');
    const head = remote => git('ls-remote', remote, 'refs/heads/dev').split('\t')[0];
    function advance(files) {
        git('switch', '--detach', '-q', head('upstream'));
        const id = commit(files);
        git('push', 'upstream', 'HEAD:dev');
        git('switch', '-q', 'dev');
        return id;
    }
    return { base, common, git, sync, advance, head, commit };
}

test('同步生成可重复的双亲提交，保留已删除模块与本地说明，验证后只推进 fork', t => {
    const { base, common, git, sync, advance, head } = repo(t);
    assert.equal(sync('prepare', base), base);
    assert.equal(head('upstream'), common);
    const next = advance({
        'README.md': 'new upstream', 'src/core/telemetry.js': 'new tracker',
        'src/core/config.js': "VERSION: '2',\n\nCHANNELS: {}",
        'src/adapters/example/adapter.js': 'added'
    });
    const result = sync('prepare', base);
    assert.notEqual(result, base);
    assert.equal(result, sync('prepare', base));
    assert.equal(git('show', '-s', '--format=%P', result), base + ' ' + next);
    assert.equal(git('show', result + ':README.md'), 'local');
    assert.equal(git('ls-tree', '--name-only', result, '--', 'src/core/telemetry.js'), '');
    assert.equal(git('show', result + ':src/core/config.js'), "VERSION: '2',\n\nDEFAULT_MODEL: 'deepseek-flash'");
    assert.equal(git('show', result + ':src/adapters/example/adapter.js'), 'added');
    assert.equal(head('origin'), base);
    assert.equal(git('status', '--porcelain'), '');
    assert.throws(() => sync('publish', base, next), /测试结果不一致/);
    assert.throws(() => sync('publish', base, result, { GITHUB_EVENT_NAME: 'push' }), /仅允许/);
    assert.throws(() => sync('publish', base, result, { GITHUB_REPOSITORY: 'five-plus-one/AI-Marker-Suite' }), /仅允许/);
    assert.throws(() => sync('publish', base, result, { GITHUB_REF: 'refs/heads/other' }), /仅允许/);
    assert.equal(head('origin'), base);
    sync('publish', base, result);
    assert.equal(head('origin'), result);
    assert.equal(head('upstream'), next);
    git('switch', '--detach', '-q', result);
    assert.equal(sync('prepare', result), result);
});

test('共享代码冲突或上游修改离线规则时不覆盖 fork', t => {
    const { base, advance, sync, head, git } = repo(t);
    advance({ 'src/core/score.js': 'conflicting scoring' });
    assert.throws(() => sync('prepare', base), /合并冲突[\s\S]*score\.js/);
    advance({ '.github/workflows/test.yml': 'wrong', 'src/offline/providers.js': 'wrong' });
    assert.throws(() => sync('prepare', base), /人工审查[\s\S]*workflows[\s\S]*providers/);
    assert.equal(head('origin'), base);
    assert.equal(git('status', '--porcelain'), '');
});

test('测试期间上游更新或本地 dev 前进时禁止推送过期结果', t => {
    const { base, advance, sync, head, git, commit } = repo(t);
    advance({ 'adapter.js': 'new' });
    const tested = sync('prepare', base);
    advance({ 'adapter.js': 'newer' });
    assert.throws(() => sync('publish', base, tested), /测试结果不一致/);
    const current = sync('prepare', base);
    const newer = commit({ 'work.js': 'newer local' });
    git('push', 'origin', 'HEAD:dev');
    git('switch', '--detach', '-q', base);
    assert.throws(() => sync('publish', base, current), /本分支已更新/);
    assert.equal(head('origin'), newer);
});
