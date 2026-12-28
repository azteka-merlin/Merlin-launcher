const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Readable } = require('node:stream');
const AdmZip = require('adm-zip');
const { createCustomGamesService } = require('../src/main/custom-games/custom-games-service');

const ID = 'bbf7818f-ef27-4463-b4ea-296b68949689';
const OTHER = 'd1eec9d5-e74a-4fd3-8852-717dc81b398e';
const ZIP_ID = 'aef7818f-ef27-4463-b4ea-296b68949689';
const MARGIN = 512 * 1024 ** 2;
const hash = data => createHash('sha256').update(data).digest('hex');

function bundleFixture(t, damage) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'merlin-bundle-resume-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const disk = path.join(root, 'disk');
    const games = path.join(disk, 'Merlin-games');
    const staging = path.join(games, `.merlin-installing-${ID}`);
    const downloads = path.join(games, '.merlin-downloads');
    fs.mkdirSync(path.join(staging, 'Data'), { recursive: true });
    fs.mkdirSync(downloads);
    const bytes = Buffer.from('resume content');
    const members = Array.from({ length: 12 }, (_, i) => ({ path: `Data/${i}.bin`, sizeBytes: bytes.length, sha256: hash(bytes) }));
    const zip = new AdmZip();
    for (const member of members) {
        zip.addFile(member.path, bytes);
        fs.writeFileSync(path.join(staging, member.path), bytes);
    }
    if (damage === 'corrupt') fs.writeFileSync(path.join(staging, members[4].path), Buffer.alloc(bytes.length, 0));
    if (damage === 'missing') fs.unlinkSync(path.join(staging, members[4].path));
    const archive = zip.toBuffer();
    const bundle = { id: OTHER, sizeBytes: archive.length, sha256: hash(archive), files: members };
    const item = { id: ID, name: 'Bundle Resume', installName: 'Bundle Resume', packageType: 'folder',
        archiveKey: 'folder/bundle-resume', archiveSize: bytes.length * members.length, executablePath: null };
    const stateFile = path.join(downloads, `${ID}.folder.json`);
    fs.writeFileSync(stateFile, JSON.stringify({ id: ID, packageKey: item.archiveKey, totalBytes: item.archiveSize,
        files: [{ id: OTHER, path: `.merlin-bundle-${OTHER}.zip`, sizeBytes: archive.length, etag: null, sha256: bundle.sha256 }],
        extractedBundles: [OTHER] }));
    let requests = 0;
    const service = createCustomGamesService({ app: { getPath: () => root }, shell: {},
        apiBaseUrl: 'https://api.example.test/api', testDriveRoot: () => disk, initialCatalog: [item],
        authSession: { getAccessToken: async () => 'local-test-only' }, axios: { get: async (url, options) => {
            if (url.endsWith('/manifest')) return { data: { gameId: ID, totalSizeBytes: item.archiveSize, files: [], bundles: [bundle] } };
            if (url.endsWith('/custom-games')) return { data: { games: [item] } };
            assert.ok(url.endsWith(`/files/${OTHER}`)); requests++;
            const [, start, end] = /bytes=(\d+)-(\d+)/.exec(options.headers.Range);
            return { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${archive.length}` },
                data: Readable.from([archive.subarray(Number(start), Number(end) + 1)]) };
        } } });
    return { service, members, bytes, staging, stateFile, requests: () => requests };
}

for (const damage of [null, 'corrupt', 'missing']) {
    test(`resumed extracted bundle verifies all files with progress (${damage || 'intact'})`, async t => {
        const f = bundleFixture(t, damage), progress = [];
        const result = await f.service.install(ID, 'X', event => progress.push(event));
        assert.equal(result.success, true, JSON.stringify(result));
        assert.equal(f.requests(), damage ? 1 : 0, 'reuses intact bundles and redownloads damaged ones');
        for (const member of f.members) assert.deepEqual(fs.readFileSync(path.join(result.path, member.path)), f.bytes);
        assert.ok(progress.some(event => event.stage === 'verifying' && event.totalFiles === f.members.length && event.checkedFiles === f.members.length));
    });
}

test('cancel while checking extracted bundles stops before any transfer', async t => {
    const f = bundleFixture(t);
    let cancel;
    const result = await f.service.install(ID, 'X', event => {
        if (event.stage === 'verifying' && !cancel) cancel = f.service.cancel();
    });
    await cancel;
    assert.equal(result.code, 'cancelled');
    assert.equal(f.requests(), 0);
    assert.equal(fs.existsSync(f.staging), false);
    assert.equal(fs.existsSync(f.stateFile), false);
});

function fixture(t, { remainingSpace = 8, source } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'merlin-resume-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const disk = path.join(root, 'disk');
    const gamesRoot = path.join(disk, 'Merlin-games');
    const downloads = path.join(gamesRoot, '.merlin-downloads');
    const staging = path.join(gamesRoot, `.merlin-installing-${ID}`);
    fs.mkdirSync(downloads, { recursive: true });
    fs.mkdirSync(staging);
    const data = [Buffer.from('complete'), Buffer.from('partialdone')];
    const files = data.map((bytes, index) => ({ id: index ? OTHER : ZIP_ID, path: `${index}.bin`,
        sizeBytes: bytes.length, sha256: hash(bytes), etag: null }));
    const item = { id: ID, name: 'Resume Game', installName: 'Resume Game', packageType: 'folder',
        archiveKey: 'folder/new-version', archiveSize: 999, executablePath: null };
    const total = data.reduce((sum, bytes) => sum + bytes.length, 0);
    const snapshot = { ...item, archiveKey: 'folder/old-version', archiveSize: total };
    const stateFile = path.join(downloads, `${ID}.folder.json`);
    fs.writeFileSync(stateFile, JSON.stringify({ id: ID, source, packageKey: snapshot.archiveKey,
        totalBytes: total, snapshot, files }));
    fs.writeFileSync(path.join(staging, '0.bin'), data[0]);
    fs.writeFileSync(path.join(staging, '1.bin'), data[1].subarray(0, 3));
    const ranges = [];
    const axios = { get: async (url, options) => {
        if (url.endsWith('/custom-games')) return { data: { games: [item] } };
        assert.equal(options.headers['X-Merlin-Version'], '2.7.0');
        assert.equal(options.params.archiveKey, snapshot.archiveKey, 'retains the interrupted version');
        if (url.endsWith('/manifest')) return { data: { gameId: ID, totalSizeBytes: total, files } };
        const index = files.findIndex(file => url.endsWith(`/files/${file.id}`));
        assert.notEqual(index, -1);
        ranges.push(options.headers.Range);
        const [, start, end] = /bytes=(\d+)-(\d+)/.exec(options.headers.Range);
        return { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${data[index].length}` },
            data: Readable.from([data[index].subarray(Number(start), Number(end) + 1)]) };
    } };
    // Tiny real files, with a simulated disk that can fit only the missing bytes
    // plus the production safety margin, rather than a 200 GB test allocation.
    t.mock.method(fs, 'statfsSync', () => ({ bavail: MARGIN + remainingSpace, bsize: 1 }));
    t.mock.method(fs.promises, 'statfs', async () => ({ bavail: MARGIN + remainingSpace, bsize: 1 }));
    const makeService = () => createCustomGamesService({ app: { getPath: () => root, getVersion: () => '2.7.0' }, axios,
        authSession: { getAccessToken: async () => 'local-test-only' }, apiBaseUrl: 'https://api.example.test/api',
        initialCatalog: [item], testDriveRoot: () => disk, shell: {} });
    return { makeService, gamesRoot, downloads, staging, stateFile, ranges, data, snapshot, item };
}

