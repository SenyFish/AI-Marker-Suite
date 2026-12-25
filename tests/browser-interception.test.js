const test = require('node:test');
const assert = require('node:assert/strict');
const { isCancelledInterception, isRetiredService } = require('../scripts/browser-interception.cjs');

test('后台更新、遥测、工具站及未知的原服务子域名都属于违规访问', () => {
    for (const host of ['api.aimarking.five-plus-one.com', 'auto-update.aimarking.five-plus-one.com',
        'tools.aimarking.five-plus-one.com', 'new.five-plus-one.com.', 'five-plus-one.github.io']) {
        assert.equal(isRetiredService(new URL('https://' + host + '/')), true);
    }
    for (const host of ['api.deepseek.com', 'api.moonshot.cn', 'example.test', 'myfive-plus-one.com']) {
        assert.equal(isRetiredService(new URL('https://' + host + '/')), false);
    }
});
test('late cancellation notification classifies a retired interception', async () => {
    let cancelled = false;
    setTimeout(() => { cancelled = true; }, 5);
    assert.equal(await isCancelledInterception(Error('Invalid InterceptionId.'), () => cancelled), true);
});
test('unexplained interception failures remain failures', async () => {
    assert.equal(await isCancelledInterception(Error('Invalid InterceptionId.'), () => false), false);
});
test('other protocol errors cannot be hidden by navigation', async () => {
    assert.equal(await isCancelledInterception(Error('Unknown method'), () => true), false);
});
