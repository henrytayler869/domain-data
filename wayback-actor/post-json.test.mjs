import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import { postJson } from './src/post-json.js';

const serve = (handler) => new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${s.address().port}/`, stop: () => { s.closeAllConnections(); s.close(); } }));
});

test('kết nối treo → thử lại bằng kết nối khác và thành công', async () => {
    const ports = [];
    const s = await serve((req, res) => { ports.push(req.socket.remotePort); if (ports.length > 1) res.end('{"ok":1}'); });
    const r = await postJson(s.url, { json: { a: 1 }, timeoutMs: 200, waitMs: 1 });
    s.stop();
    assert.deepEqual([r.statusCode, r.body.ok, ports.length], [200, 1, 2]);
    assert.notEqual(ports[0], ports[1]);
});

test('hai lần gọi liên tiếp không dùng chung kết nối', async () => {
    const ports = new Set();
    const s = await serve((req, res) => { ports.add(req.socket.remotePort); res.end('{}'); });
    await postJson(s.url, { json: {} }); await postJson(s.url, { json: {} });
    s.stop();
    assert.equal(ports.size, 2);
});

test('lỗi HTTP trả về nguyên mã, treo mãi thì báo lỗi', async () => {
    const s = await serve((req, res) => { res.statusCode = 429; res.end('{"error":{"code":"insufficient_quota"}}'); });
    const r = await postJson(s.url, { json: {} });
    s.stop();
    assert.deepEqual([r.statusCode, r.body.error.code], [429, 'insufficient_quota']);
    const hang = await serve(() => {});
    await assert.rejects(postJson(hang.url, { json: {}, timeoutMs: 50, attempts: 2, waitMs: 1 }));
    hang.stop();
});
