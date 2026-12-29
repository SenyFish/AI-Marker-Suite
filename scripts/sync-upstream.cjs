'use strict';

// 合并时只写 Git 对象和临时索引。发布任务不检出候选树，也不运行其中的代码。
const { appendFileSync, mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { git, read, sha } = require('./sync/git.cjs');
const { officialDependencies } = require('./sync/official-dependencies.cjs');
const { applyResolution } = require('./sync/resolution.cjs');

const upstreamURL = 'https://github.com/five-plus-one/AI-Marker-Suite.git';
const dev = 'refs/heads/dev';
const retired = new Set([
    'src/core/marker-account.js', 'src/core/telemetry.js', 'src/core/ui-tools.js', 'src/core/updater.js',
    'src/core/cloud-notices.js', 'tests/cloud-notices.test.js',
    'tests/marker-account.test.js', 'tests/marker-presets.test.js', 'tests/model-catalog.test.js',
    'tests/telemetry.test.js', 'scripts/ci/install.cjs', 'scripts/ci/install.test.cjs',
    '.github/FUNDING.yml'
]);
// 这些验收页面操作本地版的供应商、快捷模型和双评控件。上游的工具页依赖已删除的服务。
const forkFiles = new Set([
    'README.md', 'tests/fixtures/api-endpoints.html', 'tests/fixtures/model-catalog.html',
    'tests/fixtures/dongni-multi-paper.html', 'tests/fixtures/dongni-point-scores.html',
    'tests/tools-platform-list.test.js'
]);
const protectedFiles = [
    '.github/workflows', '.github/actions', '.gitattributes', '.gitmodules', 'src/offline', 'scripts/sync',
    'scripts/sync-upstream.cjs', 'scripts/verify-offline.cjs', 'scripts/katex-css.cjs',
    'tests/sync-*.test.js', 'tests/offline*.test.js', 'tests/fixtures/offline-harness.js', 'tests/release-gates.test.js'
];

function editTree(tree, edit) {
    const directory = mkdtempSync(join(tmpdir(), 'marker-merge-'));
    try {
        const env = { GIT_INDEX_FILE: join(directory, 'index') };
        git(['read-tree', sha(tree)], { env });
        edit(env);
        return sha(git(['write-tree'], { env }).stdout.trim());
    } finally {
        rmSync(directory, { recursive: true });
    }
}

function inspect(base, upstream) {
    sha(base);
    sha(upstream);
    const parent = read('merge-base', base, upstream);
    if (parent === upstream) return { base, upstream, current: true, files: [] };

    const changed = read('diff', '--name-only', '--no-renames', parent, upstream, '--', ...protectedFiles);
    if (changed) throw Error('上游涉及本分支的同步或离线规则，请人工审查\n' + changed);

    const result = git(['merge-tree', '--write-tree', '--no-messages', '--name-only', '-z', base, upstream],
        { accepted: [0, 1] });
    const [rawTree, ...entries] = result.stdout.split('\0');
    const conflicts = entries.filter(file => file && !retired.has(file) && !forkFiles.has(file));
    if (result.status && !entries.some(Boolean)) throw Error('Git 未报告冲突路径，未更新 dev');
    const tree = editTree(rawTree, env => {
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
        syncPlatforms(base, parent, upstream, env);
    });
    const services = officialDependencies(tree);
    return { base, upstream, tree, conflicts, services, files: [...new Set([...conflicts, ...services])].sort() };
}

// 只跟进上游平台名称这一行。其余使用说明、离线约束、工作流文档均由本仓库维护。
function syncPlatforms(base, parent, upstream, env) {
    const file = 'README.md';
    const text = rev => git(['cat-file', 'blob', rev + ':' + file]).stdout;
    const list = md => /<summary>查看支持平台<\/summary>\s*\n([^\n]+。)/.exec(md)?.[1];
    if (![base, parent, upstream].every(id => read('ls-tree', id, '--', file))) return;
    const original = text(base);
    const old = list(text(parent));
    const next = list(text(upstream));
    if (!old || !next || old === next) return;
    if (list(original) !== old || /[<>&\x60\\[\]]|https?:/i.test(next)) {
        throw Error('平台清单与上游不一致或含有外部链接，请人工审查');
    }
    const hash = git(['hash-object', '-w', '--stdin'], { input: original.replace(old, () => next) }).stdout.trim();
    git(['update-index', '--cacheinfo', '100644', sha(hash), file], { env });
}

function candidate(base, upstream, resolution) {
    const plan = inspect(base, upstream);
    if (resolution && !plan.files.length) throw Error('无需 Copilot，拒绝额外修改');
    if (plan.current) return base;
    let tree = plan.tree;
    if (plan.files.length) {
        if (!resolution) throw Error('合并冲突或五加一官方服务依赖仍需修复，未更新 dev\n' + plan.files.join('\n'));
        tree = editTree(tree, env => applyResolution(plan, resolution, env));
        const services = officialDependencies(tree);
        if (services.length) throw Error('仍有五加一官方服务依赖，未更新 dev\n' + services.join('\n'));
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

function fetchUpstream(base, expected) {
    if (read('rev-parse', 'HEAD') !== sha(base)) throw Error('检出的 dev 与触发事件不一致');
    git(['fetch', '--no-tags', '--no-recurse-submodules', upstreamURL, dev]);
    const upstream = sha(read('rev-parse', 'FETCH_HEAD'));
    if (expected && upstream !== sha(expected)) throw Error('上游 dev 已更新，未使用过期的合并方案');
    return upstream;
}

function prepare(base, resolution, expected) {
    const upstream = fetchUpstream(base, expected);
    const commit = candidate(base, upstream, resolution);
    console.error('本地 dev ' + base + '\n上游 dev ' + upstream + '\n待验证提交 ' + commit);
    return commit;
}

function publish(base, tested, resolution) {
    sha(tested);
    if (!/^https:\/\/github\.com\/SenyFish\/AI-Marker-Suite(?:\.git)?$/i.test(read('config', '--get', 'remote.origin.url'))) {
        throw Error('origin 并非本分支的仓库，拒绝推送');
    }
    const commit = prepare(base, resolution);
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
    const { RESOLUTION, UPSTREAM_SHA, GITHUB_OUTPUT } = process.env;
    const mode = process.argv[2];
    if (mode === 'inspect' || mode === 'repair') {
        const plan = inspect(GITHUB_SHA, fetchUpstream(GITHUB_SHA, UPSTREAM_SHA));
        if (mode === 'inspect') {
            console.log('上游 dev ' + plan.upstream);
            if (plan.current) console.log('上游 dev 已同步，无需合并。');
            else console.log('合并冲突', plan.conflicts, '五加一服务依赖', plan.services);
            appendFileSync(GITHUB_OUTPUT, 'upstream=' + plan.upstream + '\nrepair=' + Boolean(plan.files.length) + '\n');
        } else {
            if (!plan.files.length) throw Error('没有合并冲突或五加一官方服务依赖，禁止调用 Copilot');
            const resolution = require('./sync/copilot.cjs').repair(plan);
            const commit = candidate(GITHUB_SHA, plan.upstream, resolution);
            console.log('Copilot 修复已通过源码预检，待验证提交 ' + commit);
            appendFileSync(GITHUB_OUTPUT, 'resolution=' + resolution + '\n');
        }
    } else if (mode === 'prepare') console.log(prepare(GITHUB_SHA, RESOLUTION, UPSTREAM_SHA));
    else if (mode === 'publish') publish(GITHUB_SHA, TESTED_COMMIT, RESOLUTION);
    else throw Error('请指定 inspect、repair、prepare 或 publish');
}

module.exports = { inspect, candidate, prepare, publish, retired, upstreamURL };
