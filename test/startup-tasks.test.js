const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runOptionalStartupTask } = require('../src/main/process/startup-tasks');
const { createCloudSyncService } = require('../src/main/cloud-sync/cloud-sync-service');
const { createStartupLog } = require('../src/main/support/startup-log');

test('blocked cloud configuration does not interrupt subsequent startup tasks or erase local data', t => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'merlin-startup-tasks-'));
    t.after(() => {
        assert.equal(path.dirname(root), fs.realpathSync.native(os.tmpdir()));
        assert.ok(path.basename(root).startsWith('merlin-startup-tasks-'));
        fs.rmSync(root, { recursive: true, force: true });
    });
    const cloud = path.join(root, 'Merlin', 'cloud');
    fs.mkdirSync(path.join(cloud, 'config.json'), { recursive: true });
    const preserved = path.join(cloud, 'keep-local-data.txt');
    fs.writeFileSync(preserved, 'preserved');
    let networkCalls = 0, subsequentTasks = 0;
    const service = createCloudSyncService({
        localAppData: root, apiBaseUrl: 'https://api-merlin.com/api',
        configStore: { get: () => ({ cloudSync: { enabled: false } }) },
        authSession: { getAccessToken: async () => { networkCalls++; throw new Error('unexpected network'); } },
        axios: {}
    });
    t.after(() => service.stop());
    const log = createStartupLog({ localAppData: root, version: 'fixture', privatePaths: [root] });
    assert.equal(runOptionalStartupTask('cloud_sync', () => service.start(), log.record), false);
    assert.equal(runOptionalStartupTask('next_task', () => { subsequentTasks++; }, log.record), true);
    assert.equal(subsequentTasks, 1);
    assert.equal(networkCalls, 0);
    assert.equal(fs.readFileSync(preserved, 'utf8'), 'preserved');
    assert.ok(fs.statSync(path.join(cloud, 'config.json')).isDirectory());
    assert.deepEqual(fs.readdirSync(cloud).sort(), ['config.json', 'keep-local-data.txt']);
    const entry = JSON.parse(fs.readFileSync(log.logPath, 'utf8'));
    assert.equal(entry.event, 'startup_optional_failed');
    assert.equal(entry.stage, 'cloud_sync');
    assert.ok(entry.error.code);
    assert.equal(JSON.stringify(entry).includes(root), false);
});

test('Windows login-item errors are logged without aborting startup, even if diagnostic writing fails', () => {
    const error = Object.assign(new Error('Windows denied login item registration'), { code: 'EACCES' });
    const records = [];
    const task = () => { throw error; };
    assert.equal(runOptionalStartupTask('login_item', task, (...entry) => records.push(entry)), false);
    assert.deepEqual(records, [['startup_optional_failed', { stage: 'login_item', error }]]);
    assert.equal(runOptionalStartupTask('login_item', task, () => { throw new Error('log unavailable'); }), false);
});
