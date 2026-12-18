const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { execFileSync, spawnSync } = require('node:child_process');
const { createStartupLog, installStartupDiagnostics, MAX_BYTES } = require('../src/main/support/startup-log');
const { collectRecentStartupLog } = require('../src/main/support/steam-integration-log');
const { createProcessInfoReader } = require('../src/main/process/process-info');

function directory(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'merlin-startup-log-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
}

test('startup errors are bounded, redact private details and export recent rotated records', async t => {
    const root = directory(t);
    const log = createStartupLog({ localAppData: root, version: '1.2.3', now: () => new Date(Date.now() - 1000) });
    log.record('startup_begin');
    const error = new Error(`failed ${root}/private.js ${root.toUpperCase()}/another.js alice@example.test MERLIN-AAAA-BBBB-CCCC Bearer secret-value https://example.test/?token=private token=another-secret {"token":"quoted-private"}`);
    error.code = 'EACCES';
    log.record('startup_failed', { stage: 'app_ready', error, ignoredSecret: 'never log arbitrary fields' });
    let body = fs.readFileSync(log.logPath, 'utf8');
    assert.match(body, /startup_failed|EACCES/);
    assert.doesNotMatch(body, /alice@|MERLIN-AAAA|secret-value|another-secret|quoted-private|example\.test|never log arbitrary/);
    assert.equal(body.includes(root), false);
    fs.appendFileSync(log.logPath, 'x'.repeat(MAX_BYTES));
    log.record('window_ready');
    assert.ok(fs.statSync(log.logPath).size < MAX_BYTES);
    assert.ok(fs.existsSync(log.logPath + '.1'));
    body = await collectRecentStartupLog({ localAppData: root });
    assert.match(body, /startup_failed/);
    assert.match(body, /window_ready/);
});

test('logging failures never throw and monitoring does not suppress fatal handling', t => {
    const root = directory(t);
    const log = createStartupLog({ localAppData: root, fileSystem: { mkdirSync() { throw new Error('denied'); } } });
    assert.doesNotThrow(() => log.record('startup_failed', { error: new Error('fixture') }));
    const fakeProcess = new EventEmitter(), app = new EventEmitter(), events = [];
    installStartupDiagnostics({ app, processObject: fakeProcess, record: (...args) => events.push(args) });
    assert.equal(fakeProcess.listenerCount('uncaughtException'), 0);
    assert.equal(fakeProcess.listenerCount('unhandledRejection'), 0);
    fakeProcess.emit('uncaughtExceptionMonitor', new Error('fixture'), 'unhandledRejection');
    fakeProcess.emit('warning', new Error('warning'));
    app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 9 });
    assert.deepEqual(events.map(([event]) => event), ['uncaught_exception', 'process_warning', 'child_process_gone']);
});

test('a fatal module failure in an isolated Node process is logged before default nonzero exit', t => {
    const root = directory(t);
    const modulePath = path.resolve(__dirname, '../src/main/support/startup-log');
    const script = `const {EventEmitter}=require('events'); const {createStartupLog,installStartupDiagnostics}=require(${JSON.stringify(modulePath)}); const log=createStartupLog({localAppData:${JSON.stringify(root)},version:'fixture'}); installStartupDiagnostics({app:new EventEmitter(),record:log.record}); require('merlin-fixture-missing-module');`;
    const result = spawnSync(process.execPath, ['-e', script], { windowsHide: true, timeout: 5000, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    const body = fs.readFileSync(path.join(root, 'Merlin/logs/merlin_startup.log'), 'utf8');
    assert.match(body, /uncaught_exception/);
    assert.match(body, /MODULE_NOT_FOUND/);
});

test('unhandled rejections remain fatal and are recorded with their origin', t => {
    const root = directory(t);
    const modulePath = path.resolve(__dirname, '../src/main/support/startup-log');
    const script = `const {EventEmitter}=require('events'); const {createStartupLog,installStartupDiagnostics}=require(${JSON.stringify(modulePath)}); const log=createStartupLog({localAppData:${JSON.stringify(root)},version:'fixture'}); installStartupDiagnostics({app:new EventEmitter(),record:log.record}); Promise.reject(new Error('merlin-fixture-rejected'));`;
    const result = spawnSync(process.execPath, ['--unhandled-rejections=throw', '-e', script], { windowsHide: true, timeout: 5000, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    const body = fs.readFileSync(path.join(root, 'Merlin/logs/merlin_startup.log'), 'utf8');
    assert.match(body, /"origin":"unhandledRejection"/);
    assert.match(body, /merlin-fixture-rejected/);
});

test('process probing keeps the production timeout bounded and handles timeouts safely', () => {
    const reader = createProcessInfoReader({ path, platform: 'win32', execFileSync(_file, _args, options) {
        assert.equal(options.timeout, 4000);
        assert.equal(options.windowsHide, true);
        throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
    } });
    assert.equal(reader(123), null);
});

test('Windows process identity reads the real executable and start time with hidden bounded probing', { skip: process.platform !== 'win32' }, () => {
    // A cold PowerShell on a busy CI runner needs more time than normal startup.
    // Production continues to use the independently tested four-second default.
    const reader = createProcessInfoReader({ execFileSync, path, timeoutMs: 20000 });
    const started = Date.now() - process.uptime() * 1000;
    const info = reader(process.pid);
    assert.ok(info, 'Windows process probe returned no identity');
    assert.equal(info.executable.toLowerCase(), process.execPath.toLowerCase());
    assert.ok(Math.abs(info.startedAt - started) < 5000);
    assert.equal(reader(-1), null);
});
