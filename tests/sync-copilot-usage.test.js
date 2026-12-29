'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { summarize, render } = require('../scripts/sync/copilot-usage.cjs');

const script = require.resolve('../scripts/sync/copilot-usage.cjs');
const root = path.join(__dirname, '..');

function runReport(t, calls) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marker-usage-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const summary = path.join(dir, 'summary.md');
    fs.writeFileSync(summary, '已有摘要\n');
    for (const [index, input] of calls.entries()) {
        const source = path.join(dir, 'copilot-raw', 'call-' + index);
        fs.mkdirSync(source, { recursive: true });
        if (input !== null) fs.writeFileSync(path.join(source, 'usage.json'),
            typeof input === 'string' ? input : JSON.stringify(input));
    }
    const result = spawnSync(process.execPath, [script], {
        encoding: 'utf8', windowsHide: true,
        env: { ...process.env, RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: summary,
            GITHUB_RUN_ID: '65789', GITHUB_RUN_ATTEMPT: '2' }
    });
    if (result.error) throw result.error;
    return {
        status: result.status, logs: result.stdout + result.stderr,
        summary: fs.readFileSync(summary, 'utf8'),
        record: JSON.parse(fs.readFileSync(path.join(dir, 'copilot-usage.json'), 'utf8'))
    };
}

function metric(inputTokens, outputTokens, units, status) {
    return {
        requests: { count: 2, cost: 12.5 },
        usage: { inputTokens, outputTokens, cacheReadTokens: 20, cacheWriteTokens: 5, reasoningTokens: 8 },
        totalNanoAiu: units, aiCreditsStatus: status
    };
}

