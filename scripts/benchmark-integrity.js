// Isolated synthetic disk benchmark; never reads or modifies installed games.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { verifyInstalledFiles } = require('../src/main/custom-games/integrity');

async function main() {
    const repo = path.resolve(__dirname, '..');
    const filename = path.join(repo, 'src/main/custom-games/integrity.js');
    const baseline = new Module(filename, module);
    baseline.filename = filename; baseline.paths = Module._nodeModulePaths(path.dirname(filename));
    const baselineRef = process.argv[2] || '141501e';
    baseline._compile(execFileSync('git', ['show', `${baselineRef}:src/main/custom-games/integrity.js`], { cwd: repo, encoding: 'utf8' }), filename);
    const temp = fs.realpathSync.native(os.tmpdir());
    const root = fs.mkdtempSync(path.join(temp, 'merlin-integrity-bench-'));
    const hash = data => createHash('sha256').update(data).digest('hex');
    const files = [];
    try {
        const small = Buffer.alloc(4096, 37), large = Buffer.alloc(8 * 1024 ** 2, 83);
        for (let i = 0; i < 4000; i++) {
            const relative = `data/${i % 32}/${i}.bin`;
            const target = path.join(root, relative);
            fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, small);
            files.push({ path: relative, sizeBytes: small.length, sha256: hash(small) });
        }
        for (let i = 0; i < 4; i++) {
            const relative = `large-${i}.bin`; fs.writeFileSync(path.join(root, relative), large);
            files.push({ path: relative, sizeBytes: large.length, sha256: hash(large) });
        }
        const manifest = { files, totalSizeBytes: files.reduce((sum, file) => sum + file.sizeBytes, 0) };
        const timings = { baseline: [], optimized: [] };
        // Alternating order reduces first-run filesystem-cache bias.
        for (const name of ['baseline', 'optimized', 'optimized', 'baseline']) {
            const start = process.hrtime.bigint();
            const verify = name === 'baseline' ? baseline.exports.verifyInstalledFiles : verifyInstalledFiles;
            const result = await verify(root, manifest, () => {}, new AbortController().signal);
            if (!result.healthy || result.checkedFiles !== files.length) throw new Error(JSON.stringify({ name, ...result, issues: result.issues.slice(0, 3) }));
            timings[name].push(Number(process.hrtime.bigint() - start) / 1e6);
        }
        const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;
        console.log(JSON.stringify({ baselineRef, files: files.length, bytes: manifest.totalSizeBytes,
            milliseconds: timings, baselineMeanMs: Math.round(mean(timings.baseline)),
            optimizedMeanMs: Math.round(mean(timings.optimized)),
            speedup: +(mean(timings.baseline) / mean(timings.optimized)).toFixed(2) }, null, 2));
    } finally {
        if (path.dirname(path.resolve(root)) !== temp || !path.basename(root).startsWith('merlin-integrity-bench-')) {
            throw new Error('unsafe_benchmark_cleanup');
        }
        fs.rmSync(root, { recursive: true, force: true });
    }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
