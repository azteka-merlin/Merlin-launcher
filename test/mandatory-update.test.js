const test = require('node:test');
const assert = require('node:assert/strict');
const { createUpdateService } = require('../src/main/updates/update-service');
const { createMandatoryUpdateGuard } = require('../src/main/updates/mandatory-update');

function service(version = '2.6.0') {
    return createUpdateService({ app: { getVersion: () => version, isPackaged: true },
        axios: { get: async () => ({ data: { success: true, version: '2.7.1', minimumRequiredVersion: '2.7.0' } }) },
        shell: {}, path: require('node:path'), downloadManager: {} });
}
test('optional releases retain a prior requirement but supported versions stay allowed', async () => {
    const old = service();
    assert.equal((await old.check()).updateRequired, true);
    assert.equal(old.getRequirement().minimumRequiredVersion, '2.7.0');
    for (const version of ['2.7.0', '2.7.1', '3.0.0']) {
        const current = service(version);
        assert.equal((await current.check()).updateRequired, false);
        assert.equal(current.getRequirement(), null);
    }
});
test('blocked actions stop before invoking services while browsing, saves, cancellation and updates remain available', async () => {
    const updates = service(); await updates.check();
    const handlers = new Map(), notices = [];
    const guard = createMandatoryUpdateGuard({ ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
        updateService: updates, onRequired: value => notices.push(value) });
    let ran = 0;
    const blocked = ['download-game', 'games:install-now', 'games:install-all', 'corrections:download',
        'corrections:install', 'premium:activate', 'custom-games:install', 'custom-games:update', 'custom-games:repair'];
    for (const name of blocked) {
        guard.ipcMain.handle(name, async () => { ran++; });
        assert.equal((await handlers.get(name)()).code, 'launcher_update_required');
    }
    assert.equal(ran, 0); assert.equal(notices.length, blocked.length);
    for (const name of ['library:list', 'custom-games:list', 'custom-games:verify', 'custom-games:cancel',
        'premium:list', 'app:download-update', 'cloud-sync:restore']) {
        guard.ipcMain.handle(name, async () => 'allowed');
        assert.equal(await handlers.get(name)(), 'allowed');
    }
});
test('server rejections preserve typed errors and trigger an update notice', async () => {
    const updates = service(), notices = [];
    const guard = createMandatoryUpdateGuard({ ipcMain: {}, updateService: updates, onRequired: value => notices.push(value) });
    const error = { response: { status: 426, data: { code: 'launcher_update_required', minimumVersion: '2.7.0', latestVersion: '2.7.1' } } };
    await assert.rejects(guard.responseError(error), value => value === error);
    assert.equal(error.code, 'launcher_update_required');
    assert.equal(notices[0].minimumRequiredVersion, '2.7.0');
});
