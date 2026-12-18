const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path').win32;
const nativePath = require('node:path');
const nativeFs = require('node:fs');
const os = require('node:os');

const { createDllInstaller } = require('../src/main/lumacore/dll-installer');

test('automatic maintenance updates each stale bundled DLL without cloud opt-in and skips identical files', async t => {
    const root = nativeFs.mkdtempSync(nativePath.join(os.tmpdir(), 'merlin-runtime-update-'));
    t.after(() => nativeFs.rmSync(root, { recursive: true, force: true }));
    const bundle = nativePath.join(root, 'bundle');
    const steam = nativePath.join(root, 'steam');
    nativeFs.mkdirSync(bundle); nativeFs.mkdirSync(steam);
    nativeFs.writeFileSync(nativePath.join(steam, 'steam.exe'), 'fixture');
    const names = ['OpenSteamTool.dll', 'dwmapi.dll', 'xinput1_4.dll', 'merlin_cloud_redirect.dll', 'merlin-helper.dll'];
    for (const name of names) {
        nativeFs.writeFileSync(nativePath.join(bundle, name), `new ${name}`);
        nativeFs.writeFileSync(nativePath.join(steam, name), `new ${name}`);
    }
    const copied = [];
    let running = false;
    const installer = createDllInstaller({
        fs: { ...nativeFs, copyFileSync(source, destination) {
            copied.push(nativePath.basename(destination)); nativeFs.copyFileSync(source, destination);
        } },
        path: nativePath, dialog: {}, getMainWindow: () => null,
        requiredFiles: names.map(name => ({ name, relativeDestination: name })),
        getSourcePath: file => nativePath.join(bundle, file.name),
        isSteamRunning: async () => running,
        closeSteam: () => { throw new Error('background update must not close Steam'); }
    });
    for (const name of names) {
        copied.length = 0;
        nativeFs.writeFileSync(nativePath.join(steam, name), `old ${name}`);
        assert.equal(installer.cloudSupportReady(steam), false);
        running = true;
        assert.deepEqual(await installer.refreshInstalledRuntime(steam), { updated: [], deferred: true });
        assert.deepEqual(copied, []);
        running = false;
        assert.deepEqual(await installer.refreshInstalledRuntime(steam), { updated: [name] });
        assert.deepEqual(copied, [name]);
        assert.equal(installer.cloudSupportReady(steam), true);
        assert.deepEqual(await installer.refreshInstalledRuntime(steam), { updated: [] });
        assert.deepEqual(copied, [name]);
    }
});

test('automatic maintenance preserves first-install authorization and validates the bundle before writing', async t => {
    const root = nativeFs.mkdtempSync(nativePath.join(os.tmpdir(), 'merlin-runtime-first-'));
    t.after(() => nativeFs.rmSync(root, { recursive: true, force: true }));
    nativeFs.writeFileSync(nativePath.join(root, 'steam.exe'), 'fixture');
    const installer = createDllInstaller({
        fs: nativeFs, path: nativePath, dialog: {}, getMainWindow: () => null,
        requiredFiles: [{ name: 'dwmapi.dll', relativeDestination: 'dwmapi.dll' }],
        getSourcePath: () => nativePath.join(root, 'missing-source.dll')
    });
    assert.deepEqual(await installer.refreshInstalledRuntime(root), { updated: [] });
    assert.equal(nativeFs.existsSync(nativePath.join(root, 'dwmapi.dll')), false);
    await assert.rejects(installer.refreshInstalledRuntime(root, { allowInstall: true }), { code: 'cloud_files_missing' });
    assert.equal(nativeFs.existsSync(nativePath.join(root, 'dwmapi.dll')), false);
});

test('runtime maintenance replaces an outdated proxy as well as the native runtime', () => {
    const root = nativeFs.mkdtempSync(nativePath.join(os.tmpdir(), 'merlin-cloud-dll-'));
    try {
        const bundle = nativePath.join(root, 'bundle');
        const steam = nativePath.join(root, 'steam');
        nativeFs.mkdirSync(bundle);
        nativeFs.mkdirSync(steam);
        nativeFs.writeFileSync(nativePath.join(steam, 'steam.exe'), 'steam');
        nativeFs.writeFileSync(nativePath.join(steam, 'OpenSteamTool.dll'), 'old');
        nativeFs.writeFileSync(nativePath.join(steam, 'dwmapi.dll'), 'keep');
        for (const name of ['OpenSteamTool.dll', 'merlin_cloud_redirect.dll', 'dwmapi.dll']) {
            nativeFs.writeFileSync(nativePath.join(bundle, name), `new ${name}`);
        }
        const installer = createDllInstaller({
            fs: nativeFs, path: nativePath, dialog: {}, getMainWindow: () => null,
            requiredFiles: ['OpenSteamTool.dll', 'merlin_cloud_redirect.dll', 'dwmapi.dll']
                .map(name => ({ name, relativeDestination: name })),
            getSourcePath: file => nativePath.join(bundle, file.name)
        });
        assert.equal(installer.cloudSupportReady(steam), false);
        assert.deepEqual(installer.installCloudSupport(steam).updated,
            ['OpenSteamTool.dll', 'merlin_cloud_redirect.dll', 'dwmapi.dll']);
        assert.equal(installer.cloudSupportReady(steam), true);
        assert.equal(nativeFs.readFileSync(nativePath.join(steam, 'dwmapi.dll'), 'utf8'), 'new dwmapi.dll');
    } finally {
        nativeFs.rmSync(root, { recursive: true, force: true });
    }
});