test('按实际模型统计 Token，使用会话 AI Credits，忽略末次请求、默认模型及嵌套代理的重复明细', t => {
    const input = {
        currentModel: 'not-actually-used', lastCallInputTokens: 6, totalPremiumRequestCost: 99,
        totalNanoAiu: 1234567890, aiCreditsStatus: 'complete',
        modelMetrics: {
            'model-a': metric(2000, 300, 200000000, 'complete'),
            'model-b': metric(400, 123, 1034567890, 'complete')
        },
        agentMetrics: { main: { agentDisplayName: 'private-task', modelMetrics: { 'model-a': metric(2000, 300, 1) } } },
        codeChanges: { filesModified: ['private-file'] }, prompt: 'private-prompt'
    };
    const { status, logs, summary, record } = runReport(t, [input]);
    assert.equal(status, 0, logs);
    assert.equal(record.runId, '65789');
    assert.equal(record.runAttempt, '2');
    assert.deepEqual(record.calls[0].models.map(row => row.model), ['model-a', 'model-b']);
    assert.deepEqual(record.calls[0].total, {
        requests: 4, inputTokens: 2400, outputTokens: 423, totalTokens: 2823, cacheReadTokens: 40,
        cacheWriteTokens: 10, reasoningTokens: 16, aiCredits: 1.23456789, aiCreditsStatus: 'complete'
    });
    assert.match(summary, /^已有摘要\n## Copilot CLI 用量/);
    assert.match(summary, /model-a.*2,000.*300.*2,300.*0\.2/);
    assert.match(summary, /model-b.*400.*123.*523.*1\.03456789/);
    assert.match(summary, /本次合计.*2,823.*1\.23456789/);
    assert.doesNotMatch(summary + JSON.stringify(record) + logs, /private-|not-actually-used|12\.5|agentMetrics/);
});

test('不同调用分开记录，额度为零、部分小计和不可用的语义不同', t => {
    const calls = [['complete', 0], ['partial', 1], ['unavailable', 0]].map(([aiCreditsStatus, totalNanoAiu]) => ({
        totalNanoAiu, aiCreditsStatus, modelMetrics: { fast: metric(35, 10, totalNanoAiu, aiCreditsStatus) }
    }));
    const { status, logs, summary, record } = runReport(t, calls);
    assert.equal(status, 0, logs);
    assert.deepEqual(record.calls.map(row => row.total.aiCredits), [0, 1e-9, null]);
    assert.deepEqual(record.calls.map(row => row.total.aiCreditsStatus), ['complete', 'partial', 'unavailable']);
    assert.match(summary, /本次合计.*\| 0 \|/);
    assert.match(summary, /0\.000000001（已知小计）/);
    assert.match(summary, /调用 3[\s\S]+本次合计.*未报告/);
    assert.match(logs, /::warning::/);
});

test('会话与单个模型的额度分别取原值，缺失的可选统计不猜测也不按价格推算', () => {
    const usage = summarize({
        totalNanoAiu: 10000000000,
        modelMetrics: { actual: { usage: { inputTokens: 5, outputTokens: 0 }, requests: { cost: 7 } } }
    });
    assert.equal(usage.total.aiCredits, 10);
    assert.equal(usage.total.totalTokens, 5);
    assert.equal(usage.total.reasoningTokens, null);
    assert.equal(usage.models[0].aiCredits, null);
    assert.match(render(usage, 0), /actual.*—.*未报告/);
    assert.match(render(usage, 0), /本次合计.*\| 10 \|/);
});

test('未生成或无法解析用量时先保存可用条目和错误摘要，再明确报告失败', t => {
    const { status, logs, summary, record } = runReport(t, [
        null, '{"private-malformed-data"', { currentModel: 'incorrect', totalNanoAiu: 1500000000 },
        { modelMetrics: { real: { usage: { inputTokens: 10 } } }, totalNanoAiu: 3000000000 }
    ]);
    assert.notEqual(status, 0);
    assert.equal(record.calls.length, 4);
    assert.ok(record.calls.every(call => call.error));
    assert.match(summary, /未生成用量文件/);
    assert.match(summary, /不是有效 JSON/);
    assert.match(summary, /未完整报告输入或输出 Token/);
    assert.equal(record.calls[2].total.aiCredits, 1.5);
    assert.equal(record.calls[2].total.totalTokens, null);
    assert.equal(record.calls[3].total.totalTokens, null);
    assert.equal(record.calls[3].total.aiCredits, 3);
    assert.doesNotMatch(summary + logs + JSON.stringify(record), /private-malformed-data|incorrect/);
});

test('模型名不能向摘要插入链接、命令或其他任意文本', t => {
    const { status, logs, summary, record } = runReport(t, [{
        modelMetrics: { 'unsafe|\n::error::https://example.org': metric(100, 50, 1000) }
    }]);
    assert.notEqual(status, 0);
    assert.match(summary, /无效模型标识/);
    assert.doesNotMatch(summary + JSON.stringify(record) + logs, /unsafe|example\.org/);
});

test('用量文件独立于 CLI 文本回答，修复失败后仍汇总和归档，仅上传筛选后的用量', () => {
    const cli = fs.readFileSync(path.join(root, 'scripts/sync/copilot.cjs'), 'utf8');
    assert.match(cli, /copilot_started=true[\s\S]+spawnSync\([\s\S]+--silent[\s\S]+--usage-output-file/);
    const workflow = fs.readFileSync(path.join(root, '.github/workflows/sync-upstream.yml'), 'utf8');
    const repair = workflow.split(/\n  repair:\r?\n/)[1].split(/\n  verify:\r?\n/)[0];
    const reporting = repair.split('run: node scripts/sync-upstream.cjs repair')[1];
    assert.equal(reporting.match(/always\(\) && steps\.repair\.outputs\.copilot_started == 'true'/g).length, 2);
    assert.match(reporting, /run: node scripts\/sync\/copilot-usage.cjs[\s\S]+actions\/upload-artifact@/);
    assert.match(reporting, /name: copilot-usage-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}/);
    assert.match(reporting, /path: \$\{\{ runner\.temp \}\}\/copilot-usage\.json\r?\n/);
    assert.doesNotMatch(reporting, /github\.token|GITHUB_TOKEN|copilot-raw|continue-on-error/);
    assert.match(workflow, /本次未调用 Copilot/);
});
