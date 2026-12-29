'use strict';

// Copilot 只返回选择及少量逐字修改。候选仓库没有写权限，也不能提供路径、命令或任意 Git 补丁。
const { createHash } = require('node:crypto');
const { git, read, sha } = require('./git.cjs');

const sourceFile = /^(?:build\.js|package(?:-lock)?\.json|src\/(?:core|adapters)\/(?:[\p{L}\p{N}_-]+\/)*[\p{L}\p{N}_.-]+\.js)$/u;
const markers = /^(?:<{7}|={7}|>{7}|\|{7})(?: |$)/m;

function blob(tree, file) {
    const entry = read('ls-tree', tree, '--', file);
    if (!entry) return null;
    if (!entry.startsWith('100644 blob ')) throw Error('只能修复普通文件 ' + file);
    const value = git(['cat-file', 'blob', tree + ':' + file]).stdout;
    if (/[\0\uFFFD]/.test(value)) throw Error('需要 UTF-8 文本 ' + file);
    return value;
}

// 用 Git 生成的行区间重放修改。模型只能选用本次比较中的块，不解析模型提供的补丁头。
function changes(base, tree, files) {
    const review = [];
    for (const file of files) {
        if (!sourceFile.test(file)) throw Error('超出 Copilot 可修复范围，请人工审查 ' + file);
        const local = blob(base, file);
        const merged = blob(tree, file);
        const diff = git(['diff', '--no-color', '--no-renames', '--no-textconv', '--no-ext-diff',
            '--unified=1', base, tree, '--', file]).stdout;
        const hunks = diff.split(/(?=^@@ -\d)/m).slice(1).map((text, index) => {
            const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
            if (!match) throw Error('无法解析修改区间 ' + file);
            const [, a, n = '1', b, m = '1'] = match;
            const start = Number(a) - (n === '0' ? 0 : 1);
            const from = Number(b) - (m === '0' ? 0 : 1);
            return { id: index + 1, start, count: Number(n), from, length: Number(m), text };
        });
        if (!hunks.length) throw Error('合并不涉及可修复的文本变更，请人工审查 ' + file);
        review.push({ file, local, merged, hunks });
    }
    return review;
}

function describe(review) {
    return review.map(({ file, hunks }) => '\nFILE ' + file + ' (' + hunks.length + ' hunks)\n' +
        hunks.map(h => 'HUNK ' + h.id + '\n' + h.text).join('')).join('');
}

function resolveFile({ local, merged, hunks, file }, answer) {
    const { take, keep, edits = [] } = answer;
    if (!Array.isArray(take) || !Array.isArray(keep) || !Array.isArray(edits) ||
        [...take, ...keep].length !== hunks.length || !hunks.every(h => take.includes(h.id) !== keep.includes(h.id))) {
        throw Error('Copilot 必须为每个修改块明确选择一次 ' + file);
    }
    const lines = (local ?? '').split(/(?<=\n)/);
    const result = (merged ?? '').split(/(?<=\n)/);
    for (const h of hunks.toReversed()) {
        if (take.includes(h.id)) lines.splice(h.start, h.count, ...result.slice(h.from, h.from + h.length));
    }
    let value = lines.join('');
    for (const { find, replace } of edits) {
        if (typeof find !== 'string' || !find || typeof replace !== 'string' ||
            !value.includes(find) || value.indexOf(find) !== value.lastIndexOf(find)) {
            throw Error('Copilot 修复内容未唯一匹配 ' + file);
        }
        value = value.replace(find, () => replace);
    }
    if (markers.test(value) || value.includes('\0')) throw Error('仍有冲突标记或无效文本 ' + file);
    if (value === '' && local !== null) throw Error('禁止清空现有文件 ' + file);
    return value;
}

function resolutionKey(plan, review) {
    return createHash('sha256').update(plan.base + plan.upstream + plan.tree + describe(review)).digest('hex');
}

function encode(plan, review, answers) {
    return Buffer.from(JSON.stringify({ key: resolutionKey(plan, review), answers })).toString('base64');
}

function applyResolution(plan, encoded, env) {
    const review = changes(plan.base, plan.tree, plan.files);
    const { key, answers } = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    if (key !== resolutionKey(plan, review)) throw Error('修复对应的合并输入已改变，未更新 dev');
    if (!Array.isArray(answers) || answers.length !== review.length) throw Error('Copilot 修复文件清单不符');
    for (const item of review) {
        const answer = answers.find(entry => entry.file === item.file);
        if (!answer) throw Error('缺少 Copilot 修复 ' + item.file);
        const value = resolveFile(item, answer);
        if (value === '') {
            git(['update-index', '--force-remove', '--', item.file], { env });
        } else {
            const id = sha(git(['hash-object', '-w', '--stdin'], { input: value }).stdout.trim());
            git(['update-index', '--add', '--cacheinfo', '100644', id, item.file], { env });
        }
    }
}

module.exports = { changes, describe, resolveFile, encode, applyResolution };