test('Repair replaces an existing CloudRedirect DLL with a different hash', async () => {
    const root = nativeFs.mkdtempSync(nativePath.join(os.tmpdir(), 'merlin-cloud-repair-'));
    try {
        const bundle = nativePath.join(root, 'bundle');
        const steam = nativePath.join(root, 'steam');
        nativeFs.mkdirSync(bundle);
        nativeFs.mkdirSync(steam);
        nativeFs.writeFileSync(nativePath.join(steam, 'steam.exe'), 'steam');
        nativeFs.writeFileSync(nativePath.join(bundle, 'merlin_cloud_redirect.dll'), 'new release');
        nativeFs.writeFileSync(nativePath.join(steam, 'merlin_cloud_redirect.dll'), 'previous release');
        const installer = createDllInstaller({
            fs: nativeFs, path: nativePath,
            dialog: { async showMessageBox() { return { response: 0 }; } },
            requiredFiles: [{ name: 'merlin_cloud_redirect.dll', relativeDestination: 'merlin_cloud_redirect.dll' }],
            getSourcePath: file => nativePath.join(bundle, file.name),
            getMainWindow: () => null,
        });

        assert.equal(installer.cloudSupportReady(steam), false);
        assert.deepEqual(await installer.checkAndInstall(steam), {
            installed: true, alreadyInstalled: false, cancelled: false,
        });
        assert.equal(installer.cloudSupportReady(steam), true);
        assert.equal(nativeFs.readFileSync(nativePath.join(steam, 'merlin_cloud_redirect.dll'), 'utf8'), 'new release');
    } finally {
        nativeFs.rmSync(root, { recursive: true, force: true });
    }
});

test('Repair detects a stale helper even when every required DLL exists', async () => {
    const root = nativeFs.mkdtempSync(nativePath.join(os.tmpdir(), 'merlin-helper-repair-'));
    try {
        const bundle = nativePath.join(root, 'bundle');
        const steam = nativePath.join(root, 'steam');
        nativeFs.mkdirSync(bundle);
        nativeFs.mkdirSync(steam);
        nativeFs.writeFileSync(nativePath.join(steam, 'steam.exe'), 'steam');
        for (const name of ['OpenSteamTool.dll', 'merlin-helper.dll']) {
            nativeFs.writeFileSync(nativePath.join(bundle, name), `current ${name}`);
            nativeFs.writeFileSync(nativePath.join(steam, name),
                name === 'merlin-helper.dll' ? 'old helper' : `current ${name}`);
        }
        const installer = createDllInstaller({
            fs: nativeFs, path: nativePath,
            dialog: { async showMessageBox() { return { response: 0 }; } },
            requiredFiles: ['OpenSteamTool.dll', 'merlin-helper.dll']
                .map(name => ({ name, relativeDestination: name })),
            getSourcePath: file => nativePath.join(bundle, file.name),
            getMainWindow: () => null,
        });

        assert.deepEqual(await installer.checkAndInstall(steam), {
            installed: true, alreadyInstalled: false, cancelled: false,
        });
        assert.equal(nativeFs.readFileSync(nativePath.join(steam, 'merlin-helper.dll'), 'utf8'),
            'current merlin-helper.dll');
    } finally {
        nativeFs.rmSync(root, { recursive: true, force: true });
    }
});

