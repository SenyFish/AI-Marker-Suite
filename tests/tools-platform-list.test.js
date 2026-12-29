'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { ADAPTERS } = require('./_adapter-matrix.js');

// 本地版在 README 发布支持列表，没有上游的联网工具页及「关于」弹窗。
function platforms() {
    const md = readFileSync(join(__dirname, '..', 'README.md'), 'utf8');
    const match = /<summary>查看支持平台<\/summary>\s*\n([^\n]+)。/.exec(md);
    assert.ok(match, '缺少支持平台名单');
    return match[1].split('、').map(item => item.trim());
}

test('本地版支持列表没有空项或重复项，覆盖最新适配的平台', () => {
    const names = platforms();
    assert.equal(new Set(names).size, names.length);
    assert.ok(names.every(Boolean));
    assert.ok(names.includes(ADAPTERS.at(-1).name), 'README 应包含最新加入矩阵的平台');
});

test('平台名称可直接嵌入页面模板', () => {
    for (const name of platforms()) assert.doesNotMatch(name, /[<>&"'\x60\\]/);
});
