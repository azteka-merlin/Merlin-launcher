const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createInstanceGuard } = require('../src/main/process/instance-guard');

test('recovers a live reused PID for both legacy and new locks without killing another process', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'merlin-reused-pid-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const events = [];
    let killed = 0;
    const guard = createInstanceGuard({
        fs, path, appDataPath: root, pid: 200, isProcessRunning: () => true,
        getProcessInfo: () => ({ executable: process.execPath, startedAt: Date.now() + 10000 }),
        terminateProcess: () => { killed++; return true; },
        record: event => events.push(event)
    });
    fs.mkdirSync(path.dirname(guard.lockPath), { recursive: true });
    for (const owner of [{ pid: 100 }, { pid: 100, createdAt: Date.now() - 1000, executable: process.execPath }]) {
        fs.writeFileSync(guard.lockPath, JSON.stringify(owner));
        assert.equal(guard.acquire(), true);
        guard.release();
    }
    assert.equal(killed, 0);
    assert.equal(events.filter(event => event === 'instance_pid_reused').length, 2);
});

test('preserves a verified live Merlin owner and refuses to kill an unknown identity', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'merlin-live-owner-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const first = createInstanceGuard({ fs, path, appDataPath: root, pid: 100, isProcessRunning: () => true });
    assert.equal(first.acquire(), true);
    let info = { executable: process.execPath, startedAt: Date.now() - 10000 }, killed = 0;
    const next = createInstanceGuard({
        fs, path, appDataPath: root, pid: 200, isProcessRunning: () => true,
        getProcessInfo: () => info, terminateProcess: () => { killed++; return true; }
    });
    assert.equal(next.acquire(), false);
    info = null;
    assert.equal(next.acquire({ replaceExisting: true }), false);
    assert.equal(killed, 0);
    first.release();
});

test('records permission failures and never deletes a lock owned by a later process', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'merlin-lock-owner-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const first = createInstanceGuard({ fs, path, appDataPath: root, pid: 100, isProcessRunning: () => false });
    const later = createInstanceGuard({ fs, path, appDataPath: root, pid: 100, isProcessRunning: () => false });
    assert.equal(first.acquire(), true);
    assert.equal(later.acquire(), true);
    first.release();
    assert.ok(fs.existsSync(later.lockPath));
    later.release();
    const events = [];
    const denied = createInstanceGuard({
        fs: { mkdirSync() { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } }, path,
        appDataPath: root, isProcessRunning: () => false, record: event => events.push(event)
    });
    assert.equal(denied.acquire(), false);
    assert.deepEqual(events, ['instance_lock_failed']);
});

test('prevents a second Merlin process and releases its own lock on exit', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'merlin-instance-'));
    try {
        const running = new Set([100]);
        const first = createInstanceGuard({ fs, path, appDataPath: root, pid: 100, isProcessRunning: processId => running.has(processId) });
        const second = createInstanceGuard({ fs, path, appDataPath: root, pid: 200, isProcessRunning: processId => running.has(processId) });
        assert.equal(first.acquire(), true);
        assert.equal(second.acquire(), false);
        first.release();
        assert.equal(second.acquire(), true);
        second.release();
        assert.equal(fs.existsSync(second.lockPath), false);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('recovers a stale Merlin process lock', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'merlin-instance-'));
    try {
        const stale = createInstanceGuard({ fs, path, appDataPath: root, pid: 100, isProcessRunning: () => false });
        fs.mkdirSync(path.dirname(stale.lockPath), { recursive: true });
        fs.writeFileSync(stale.lockPath, JSON.stringify({ pid: 999 }));
        assert.equal(stale.acquire(), true);
        stale.release();
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('can replace only the Merlin process registered in its lock', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'merlin-instance-'));
    try {
        const running = new Set([100]);
        const first = createInstanceGuard({ fs, path, appDataPath: root, pid: 100, isProcessRunning: processId => running.has(processId) });
        const replacement = createInstanceGuard({
            fs,
            path,
            appDataPath: root,
            pid: 200,
            isProcessRunning: processId => running.has(processId),
            terminateProcess: processId => { running.delete(processId); return true; }
        });
        assert.equal(first.acquire(), true);
        assert.equal(replacement.acquire({ replaceExisting: true }), true);
        assert.equal(JSON.parse(fs.readFileSync(replacement.lockPath, 'utf8')).pid, 200);
        replacement.release();
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