function createFixture({ existing = [], dialogResponse = 0, isSteamRunning, closeSteam } = {}) {
    const existingPaths = new Set(existing.map(item => path.normalize(item)));
    const copied = [];
    const removed = [];
    const notifications = [];
    const fs = {
        existsSync(filePath) {
            return existingPaths.has(path.normalize(filePath));
        },
        readFileSync(filePath) {
            if (!existingPaths.has(path.normalize(filePath))) throw new Error('missing file');
            return Buffer.from('same contents');
        },
        copyFileSync(srcPath, destPath) {
            copied.push({
                srcPath: path.normalize(srcPath),
                destPath: path.normalize(destPath)
            });
            existingPaths.add(path.normalize(destPath));
        },
        mkdirSync() {},
        rmSync(filePath) {
            const normalized = path.normalize(filePath);
            removed.push(normalized);
            existingPaths.delete(normalized);
        }
    };
    const dialog = {
        async showMessageBox() {
            return { response: dialogResponse };
        }
    };
    const mainWindow = {
        webContents: {
            send(channel, payload) {
                notifications.push({ channel, payload });
            }
        }
    };

    const installer = createDllInstaller({
        fs,
        path,
        dialog,
        requiredFiles: [
            { name: 'OpenSteamTool.dll', sourceName: 'OpenSteamTool.dll', relativeDestination: 'OpenSteamTool.dll' },
            { name: 'dwmapi.dll', sourceName: 'dwmapi.dll', relativeDestination: 'dwmapi.dll' },
            { name: 'xinput1_4.dll', sourceName: 'xinput1_4.dll', relativeDestination: 'xinput1_4.dll' },
            { name: 'merlin-helper.dll', sourceName: 'merlin-helper.dll', relativeDestination: 'merlin-helper.dll' }
        ],
        getSourcePath: file => path.join('C:\\bundle', file.sourceName),
        getMainWindow: () => mainWindow,
        ...(isSteamRunning ? { isSteamRunning } : {}),
        ...(closeSteam ? { closeSteam } : {})
    });

    return { installer, copied, removed, notifications, existingPaths };
}

test('confirmed installation closes Steam before copying any files', async () => {
    const steamRoot = path.normalize('C:\\Steam');
    let running = true;
    let fixture;
    const sources = ['OpenSteamTool.dll', 'dwmapi.dll', 'xinput1_4.dll', 'merlin-helper.dll'].map(name => path.join('C:\\bundle', name));
    fixture = createFixture({ existing: sources, isSteamRunning: async () => running,
        closeSteam: async steamPath => {
            assert.equal(steamPath, steamRoot);
            assert.equal(fixture.copied.length, 0);
            running = false;
            return true;
        } });
    assert.equal((await fixture.installer.checkAndInstall(steamRoot, 'ptbr')).installed, true);
    assert.equal(fixture.copied.length, 4);
});

test('cancelled installation never closes Steam or copies files', async () => {
    let stopped = false;
    const fixture = createFixture({ dialogResponse: 1, isSteamRunning: async () => true,
        closeSteam: async () => { stopped = true; return true; } });
    assert.equal((await fixture.installer.checkAndInstall('C:\\Steam')).cancelled, true);
    assert.equal(stopped, false);
    assert.equal(fixture.copied.length, 0);
});

test('does not copy files when Steam fails to close', async () => {
    const sources = ['OpenSteamTool.dll', 'dwmapi.dll', 'xinput1_4.dll', 'merlin-helper.dll'].map(name => path.join('C:\\bundle', name));
    const fixture = createFixture({ existing: sources, isSteamRunning: async () => true, closeSteam: async () => false });
    await assert.rejects(fixture.installer.checkAndInstall('C:\\Steam'), { code: 'steam_close_failed' });
    assert.equal(fixture.copied.length, 0);
});

test('removes legacy LumaCore.dll when the new DLLs are already present', async () => {
    const steamRoot = path.normalize('C:\\Steam');
    const fixture = createFixture({
        existing: [
            path.join('C:\\bundle', 'OpenSteamTool.dll'),
            path.join('C:\\bundle', 'dwmapi.dll'),
            path.join('C:\\bundle', 'xinput1_4.dll'),
            path.join('C:\\bundle', 'merlin-helper.dll'),
            path.join(steamRoot, 'OpenSteamTool.dll'),
            path.join(steamRoot, 'dwmapi.dll'),
            path.join(steamRoot, 'xinput1_4.dll'),
            path.join(steamRoot, 'merlin-helper.dll'),
            path.join(steamRoot, 'LumaCore.dll')
        ]
    });

    const result = await fixture.installer.checkAndInstall(steamRoot, 'en');

    assert.deepEqual(result, { installed: false, alreadyInstalled: true, cancelled: false });
    assert.deepEqual(fixture.removed, [path.join(steamRoot, 'LumaCore.dll')]);
    assert.equal(fixture.existingPaths.has(path.join(steamRoot, 'LumaCore.dll')), false);
    assert.deepEqual(fixture.notifications, [{ channel: 'files-status', payload: { ok: true } }]);
});