test('reopening discovers the interrupted folder and downloads only missing bytes with limited free space', async t => {
    const f = fixture(t);
    const service = f.makeService();
    const list = await service.list();
    assert.equal(list.pendingDownloads.length, 1);
    assert.equal(list.pendingDownloads[0].drive, 'X');
    assert.equal(list.pendingDownloads[0].archiveKey, f.snapshot.archiveKey);
    const drive = service.listDrives(ID)[0];
    assert.equal(drive.spaceCheckPending, true);
    assert.equal(drive.requiredFreeBytes, 0, 'defers the disk decision to validated reuse, not the full game size');
    const result = await service.install(ID, 'X');
    assert.equal(result.success, true);
    assert.deepEqual(f.ranges, ['bytes=3-10']);
    for (let index = 0; index < f.data.length; index++) {
        assert.deepEqual(fs.readFileSync(path.join(result.path, `${index}.bin`)), f.data[index]);
    }
    assert.equal(fs.existsSync(f.stateFile), false);
    assert.equal((await f.makeService().list()).pendingDownloads.length, 0);
});

test('the existing validated disk guard still rejects insufficient remaining space and preserves the checkpoint', async t => {
    const f = fixture(t, { remainingSpace: 7 });
    const result = await f.makeService().install(ID, 'X');
    assert.equal(result.code, 'disk_space');
    assert.deepEqual(f.ranges, []);
    assert.equal(fs.existsSync(f.stateFile), true);
    assert.equal((await f.makeService().list()).pendingDownloads.length, 1);
});

