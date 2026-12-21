const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { removeGameFiles } = require('../src/main/custom-games/remove-game-files');

test('directory links reported as directories are unlinked without traversing their saves', async t => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'merlin-remove-link-'));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
    const root = path.join(temp, 'game'), saves = path.join(temp, 'saves');
    fs.mkdirSync(root); fs.mkdirSync(saves);
    fs.writeFileSync(path.join(saves, 'progress.sav'), 'keep');
    fs.writeFileSync(path.join(root, '.merlin-install.json'), '{}');
    const link = path.join(root, 'save');
    fs.symlinkSync(saves, link, process.platform === 'win32' ? 'junction' : 'dir');
    // Reproduce Electron/Node 20 Dirent classification even on newer runtimes.
    const opendir = fs.promises.opendir.bind(fs.promises);
    t.mock.method(fs.promises, 'opendir', async directory => {
        const handle = await opendir(directory);
        return { async *[Symbol.asyncIterator]() {
            for await (const entry of handle) {
                yield entry.name === 'save' ? { name: entry.name, isDirectory: () => true } : entry;
            }
        } };
    });
    const counts = await removeGameFiles(root, () => {});
    assert.deepEqual(counts, { totalItems: 1, removedItems: 1 });
    assert.equal(fs.existsSync(link), false);
    assert.equal(fs.readFileSync(path.join(saves, 'progress.sav'), 'utf8'), 'keep');
    assert.equal(fs.existsSync(path.join(root, '.merlin-install.json')), true);
});
