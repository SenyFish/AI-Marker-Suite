'use strict';

const { spawnSync } = require('node:child_process');
const { appendFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { changes, describe, encode } = require('./resolution.cjs');

function parseAnswer(output) {
    const text = output.trim();
    const fenced = /^```(?:json)?\s*([\s\S]+?)\s*```$/i.exec(text);
    try {
        return JSON.parse(fenced ? fenced[1] : text);
    } catch {
        throw Error('Copilot 未返回有效的 JSON 合并方案，未更新 dev');
    }
}

function repair(plan) {
    if (!plan.files.length) throw Error('当前合并无需 Copilot');
    const { GITHUB_TOKEN, RUNNER_TEMP, GITHUB_OUTPUT, PATH } = process.env;
    if (!GITHUB_TOKEN || !RUNNER_TEMP || !GITHUB_OUTPUT) throw Error('缺少 GitHub Actions 的 Copilot 请求授权或运行目录');
    const review = changes(plan.base, plan.tree, plan.files);
    const root = mkdtempSync(join(tmpdir(), 'marker-copilot-'));
    try {
        // 不检出上游，不加载其配置、插件、指令或工具。只提供有关文件的差异。
        const cwd = join(root, 'review');
        const home = join(root, 'home');
        mkdirSync(cwd);
        mkdirSync(home);
        writeFileSync(join(cwd, 'changes.diff'), describe(review));
        const instructions = readFileSync(join(__dirname, 'merge-instructions.md'), 'utf8');
        const files = review.map(item => item.file + ' (' + item.hunks.length + ')').join('\n');
        // 统计与模型回答分开。即使修复失败，后续步骤也能读取本次调用的实际用量。
        const usageDir = join(RUNNER_TEMP, 'copilot-raw');
        mkdirSync(usageDir, { recursive: true });
        const usageFile = join(mkdtempSync(join(usageDir, 'call-' + Date.now() + '-')), 'usage.json');
        appendFileSync(GITHUB_OUTPUT, 'copilot_started=true\n');
        const result = spawnSync(join(RUNNER_TEMP, 'copilot', 'node_modules', '.bin', 'copilot'), [
            '--no-auto-update', '--no-custom-instructions', '--disable-builtin-mcps', '--disallow-temp-dir',
            '--no-ask-user', '--sync-session=off', '--disable-client-telemetry', '--available-tools=view',
            '--deny-tool=shell,write,url,memory', '--no-color', '--silent', '--stream=off',
            '--usage-output-file', usageFile,
            '-p', instructions + '\n待处理文件和块数\n' + files + '\n仅供审查的代码差异见 @changes.diff'
        ], {
            cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
            env: { PATH, HOME: home, COPILOT_HOME: join(home, '.copilot'), COPILOT_PLUGIN_DIR_ONLY: 'true',
                CI: 'true', GITHUB_TOKEN }
        });
        if (result.error) throw Error('Copilot CLI 执行失败 ' + result.error.code);
        if (result.status !== 0) {
            // CLI 的错误输出可能回显提交内容。只将进程状态和 HTTP 错误码放入公开日志。
            const http = /\bHTTP(?:\/\d(?:\.\d)?)?\s+([45]\d{2})\b/i.exec(result.stderr);
            const status = result.signal ? '信号 ' + result.signal : '退出码 ' + result.status;
            throw Error('Copilot CLI 失败，' + status + (http ? '，HTTP ' + http[1] : ''));
        }
        return encode(plan, review, parseAnswer(result.stdout));
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

module.exports = { repair, parseAnswer };
