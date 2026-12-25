'use strict';

// 合并时只写 Git 对象和临时索引。发布任务不检出候选树，也不运行其中的代码。
const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const upstreamURL = 'https://github.com/five-plus-one/AI-Marker-Suite.git';
const dev = 'refs/heads/dev';
const retired = new Set([
    'src/core/marker-account.js', 'src/core/telemetry.js', 'src/core/ui-tools.js', 'src/core/updater.js',
    'tests/marker-account.test.js', 'tests/marker-presets.test.js', 'tests/model-catalog.test.js',
    'tests/telemetry.test.js', 'scripts/ci/install.cjs', 'scripts/ci/install.test.cjs',
    '.github/FUNDING.yml'
]);
// 两个验收页面已完整改为本地接口和工作流测试，保留其在浏览器矩阵中的原名称。
const forkFiles = new Set(['README.md', 'tests/fixtures/api-endpoints.html', 'tests/fixtures/model-catalog.html']);
const protectedFiles = [
    '.github/workflows', '.github/actions', '.gitattributes', '.gitmodules', 'src/offline',
    'scripts/sync-upstream.cjs', 'scripts/verify-offline.cjs', 'scripts/katex-css.cjs',
    'tests/sync-upstream.test.js', 'tests/offline*.test.js', 'tests/fixtures/offline-harness.js'
];

function git(args, { env, accepted = [0] } = {}) {
    const result = spawnSync('git', args, {
        env: { ...process.env, ...env }, encoding: 'utf8', windowsHide: true
    });
    if (result.error) throw result.error;
    if (!accepted.includes(result.status)) throw Error('git ' + args[0] + ' 失败\n' + result.stderr.trim());
    return result;
}

function read(...args) {
    return git(args).stdout.trim();
}

function sha(value) {
    if (!/^[a-f0-9]{40}$/.test(value)) throw Error('需要完整的 Git 提交 SHA');
    return value;
}

function candidate(base, upstream) {
    sha(base);
    sha(upstream);
    const parent = read('merge-base', base, upstream);
    if (parent === upstream) return base;

    const changed = read('diff', '--name-only', '--no-renames', parent, upstream, '--', ...protectedFiles);
    if (changed) throw Error('上游涉及本分支的同步或离线规则，请人工审查\n' + changed);

    const result = git(['merge-tree', '--write-tree', '--no-messages', '--name-only', '-z', base, upstream],
        { accepted: [0, 1] });
    const [rawTree, ...entries] = result.stdout.split('\0');
    const conflicts = entries.filter(Boolean);
    const unexpected = conflicts.filter(file => !retired.has(file) && !forkFiles.has(file));
    if (unexpected.length || (result.status && !conflicts.length)) {
        throw Error('合并冲突，未更新 dev\n' + unexpected.join('\n'));
    }

    const directory = mkdtempSync(join(tmpdir(), 'marker-merge-'));
    let tree;
    try {
        const env = { GIT_INDEX_FILE: join(directory, 'index') };
        git(['read-tree', sha(rawTree)], { env });
        const removed = read('ls-tree', '-r', '--name-only', rawTree, '--', ...retired).split('\n').filter(Boolean);
        if (removed.length) {
            if (read('ls-tree', '-r', '--name-only', base, '--', ...removed)) {
                throw Error('本分支已重新引入停用文件，请检查清单');
            }
            console.error('保留离线版的删除记录\n' + removed.join('\n'));
            git(['update-index', '--force-remove', '--', ...removed], { env });
        }
        const owned = read('ls-tree', '-r', '--name-only', base, '--', ...forkFiles).split('\n').filter(Boolean);
        if (owned.length) git(['restore', '--source=' + base, '--staged', '--', ...owned], { env });
        tree = git(['write-tree'], { env }).stdout.trim();
    } finally {
        rmSync(directory, { recursive: true });
    }

    // 用两个父提交确定时间，令只读验证和写入任务独立生成完全相同的合并提交。
    const date = String(Math.max(...[base, upstream].map(id => Number(read('show', '-s', '--format=%ct', id)))) + 1) + ' +0000';
    const name = 'github-actions[bot]';
    const email = '41898282+github-actions[bot]@users.noreply.github.com';
    const env = {
        GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_COMMITTER_DATE: date
    };
    return sha(git(['commit-tree', tree, '-p', base, '-p', upstream,
        '-m', 'chore(sync): 合并上游 dev ' + upstream.slice(0, 12)], { env }).stdout.trim());
}

function prepare(base) {
    if (read('rev-parse', 'HEAD') !== sha(base)) throw Error('检出的 dev 与触发事件不一致');
    git(['fetch', '--no-tags', '--no-recurse-submodules', upstreamURL, dev]);
    const upstream = sha(read('rev-parse', 'FETCH_HEAD'));
    const commit = candidate(base, upstream);
    console.error('本地 dev ' + base + '\n上游 dev ' + upstream + '\n待验证提交 ' + commit);
    return commit;
}

function publish(base, tested) {
    sha(tested);
    if (!/^https:\/\/github\.com\/SenyFish\/AI-Marker-Suite(?:\.git)?$/i.test(read('config', '--get', 'remote.origin.url'))) {
        throw Error('origin 并非本分支的仓库，拒绝推送');
    }
    const commit = prepare(base);
    if (commit === base || commit !== tested) throw Error('候选提交和测试结果不一致，未更新 dev');
    if (read('ls-remote', '--exit-code', 'origin', dev).split('\t')[0] !== base) {
        throw Error('测试期间本分支已更新，未推送过期提交');
    }
    git(['push', 'origin', commit + ':' + dev]);
    console.log('已合并通过测试的提交 ' + commit);
}

if (require.main === module) {
    const { GITHUB_REPOSITORY, GITHUB_REF, GITHUB_EVENT_NAME, GITHUB_SHA, TESTED_COMMIT } = process.env;
    if (GITHUB_REPOSITORY !== 'SenyFish/AI-Marker-Suite' || GITHUB_REF !== dev ||
        !['schedule', 'workflow_dispatch'].includes(GITHUB_EVENT_NAME)) {
        throw Error('仅允许在 SenyFish/AI-Marker-Suite 的 dev 上执行同步');
    }
    if (process.argv[2] === 'prepare') console.log(prepare(GITHUB_SHA));
    else if (process.argv[2] === 'publish') publish(GITHUB_SHA, TESTED_COMMIT);
    else throw Error('请指定 prepare 或 publish');
}

module.exports = { candidate, prepare, publish, retired, upstreamURL };
