'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const store = require('../chat-store.js');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stns-store-test-'));
let passed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }
function makeChat(file, n, prefix = 'm') {
    const header = { user_name: 'unused', character_name: 'unused', chat_metadata: { integrity: 'test-integrity' } };
    const msgs = [];
    for (let i = 0; i < n; i++) msgs.push({ name: i % 2 ? 'AI' : 'User', is_user: i % 2 === 0, mes: `${prefix}${i}`, send_date: '2026-01-01T00:00:00Z', swipe_id: 0, extra: { idx: i } });
    fs.writeFileSync(file, [header, ...msgs].map((o) => JSON.stringify(o)).join('\n'), 'utf8');
    return { header, msgs };
}

test('baseHash 与内容一致且随写入变化', async () => {
    const f = path.join(tmpRoot, 'a.jsonl');
    makeChat(f, 3);
    const b1 = await store.getChatBaseHash(f);
    assert.match(b1.baseHash, /^[0-9a-f]{64}$/);
    const sync = store.getChatBaseHashSync(f);
    assert.strictEqual(sync.baseHash, b1.baseHash);
    fs.appendFileSync(f, '\n' + JSON.stringify({ mes: 'new' }));
    const b2 = await store.getChatBaseHash(f);
    assert.notStrictEqual(b2.baseHash, b1.baseHash);
});

test('行索引与 readChatRange slim/raw', async () => {
    const f = path.join(tmpRoot, 'b.jsonl');
    makeChat(f, 12, 'x');
    const idx = await store.getLineIndex(f);
    assert.strictEqual(idx.totalCount, 12);
    const r = await store.readChatRange(f, 3, 7, { slim: true });
    assert.strictEqual(r.messages.length, 5);
    assert.strictEqual(r.messages[0].mes, 'x3');
    assert.strictEqual(r.messages[0].is_user, false);
    assert.strictEqual(r.messages[0].extra, undefined);
    const raw = await store.readChatRange(f, 3, 4, { slim: false });
    assert.deepStrictEqual(raw.messages[0].extra, { idx: 3 });
    const tail = await store.readChatRange(f, 10, 99, { slim: true });
    assert.strictEqual(tail.messages.length, 2);
    assert.strictEqual(tail.totalCount, 12);
    assert.strictEqual(tail.end, 11);
});

test('readChatRange 超过 50 楼截断、越界安全', async () => {
    const f = path.join(tmpRoot, 'c.jsonl');
    makeChat(f, 120);
    const r = await store.readChatRange(f, 10, 200, { slim: true });
    assert.strictEqual(r.messages.length, 50);
    assert.strictEqual(r.end, 59);
    assert.strictEqual(r.truncated, true);
    const empty = await store.readChatRange(f, 500, 520, { slim: true });
    assert.strictEqual(empty.messages.length, 0);
});

test('commitChatFile：正确 base 成功 + 快照 + 新 base', async () => {
    const f = path.join(tmpRoot, 'd.jsonl');
    const snapDir = path.join(tmpRoot, 'snaps');
    makeChat(f, 5);
    const b1 = await store.getChatBaseHash(f);
    const header = { user_name: 'unused', character_name: 'unused', chat_metadata: { integrity: 'test-integrity' } };
    const msgs = JSON.parse('[' + fs.readFileSync(f, 'utf8').split('\n').slice(1).map((l) => l).join(',') + ']');
    msgs.push({ name: 'AI', is_user: false, mes: 'appended' });
    const content = store.serializeChatLines([header, ...msgs]);
    const res = await store.commitChatFile(f, { baseHash: b1.baseHash, buildContent: () => content, snapshotDir: snapDir });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.idempotent, false);
    assert.strictEqual(res.msgCount, 6);
    assert.ok(res.snapshotPath && fs.existsSync(res.snapshotPath));
    const b2 = await store.getChatBaseHash(f);
    assert.strictEqual(b2.baseHash, res.baseHash);
    assert.notStrictEqual(b2.baseHash, b1.baseHash);
});

test('commitChatFile：旧 base → stale_base 且磁盘不变', async () => {
    const f = path.join(tmpRoot, 'e.jsonl');
    makeChat(f, 4);
    const b1 = await store.getChatBaseHash(f);
    const before = fs.readFileSync(f);
    // 模拟另一写入者
    fs.appendFileSync(f, '\n' + JSON.stringify({ mes: 'other' }));
    const afterOther = fs.readFileSync(f);
    let err = null;
    try {
        await store.commitChatFile(f, { baseHash: b1.baseHash, buildContent: () => 'X' });
    } catch (e) { err = e; }
    assert.ok(err && err.code === 'stale_base' && err.status === 409);
    assert.ok(err.diskBase && typeof err.diskMsgCount === 'number');
    assert.deepStrictEqual(fs.readFileSync(f), afterOther);
    assert.notDeepStrictEqual(afterOther, before);
});

