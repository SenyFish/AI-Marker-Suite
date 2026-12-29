'use strict';

const { spawnSync } = require('node:child_process');

function git(args, { env, input, accepted = [0] } = {}) {
    const result = spawnSync('git', args, {
        env: { ...process.env, ...env }, encoding: 'utf8', windowsHide: true, input,
        maxBuffer: 32 * 1024 * 1024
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

module.exports = { git, read, sha };
