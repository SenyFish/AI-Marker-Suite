'use strict';

const { appendFileSync, readFileSync, readdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const tokenFields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'];
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

// CLI 的 totalNanoAiu 是实际用量。requests.cost 是高级请求倍率，不能用来推算 AI Credits。
function credits(metrics) {
    const units = count(metrics.totalNanoAiu);
    const status = metrics.aiCreditsStatus;
    if (units === null || status === 'unavailable') {
        return { aiCredits: null, aiCreditsStatus: 'unavailable' };
    }
    return {
        aiCredits: units / 1e9,
        aiCreditsStatus: status === 'complete' || status === 'partial' ? status : 'reported'
    };
}

function summarize(metrics) {
    // modelMetrics 已包含各代理的贡献。currentModel 只是当前配置，agentMetrics 不能重复累加。
    const models = Object.entries(metrics.modelMetrics).map(([id, entry]) => {
        const model = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(id) && !/^(?:gh[pousr]_|github_pat_|sk-)/i.test(id)
            ? id : null;
        const row = { model, requests: count(entry?.requests?.count) };
        for (const field of tokenFields) row[field] = count(entry?.usage?.[field]);
        row.totalTokens = row.inputTokens === null || row.outputTokens === null
            ? null : row.inputTokens + row.outputTokens;
        return { ...row, ...credits(entry ?? {}) };
    });
    const total = credits(metrics);
    for (const field of ['requests', ...tokenFields, 'totalTokens']) {
        total[field] = models.length && models.every(row => row[field] !== null)
            ? models.reduce((sum, row) => sum + row[field], 0) : null;
    }
    return { models, total };
}

function formatCredits({ aiCredits, aiCreditsStatus }) {
    if (aiCredits === null) return '未报告';
    const amount = aiCredits.toFixed(9).replace(/\.?0+$/, '');
    return aiCreditsStatus === 'partial' ? amount + '（已知小计）' : amount;
}

function render(call, index) {
    const lines = ['### 调用 ' + (index + 1), ''];
    if (call.error) lines.push('**用量记录异常**　' + call.error, '');
    if (!call.total) return lines.join('\n');
    lines.push('| 实际模型 | API 请求 | 输入 | 输出 | Token 合计 | 缓存读取 | 缓存写入 | 推理 | AI Credits |',
        '|:---|---:|---:|---:|---:|---:|---:|---:|---:|');
    for (const row of [...call.models, call.total]) {
        const cells = [row.requests, row.inputTokens, row.outputTokens, row.totalTokens,
            row.cacheReadTokens, row.cacheWriteTokens, row.reasoningTokens];
        const label = row === call.total ? '**本次合计**' : '`' + (row.model ?? '无效模型标识') + '`';
        lines.push('| ' + [label, ...cells.map(n => n === null ? '—' : n.toLocaleString('en-US')),
            formatCredits(row)].join(' | ') + ' |');
    }
    return lines.join('\n');
}

function readCall(file) {
    let metrics;
    try {
        metrics = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
        // JSON 解析错误可能包含原始内容，不写入公开日志或摘要。
        if (error.code === 'ENOENT') return { error: 'Copilot CLI 未生成用量文件。' };
        if (error instanceof SyntaxError) return { error: 'Copilot CLI 用量文件不是有效 JSON。' };
        throw error;
    }
    if (!metrics?.modelMetrics || typeof metrics.modelMetrics !== 'object' || Array.isArray(metrics.modelMetrics)) {
        const call = summarize({ modelMetrics: {}, totalNanoAiu: metrics?.totalNanoAiu, aiCreditsStatus: metrics?.aiCreditsStatus });
        return { ...call, error: 'Copilot CLI 未返回有效的分模型用量。' };
    }
    const call = summarize(metrics);
    if (!call.models.length || call.models.some(row => !row.model)) call.error = 'Copilot CLI 未返回有效的模型标识。';
    else if (call.total.totalTokens === null) call.error = 'Copilot CLI 未完整报告输入或输出 Token。';
    return call;
}

function report({ RUNNER_TEMP, GITHUB_STEP_SUMMARY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT }) {
    const dir = join(RUNNER_TEMP, 'copilot-raw');
    const calls = readdirSync(dir).sort().map(name => readCall(join(dir, name, 'usage.json')));
    if (!calls.length) throw Error('找不到 Copilot 调用记录');
    const record = { runId: GITHUB_RUN_ID, runAttempt: GITHUB_RUN_ATTEMPT, calls };
    writeFileSync(join(RUNNER_TEMP, 'copilot-usage.json'), JSON.stringify(record, null, 2) + '\n');
    const summary = [
        '## Copilot CLI 用量',
        ...calls.map(render),
        'Token 合计为输入与输出之和。缓存和推理是其中的明细。破折号表示 CLI 未提供该项。',
        'AI Credits 取自 CLI 的会话和模型统计。未报告不代表零消耗。'
    ];
    appendFileSync(GITHUB_STEP_SUMMARY, summary.join('\n\n') + '\n');
    for (const call of calls) {
        if (call.error) console.error('::error::' + call.error);
        if (call.total?.aiCreditsStatus === 'unavailable') console.warn('::warning::Copilot 未报告本次 AI Credits。');
        if (call.total?.aiCreditsStatus === 'partial') console.warn('::warning::本次 AI Credits 仅包含已知小计。');
    }
    if (calls.some(call => call.error)) throw Error('Copilot 用量记录不完整，详见运行摘要');
}

if (require.main === module) report(process.env);
module.exports = { summarize, render, report };
