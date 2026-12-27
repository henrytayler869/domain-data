// Chạy: node --test wayback-actor/
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createPacer, inTimeOrder, isRefusal, readAll } from './src/pace.js';
import { readSnapshot } from './src/snapshots.js';

const setup = (budgetMs) => { const waits = []; return { waits, pacer: createPacer({ sleep: async (ms) => { waits.push(ms); }, budgetMs }) }; };
const OK = { success: true };
const NO = { success: false, refused: true };

test('bị từ chối: nghỉ dài dần, đọc được thì bắt đầu lại', async () => {
    const { waits, pacer } = setup(3_600_000);
    for (let i = 0; i < 5; i++) await pacer.refused();
    pacer.ok();
    await pacer.refused();
    assert.deepEqual(waits, [60_000, 120_000, 180_000, 180_000, 180_000, 60_000]);
});

test('tôn trọng Retry-After, chờ không nổi thì dừng chứ không gọi sớm', async () => {
    const { waits, pacer } = setup(100_000);
    assert.equal(await pacer.refused('60'), true);
    assert.equal(await pacer.refused('300'), false);
    assert.deepEqual(waits, [60_000]);
    assert.equal(pacer.spent, true);
});

test('mốc hỏng được đọc lại ở cuối, mỗi mốc báo đúng 1 lần', async () => {
    const { pacer } = setup();
    let left = 2;
    const calls = []; const done = [];
    await readAll(['a', 'b', 'c'], {
        pacer,
        read: async (x) => { calls.push(x); return x === 'b' && left-- > 0 ? NO : OK; },
        onDone: (x, r) => { done.push([x, r.success]); },
    });
    assert.deepEqual(calls, ['a', 'b', 'b', 'c', 'b']);
    assert.deepEqual(done, [['a', true], ['c', true], ['b', true]]);
});

test('bị từ chối mãi: ngừng gọi khi hết thời gian nghỉ, mọi mốc vẫn được báo là chưa đọc', async () => {
    const { waits, pacer } = setup();
    let calls = 0; const done = [];
    await readAll(Array.from({ length: 60 }, (_, i) => i), { pacer, read: async () => { calls++; return NO; }, onDone: (x, r) => { done.push(r.success); } });
    assert.ok(calls <= 10, `${calls} lần gọi`);
    assert.ok(waits.reduce((a, b) => a + b, 0) <= 900_000);
    assert.equal(done.length, 60);
    assert.ok(done.every((s) => !s));
});

test('đọc từ mới về cũ nhưng kết quả ghi theo thời gian', () => {
    assert.deepEqual(inTimeOrder([{ timestamp: '20250101', year: '2025', seen: ['20230101', '20240101'] }, { timestamp: '20220101', year: '2022', seen: [] }]), [
        { timestamp: '20220101', year: '2022', seen: [] },
        { timestamp: '20230101', year: '2023', seen: ['20240101', '20250101'] },
    ]);
});

test('onDone trả false thì dừng, không đọc tiếp', async () => {
    const { pacer } = setup();
    const calls = [];
    await readAll(['a', 'b'], { pacer, read: async (x) => { calls.push(x); return OK; }, onDone: () => false });
    assert.deepEqual(calls, ['a']);
});

test('503 của archive.org là bị từ chối; 503 do chính trang cũ trả về thì vẫn đọc được', async () => {
    assert.deepEqual([429, 498, 503, 200, 404].map(isRefusal), [true, true, true, false, false]);
    const go = (headers) => readSnapshot({ original: 'http://a.com/', timestamp: '20240916000000', request: async () => ({ statusCode: 503, headers, body: Buffer.from('<title>Down</title>') }) });
    const no = await go({ 'retry-after': '30' });
    assert.deepEqual([no.success, no.refused, no.retryAfter], [false, true, '30']);
    assert.equal((await go({ 'x-archive-orig-date': 'x' })).success, true);
});