test('canceling a recovered installation removes its temporary files and checkpoint', async t => {
    const f = fixture(t);
    const service = f.makeService();
    let cancel;
    const result = await service.install(ID, 'X', progress => {
        if (progress.stage === 'downloading' && !cancel) cancel = service.cancel();
    });
    await cancel;
    assert.equal(result.code, 'cancelled');
    assert.equal(fs.existsSync(f.staging), false);
    assert.equal(fs.existsSync(f.stateFile), false);
    assert.equal((await f.makeService().list()).pendingDownloads.length, 0);
});

test('finishing one game preserves other interrupted folder and ZIP downloads', async t => {
    const f = fixture(t);
    const folder = path.join(f.gamesRoot, `.merlin-installing-${OTHER}`);
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'pending.bin'), 'keep');
    const folderState = path.join(f.downloads, `${OTHER}.folder.json`);
    fs.writeFileSync(folderState, JSON.stringify({ id: OTHER, packageKey: 'other/folder', totalBytes: 20, files: [] }));
    const zip = path.join(f.downloads, `${ZIP_ID}.zip.part`);
    const zipState = path.join(f.downloads, `${ZIP_ID}.json`);
    fs.writeFileSync(zip, 'keep');
    fs.writeFileSync(zipState, JSON.stringify({ id: ZIP_ID, archiveKey: 'other/zip', size: 20, completed: [false] }));
    assert.equal((await f.makeService().install(ID, 'X')).success, true);
    for (const file of [folderState, path.join(folder, 'pending.bin'), zip, zipState]) assert.equal(fs.existsSync(file), true);
});

test('missing drives, checkpoints from another environment and installed games are not automatically recovered', async t => {
    const f = fixture(t, { source: 'staging.example.test' });
    assert.equal((await f.makeService().list()).pendingDownloads.length, 0);
    const state = JSON.parse(fs.readFileSync(f.stateFile));
    delete state.source;
    fs.writeFileSync(f.stateFile, JSON.stringify(state));
    fs.renameSync(f.staging, `${f.staging}-moved`);
    assert.equal((await f.makeService().list()).pendingDownloads.length, 0);
    fs.renameSync(`${f.staging}-moved`, f.staging);
    const target = path.join(f.gamesRoot, f.item.installName);
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, '.merlin-install.json'), JSON.stringify({ id: ID }));
    assert.equal((await f.makeService().list()).pendingDownloads.length, 0);
});