test('installs the new DLLs and removes legacy LumaCore.dll during migration', async () => {
    const steamRoot = path.normalize('C:\\Steam');
    const fixture = createFixture({
        existing: [
            path.join('C:\\bundle', 'OpenSteamTool.dll'),
            path.join('C:\\bundle', 'dwmapi.dll'),
            path.join('C:\\bundle', 'xinput1_4.dll'),
            path.join('C:\\bundle', 'merlin-helper.dll'),
            path.join(steamRoot, 'LumaCore.dll')
        ]
    });

    const result = await fixture.installer.checkAndInstall(steamRoot, 'en');

    assert.deepEqual(result, { installed: true, alreadyInstalled: false, cancelled: false });
    assert.deepEqual(
        fixture.copied.map(entry => path.basename(entry.destPath)),
        ['OpenSteamTool.dll', 'dwmapi.dll', 'xinput1_4.dll', 'merlin-helper.dll']
    );
    assert.deepEqual(fixture.removed, [path.join(steamRoot, 'LumaCore.dll')]);
    assert.equal(fixture.existingPaths.has(path.join(steamRoot, 'LumaCore.dll')), false);
    assert.deepEqual(fixture.notifications, [{ channel: 'files-status', payload: { ok: true } }]);
});

test('reports the file and Windows error without assuming Steam holds the lock', async () => {
    const steamRoot = path.normalize('C:\\Steam');
    const fixture = createFixture({
        existing: [
            path.join('C:\\bundle', 'OpenSteamTool.dll'),
            path.join('C:\\bundle', 'dwmapi.dll'),
            path.join('C:\\bundle', 'xinput1_4.dll'),
            path.join('C:\\bundle', 'merlin-helper.dll')
        ]
    });

    fixture.installer = createDllInstaller({
        fs: {
            ...{
                existsSync: filePath => fixture.existingPaths.has(path.normalize(filePath)),
                rmSync: () => {},
                mkdirSync: () => {},
                copyFileSync(srcPath, destPath) {
                    const normalizedDest = path.normalize(destPath);
                    if (normalizedDest === path.join(steamRoot, 'dwmapi.dll')) {
                        const error = new Error('locked');
                        error.code = 'EBUSY';
                        throw error;
                    }
                    fixture.existingPaths.add(normalizedDest);
                }
            }
        },
        path,
        dialog: { async showMessageBox() { return { response: 0 }; } },
        requiredFiles: [
            { name: 'OpenSteamTool.dll', sourceName: 'OpenSteamTool.dll', relativeDestination: 'OpenSteamTool.dll' },
            { name: 'dwmapi.dll', sourceName: 'dwmapi.dll', relativeDestination: 'dwmapi.dll' },
            { name: 'xinput1_4.dll', sourceName: 'xinput1_4.dll', relativeDestination: 'xinput1_4.dll' },
            { name: 'merlin-helper.dll', sourceName: 'merlin-helper.dll', relativeDestination: 'merlin-helper.dll' }
        ],
        getSourcePath: file => path.join('C:\\bundle', file.sourceName),
        getMainWindow: () => ({
            webContents: { send() {} }
        })
    });

    await assert.rejects(
        fixture.installer.checkAndInstall(steamRoot, 'en'),
        /Merlin could not replace dwmapi\.dll \(EBUSY\)/
    );
});

test('repair skips an identical existing DLL even if it cannot be replaced', async () => {
    const steamRoot = path.normalize('C:\\Steam');
    const fixture = createFixture({
        existing: [
            path.join('C:\\bundle', 'OpenSteamTool.dll'),
            path.join('C:\\bundle', 'dwmapi.dll'),
            path.join('C:\\bundle', 'xinput1_4.dll'),
            path.join('C:\\bundle', 'merlin-helper.dll'),
            path.join(steamRoot, 'OpenSteamTool.dll'),
        ]
    });

    const result = await fixture.installer.checkAndInstall(steamRoot, 'en');
    assert.equal(result.installed, true);
    assert.equal(fixture.copied.some(entry => path.basename(entry.destPath) === 'OpenSteamTool.dll'), false);
    assert.deepEqual(fixture.copied.map(entry => path.basename(entry.destPath)),
        ['dwmapi.dll', 'xinput1_4.dll', 'merlin-helper.dll']);
});

test('repair identifies access denied without claiming Steam is running', async () => {
    const root = nativeFs.mkdtempSync(nativePath.join(os.tmpdir(), 'merlin-repair-access-'));
    try {
        const source = nativePath.join(root, 'source.dll');
        nativeFs.writeFileSync(source, 'content');
        const mockedFs = {
            ...nativeFs,
            copyFileSync() { const error = new Error('access denied'); error.code = 'EACCES'; throw error; }
        };
        const installer = createDllInstaller({
            fs: mockedFs, path: nativePath,
            dialog: { async showMessageBox() { return { response: 0 }; } },
            requiredFiles: [{ name: 'OpenSteamTool.dll', relativeDestination: 'OpenSteamTool.dll' }],
            getSourcePath: () => source, getMainWindow: () => null
        });
        await assert.rejects(installer.checkAndInstall(root), /OpenSteamTool\.dll \(EACCES\).*access may be denied/);
    } finally {
        nativeFs.rmSync(root, { recursive: true, force: true });
    }
});
