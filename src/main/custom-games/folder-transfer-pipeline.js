// Keep network slots independent from extraction. Reserve bundle capacity before
// downloading, so slow disks cannot accumulate an unbounded ZIP backlog.
function runFolderTransferPipeline({ files, readyBundles = [], download, extract, signal,
    onError = () => {}, downloadConcurrency = 4, extractionConcurrency = 2,
    maxPendingBundles = 6, smallFileLimit = 64 * 1024 * 1024 }) {
    const groups = [false, true].map(small => [false, true].map(bundle => ({ index: 0,
        items: files.filter(file => (file.sizeBytes < smallFileLimit) === small && Boolean(file.members) === bundle)
            .sort((a, b) => b.sizeBytes - a.sizeBytes) })));
    let nextGroup = 0, remaining = files.length;
    let downloading = 0, extracting = 0, pendingBundles = readyBundles.length;
    const extractionQueue = [...readyBundles];
    let extractionIndex = 0, failure = null, ended = false;
    const take = () => {
        for (let attempt = 0; attempt < 2; attempt++) {
            const groupIndex = (nextGroup + attempt) % 2;
            const [direct, bundles] = groups[groupIndex];
            const directFile = direct.items[direct.index];
            const bundleFile = pendingBundles < maxPendingBundles ? bundles.items[bundles.index] : null;
            const file = !bundleFile || (directFile && directFile.sizeBytes >= bundleFile.sizeBytes) ? directFile : bundleFile;
            if (!file) continue;
            if (file === directFile) direct.index++; else bundles.index++;
            remaining--; nextGroup = 1 - groupIndex;
            return file;
        }
        return null;
    };
    return new Promise((resolve, reject) => {
        const fail = error => {
            if (failure) return;
            failure = error;
            try { onError(error); } catch { /* Preserve the original failure. */ }
        };
        const aborted = () => { fail(new Error('cancelled')); pump(); };
        const finish = () => {
            if (ended || downloading || extracting) return;
            if (!failure && (remaining || extractionIndex < extractionQueue.length)) return;
            ended = true; signal?.removeEventListener('abort', aborted);
            if (failure) reject(failure); else resolve();
        };
        const pump = () => {
            if (ended) return;
            while (!failure && extracting < extractionConcurrency && extractionIndex < extractionQueue.length) {
                const bundle = extractionQueue[extractionIndex++]; extracting++;
                Promise.resolve().then(() => extract(bundle)).catch(fail).finally(() => {
                    extracting--; pendingBundles--; pump();
                });
            }
            while (!failure && downloading < downloadConcurrency) {
                const file = take();
                if (!file) break;
                downloading++;
                if (file.members) pendingBundles++;
                Promise.resolve().then(() => download(file)).then(() => {
                    if (file.members) extractionQueue.push(file);
                }).catch(fail).finally(() => { downloading--; pump(); });
            }
            finish();
        };
        signal?.addEventListener('abort', aborted, { once: true });
        if (signal?.aborted) fail(new Error('cancelled'));
        pump();
    });
}

module.exports = { runFolderTransferPipeline };
