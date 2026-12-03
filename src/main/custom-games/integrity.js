const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { safeEntryPath } = require('./safe-zip');
const { MAX_R2_OBJECT_BYTES } = require('./size-limits');

const MAX_ISSUES = 100;

function normalizeIntegrityManifest(value, gameId, archiveKey, root) {
    if (value?.version !== 1 || value.gameId !== gameId || value.archiveKey !== archiveKey ||
        !Array.isArray(value.files) || value.files.length < 1 ||
        !Number.isSafeInteger(value.totalSizeBytes) || value.totalSizeBytes < 0) {
        throw new Error('invalid_integrity_manifest');
    }
    let total = 0;
    const seen = new Set();
    const files = value.files.map(file => {
        if (!file || typeof file.path !== 'string' || file.path.length > 32767 ||
            !Number.isSafeInteger(file.sizeBytes) || file.sizeBytes < 0 ||
            typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(file.sha256)) throw new Error('invalid_integrity_manifest');
        let target;
        try { target = safeEntryPath(root, file.path); }
        catch { throw new Error('invalid_integrity_manifest'); }
        const relative = path.relative(root, target).toLowerCase();
        if (seen.has(relative)) throw new Error('invalid_integrity_manifest');
        seen.add(relative);
        total += file.sizeBytes;
        if (!Number.isSafeInteger(total)) throw new Error('invalid_integrity_manifest');
        let zip;
        if (file.zip != null) {
            if (![0, 8, 9].includes(file.zip.method) || !Number.isSafeInteger(file.zip.compressedSize) ||
                file.zip.compressedSize < 0 || file.zip.compressedSize > MAX_R2_OBJECT_BYTES) throw new Error('invalid_integrity_manifest');
            zip = { method: file.zip.method, compressedSize: file.zip.compressedSize };
        }
        return { path: file.path, sizeBytes: file.sizeBytes, sha256: file.sha256.toLowerCase(), ...(zip ? { zip } : {}) };
    });
    if (total !== value.totalSizeBytes) throw new Error('invalid_integrity_manifest');
    for (const relative of seen) {
        let separator = relative.indexOf(path.sep);
        while (separator !== -1) {
            if (seen.has(relative.slice(0, separator))) throw new Error('invalid_integrity_manifest');
            separator = relative.indexOf(path.sep, separator + 1);
        }
    }
    return { version: 1, gameId, archiveKey, totalSizeBytes: total, files };
}

async function verifyInstalledFiles(root, manifest, onProgress = () => {}, signal = null, onIssue = () => {}, options = {}) {
    const result = { healthy: true, totalFiles: manifest.files.length, checkedFiles: 0,
        totalBytes: manifest.totalSizeBytes, bytes: 0, missingFiles: 0, corruptFiles: 0, unreadableFiles: 0, issues: [] };
    const concurrency = Math.max(1, Math.min(4, Number(options.concurrency) || 4));
    const smallLimit = 128 * 1024;
    const issues = [], inFlight = new Map();
    let next = 0, failure = null, lastReportAt = 0;
    const cancelled = () => { if (signal?.aborted) throw new Error('cancelled'); if (failure) throw failure; };
    const reportIssue = (index, file, reason) => {
        result.healthy = false;
        result[reason === 'missing' ? 'missingFiles' : reason === 'changed' ? 'corruptFiles' : 'unreadableFiles']++;
        if (issues.length < MAX_ISSUES || index < issues[issues.length - 1].index) {
            issues.push({ index, path: file.path, reason });
            issues.sort((a, b) => a.index - b.index);
            if (issues.length > MAX_ISSUES) issues.pop();
        }
        onIssue(file.path);
    };
    const report = (force = false) => {
        const now = Date.now();
        if (!force && now - lastReportAt < 100) return;
        lastReportAt = now;
        onProgress({ ...result, issues: undefined,
            bytes: result.bytes + [...inFlight.values()].reduce((sum, bytes) => sum + bytes, 0) });
    };
    const rootReal = await fs.promises.realpath(root);
    if (rootReal.toLowerCase() !== path.resolve(root).toLowerCase()) throw new Error('unsafe_install_path');
    const verifyFile = async (file, index, buffer) => {
        cancelled();
        const target = safeEntryPath(root, file.path);
        let handle;
        try {
            const stat = await fs.promises.lstat(target);
            const real = await fs.promises.realpath(target);
            if (!stat.isFile() || stat.isSymbolicLink() || real.toLowerCase() !== target.toLowerCase()) {
                reportIssue(index, file, 'unreadable');
            } else if (stat.size !== file.sizeBytes) {
                reportIssue(index, file, 'changed');
            } else {
                const hash = createHash('sha256');
                let bytes = 0;
                handle = await fs.promises.open(target, 'r');
                const opened = await handle.stat();
                if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) {
                    reportIssue(index, file, 'unreadable');
                } else {
                    const consume = chunk => {
                        cancelled(); hash.update(chunk); bytes += chunk.length;
                        inFlight.set(index, Math.min(file.sizeBytes, bytes)); report();
                    };
                    if (file.sizeBytes <= smallLimit) {
                        // A bounded extra byte detects growth without readFile's
                        // potentially unbounded allocation or per-file streams.
                        while (bytes <= file.sizeBytes) {
                            cancelled();
                            const { bytesRead } = await handle.read(buffer, bytes, file.sizeBytes + 1 - bytes, bytes);
                            if (!bytesRead) break;
                            consume(buffer.subarray(bytes, bytes + bytesRead));
                        }
                    } else {
                        const stream = fs.createReadStream(target, { fd: handle.fd, autoClose: false,
                            highWaterMark: 4 * 1024 * 1024, ...(signal ? { signal } : {}) });
                        for await (const chunk of stream) {
                            consume(chunk);
                            if (bytes > file.sizeBytes) break;
                        }
                    }
                    if (bytes !== file.sizeBytes || hash.digest('hex') !== file.sha256) reportIssue(index, file, 'changed');
                }
            }
        } catch (error) {
            cancelled();
            reportIssue(index, file, error.code === 'ENOENT' ? 'missing' : 'unreadable');
        } finally { await handle?.close(); }
        inFlight.delete(index);
        result.bytes += file.sizeBytes;
        result.checkedFiles++;
        report();
    };
    const worker = async () => {
        const buffer = Buffer.allocUnsafe(smallLimit + 1);
        while (next < manifest.files.length) {
            cancelled();
            const index = next++;
            try { await verifyFile(manifest.files[index], index, buffer); }
            catch (error) { failure ??= error; throw error; }
        }
    };
    const settled = await Promise.allSettled(Array.from({ length: Math.min(concurrency, manifest.files.length) }, worker));
    if (settled.some(item => item.status === 'rejected')) throw failure || new Error('cancelled');
    cancelled();
    result.issues = issues.map(({ path, reason }) => ({ path, reason }));
    report(true);
    return result;
}

module.exports = { normalizeIntegrityManifest, verifyInstalledFiles };