test('commitChatFile：幂等（内容与磁盘一致）不写盘不产生快照', async () => {
    const f = path.join(tmpRoot, 'f.jsonl');
    const snapDir = path.join(tmpRoot, 'snaps2');
    makeChat(f, 3);
    const raw = fs.readFileSync(f, 'utf8');
    const b1 = await store.getChatBaseHash(f);
    const mtime1 = fs.statSync(f).mtimeMs;
    const res = await store.commitChatFile(f, { baseHash: 'deadbeef', buildContent: () => raw, snapshotDir: snapDir });
    assert.strictEqual(res.idempotent, true);
    assert.strictEqual(res.baseHash, b1.baseHash);
    assert.strictEqual(fs.statSync(f).mtimeMs, mtime1);
    assert.ok(!fs.existsSync(snapDir) || fs.readdirSync(snapDir).length === 0);
});

test('commitChatFile：创建模式独占 wx，已存在 → file_exists', async () => {
    const f = path.join(tmpRoot, 'g.jsonl');
    const content = store.serializeChatLines([{ user_name: 'unused', character_name: 'unused', chat_metadata: { integrity: 'new-uuid' } }, { mes: 'hi', is_user: false }]);
    const res = await store.commitChatFile(f, { createOnly: true, requireBase: false, buildContent: () => content });
    assert.strictEqual(res.created, true);
    assert.strictEqual(res.msgCount, 1);
    const before = fs.readFileSync(f);
    let err = null;
    try {
        await store.commitChatFile(f, { createOnly: true, requireBase: false, buildContent: () => 'OTHER' });
    } catch (e) { err = e; }
    assert.ok(err && err.code === 'file_exists' && err.status === 409);
    assert.deepStrictEqual(fs.readFileSync(f), before);
});

test('commitChatFile：缺 base 且 requireBase → base_required；不强制时放行', async () => {
    const f = path.join(tmpRoot, 'h.jsonl');
    makeChat(f, 2);
    let err = null;
    try { await store.commitChatFile(f, { buildContent: () => 'X' }); } catch (e) { err = e; }
    assert.ok(err && err.code === 'base_required' && err.status === 409);
    const raw = fs.readFileSync(f, 'utf8');
    const res = await store.commitChatFile(f, { requireBase: false, buildContent: () => raw });
    assert.strictEqual(res.idempotent, true);
});

test('快照配额：最多 20 份且总大小受控', async () => {
    const f = path.join(tmpRoot, 'i.jsonl');
    const snapDir = path.join(tmpRoot, 'snaps3');
    makeChat(f, 2, 's');
    for (let i = 0; i < 25; i++) {
        const b = await store.getChatBaseHash(f);
        const raw = fs.readFileSync(f, 'utf8');
        await store.commitChatFile(f, {
            baseHash: b.baseHash,
            snapshotDir: snapDir,
            maxSnapshots: 20,
            maxSnapshotBytes: 1024 * 1024,
            snapshotMinIntervalMs: 0,
            buildContent: () => raw + '\n' + JSON.stringify({ mes: 'v' + i }),
        });
    }
    const files = fs.readdirSync(snapDir);
    assert.ok(files.length <= 20 && files.length > 0, `snapshots=${files.length}`);
});

test('快照节流：10s 内同一文件只写一份写前快照', async () => {
    const f = path.join(tmpRoot, 'i2.jsonl');
    const snapDir = path.join(tmpRoot, 'snaps4');
    makeChat(f, 2, 's');
    const b1 = await store.getChatBaseHash(f);
    const raw1 = fs.readFileSync(f, 'utf8');
    const r1 = await store.commitChatFile(f, { baseHash: b1.baseHash, snapshotDir: snapDir, buildContent: () => raw1 + '\n{"mes":"a"}' });
    assert.ok(r1.snapshotPath && fs.existsSync(r1.snapshotPath));
    const b2 = await store.getChatBaseHash(f);
    const raw2 = fs.readFileSync(f, 'utf8');
    const r2 = await store.commitChatFile(f, { baseHash: b2.baseHash, snapshotDir: snapDir, buildContent: () => raw2 + '\n{"mes":"b"}' });
    assert.strictEqual(r2.snapshotPath || '', '');
    const files = fs.readdirSync(snapDir);
    assert.strictEqual(files.length, 1, `snapshots=${files.length}`);
});

test('并发同 base 保存：一个成功一个 stale_base', async () => {
    const f = path.join(tmpRoot, 'j.jsonl');
    makeChat(f, 2);
    const b = await store.getChatBaseHash(f);
    const raw = fs.readFileSync(f, 'utf8');
    const mk = (tag) => store.commitChatFile(f, { baseHash: b.baseHash, buildContent: () => raw + '\n' + JSON.stringify({ mes: tag }) });
    const results = await Promise.allSettled([mk('p1'), mk('p2')]);
    const okCount = results.filter((r) => r.status === 'fulfilled' && r.value.ok).length;
    const staleCount = results.filter((r) => r.status === 'rejected' && r.reason?.code === 'stale_base').length;
    assert.strictEqual(okCount, 1);
    assert.strictEqual(staleCount, 1);
});

(async () => {
    for (const [name, fn] of tests) {
        try {
            await fn();
            passed++;
            console.log('PASS', name);
        } catch (e) {
            console.error('FAIL', name, e);
            process.exitCode = 1;
        }
    }
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    console.log(`\n${passed}/${tests.length} passed`);
})();
