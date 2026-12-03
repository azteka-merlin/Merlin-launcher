const test = require('node:test');
const assert = require('node:assert/strict');
const { runFolderTransferPipeline } = require('../src/main/custom-games/folder-transfer-pipeline');
const tick = () => new Promise(resolve => setImmediate(resolve));
const gate = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const bundle = id => ({ id, sizeBytes: 1024, members: [{}] });
async function until(predicate) {
    for (let i = 0; i < 1000; i++) { if (predicate()) return; await tick(); }
    throw new Error('fixture_did_not_advance');
}

test('small packages download and extract before an unfinished large file completes', async () => {
    const largeGate = gate(); const events = [];
    const task = runFolderTransferPipeline({ files: [{ id: 'large', sizeBytes: 80 * 1024 ** 2 }, bundle('small')],
        download: async file => { events.push(`download:${file.id}`); if (file.id === 'large') await largeGate.promise; },
        extract: async file => events.push(`extract:${file.id}`) });
    try {
        await until(() => events.includes('extract:small'));
        assert.deepEqual(events, ['download:large', 'download:small', 'extract:small']);
    } finally { largeGate.resolve(); await task; }
});

test('slow extraction does not occupy download slots; the backlog stays bounded and direct files can pass it', async () => {
    const extractionGate = gate(); const downloaded = [], extracted = [];
    let activeDownloads = 0, peakDownloads = 0, activeExtractions = 0, peakExtractions = 0;
    const files = Array.from({ length: 15 }, (_, i) => bundle(`bundle-${i}`));
    files.push({ id: 'direct', sizeBytes: 1 });
    const task = runFolderTransferPipeline({ files, maxPendingBundles: 6, downloadConcurrency: 2, extractionConcurrency: 2,
        download: async file => {
            activeDownloads++; peakDownloads = Math.max(peakDownloads, activeDownloads);
            await tick(); downloaded.push(file.id); activeDownloads--;
        },
        extract: async file => {
            activeExtractions++; peakExtractions = Math.max(peakExtractions, activeExtractions);
            await extractionGate.promise; extracted.push(file.id); activeExtractions--;
        } });
    try {
        await until(() => downloaded.includes('direct'));
        assert.equal(downloaded.filter(id => id.startsWith('bundle')).length, 6);
        assert.equal(extracted.length, 0);
        assert.equal(activeExtractions, 2);
    } finally { extractionGate.resolve(); await task; }
    assert.equal(extracted.length, 15);
    assert.ok(peakDownloads <= 2); assert.ok(peakExtractions <= 2);
});

test('resumed ready bundles take priority and block additional bundle downloads until space becomes available', async () => {
    const extractionGate = gate(), downloaded = [];
    const task = runFolderTransferPipeline({ files: [bundle('new'), { id: 'direct', sizeBytes: 1 }],
        readyBundles: Array.from({ length: 8 }, (_, i) => bundle(`ready-${i}`)),
        download: async file => downloaded.push(file.id), extract: () => extractionGate.promise });
    try {
        await until(() => downloaded.includes('direct'));
        assert.deepEqual(downloaded, ['direct']);
    } finally { extractionGate.resolve(); await task; }
    assert.ok(downloaded.includes('new'));
});

test('an extraction failure aborts transfers and waits for active tasks before rejecting', async () => {
    const controller = new AbortController(); const extractionGate = gate(); const started = [];
    let downloadStopped = false;
    const task = runFolderTransferPipeline({ files: [{ id: 'large', sizeBytes: 80 * 1024 ** 2 }, bundle('small'), bundle('waiting')],
        downloadConcurrency: 2, maxPendingBundles: 1, signal: controller.signal, onError: () => controller.abort(),
        download: async file => {
            started.push(file.id);
            if (file.id === 'large') {
                await new Promise(resolve => controller.signal.addEventListener('abort', resolve, { once: true }));
                await tick(); downloadStopped = true; throw new Error('cancelled');
            }
        }, extract: async () => { await extractionGate.promise; throw new Error('checksum_mismatch'); } });
    const rejection = assert.rejects(task, /checksum_mismatch/);
    await until(() => started.includes('small')); extractionGate.resolve(); await rejection;
    assert.equal(downloadStopped, true); assert.equal(started.includes('waiting'), false);
});

test('cancellation while bundle admission is blocked does not start queued work', async () => {
    const controller = new AbortController(); const started = [];
    const task = runFolderTransferPipeline({ files: [bundle('a'), bundle('b')], maxPendingBundles: 1,
        signal: controller.signal, download: async file => started.push(file.id),
        extract: () => new Promise(resolve => controller.signal.addEventListener('abort', resolve, { once: true })) });
    const rejection = assert.rejects(task, /cancelled/);
    await until(() => started.length === 1); await tick(); controller.abort(); await rejection;
    assert.deepEqual(started, ['a']);
});
