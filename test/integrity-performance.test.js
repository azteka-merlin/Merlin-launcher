const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { verifyInstalledFiles } = require('../src/main/custom-games/integrity');
function fixture(t, sizes) {
    const parent = fs.realpathSync.native(os.tmpdir());
    const root = fs.mkdtempSync(path.join(parent, 'merlin-integrity-parallel-'));
    t.after(() => {
        assert.equal(path.dirname(path.resolve(root)), parent);
        fs.rmSync(root, { recursive: true, force: true });
    });
    const files = sizes.map((size, index) => {
        const data = Buffer.alloc(size, index % 255);
        const relative = `${index}.bin`; fs.writeFileSync(path.join(root, relative), data);
        return { path: relative, sizeBytes: size, sha256: createHash('sha256').update(data).digest('hex') };
    });
    return { root, manifest: { files, totalSizeBytes: sizes.reduce((sum, size) => sum + size, 0) } };
}

test('parallel verification hashes small, empty and streamed files with monotonic aggregate progress', async t => {
    const { root, manifest } = fixture(t, [0, 1, 128 * 1024, 128 * 1024 + 1, 5 * 1024 ** 2]);
    const progress = [];
    const result = await verifyInstalledFiles(root, manifest, state => progress.push(state));
    assert.equal(result.healthy, true); assert.equal(result.checkedFiles, 5);
    assert.equal(result.bytes, manifest.totalSizeBytes);
    for (let i = 1; i < progress.length; i++) {
        assert.ok(progress[i].bytes >= progress[i - 1].bytes);
        assert.ok(progress[i].checkedFiles >= progress[i - 1].checkedFiles);
        assert.ok(progress[i].bytes <= manifest.totalSizeBytes);
    }
    assert.equal(progress.at(-1).checkedFiles, 5);
});

test('all corrupt files feed repair while the visible sample remains capped and in manifest order', async t => {
    const { root, manifest } = fixture(t, Array(130).fill(16));
    for (const file of manifest.files) fs.writeFileSync(path.join(root, file.path), Buffer.alloc(16, 254));
    const repair = [];
    const result = await verifyInstalledFiles(root, manifest, () => {}, null, relative => repair.push(relative));
    assert.equal(result.corruptFiles, 130); assert.equal(repair.length, 130);
    assert.deepEqual(result.issues, manifest.files.slice(0, 100).map(file => ({ path: file.path, reason: 'changed' })));
});

test('verification limits open files and closes every handle on cancellation', async t => {
    const { root, manifest } = fixture(t, Array(24).fill(1024));
    const open = fs.promises.open; let active = 0, peak = 0;
    fs.promises.open = async (...args) => {
        const handle = await open(...args); active++; peak = Math.max(peak, active);
        const close = handle.close.bind(handle);
        handle.close = async () => { try { return await close(); } finally { active--; } };
        return handle;
    };
    try {
        const controller = new AbortController();
        await assert.rejects(verifyInstalledFiles(root, manifest, () => controller.abort(), controller.signal), /cancelled/);
        assert.ok(peak > 1 && peak <= 4); assert.equal(active, 0);
    } finally { fs.promises.open = open; }
});

test('a file replaced between path validation and open is rejected', async t => {
    const { root, manifest } = fixture(t, [1024]);
    const open = fs.promises.open;
    fs.promises.open = async (...args) => {
        const replacement = path.join(root, 'replacement');
        fs.writeFileSync(replacement, Buffer.alloc(1024, 0));
        fs.renameSync(replacement, args[0]);
        return open(...args);
    };
    try {
        const result = await verifyInstalledFiles(root, manifest);
        assert.equal(result.healthy, false); assert.equal(result.unreadableFiles, 1);
    } finally { fs.promises.open = open; }
});

test('small files that grow during verification are bounded and reported as changed', async t => {
    const { root, manifest } = fixture(t, [1024]);
    const open = fs.promises.open;
    fs.promises.open = async (...args) => { fs.appendFileSync(args[0], Buffer.alloc(4096)); return open(...args); };
    try { assert.equal((await verifyInstalledFiles(root, manifest)).corruptFiles, 1); }
    finally { fs.promises.open = open; }
});
