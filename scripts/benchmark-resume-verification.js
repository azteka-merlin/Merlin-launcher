// Synthetic local benchmark; never reads installed games or calls the API.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { verifyInstalledFiles } = require('../src/main/custom-games/integrity');

async function main() {
    const temp = fs.realpathSync.native(os.tmpdir());
    const root = fs.mkdtempSync(path.join(temp, 'merlin-resume-bench-'));
    const files = [], data = Buffer.alloc(4096, 37);
    const digest = createHash('sha256').update(data).digest('hex');
    try {
        for (let i = 0; i < 2000; i++) {
            const relative = `Data/${i % 32}/${i}.bin`, target = path.join(root, relative);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, data);
            files.push({ path: relative, sizeBytes: data.length, sha256: digest });
        }
        // Reproduces the former per-member lstat and serial 8 MiB stream hashing.
        const serial = async () => {
            for (const file of files) {
                const target = path.join(root, file.path), stat = await fs.promises.lstat(target);
                if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== file.sizeBytes) throw new Error('invalid_fixture');
                const hash = createHash('sha256');
                for await (const chunk of fs.createReadStream(target, { highWaterMark: 8 * 1024 ** 2 })) hash.update(chunk);
                if (hash.digest('hex') !== file.sha256) throw new Error('invalid_fixture');
            }
        };
        const parallel = async () => {
            const result = await verifyInstalledFiles(root, { files, totalSizeBytes: files.length * data.length });
            if (!result.healthy || result.checkedFiles !== files.length) throw new Error('invalid_fixture');
        };
        const timings = { serial: [], parallel: [] };
        for (const name of ['serial', 'parallel', 'parallel', 'serial']) {
            const start = performance.now();
            await (name === 'serial' ? serial() : parallel());
            timings[name].push(Math.round(performance.now() - start));
        }
        const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;
        console.log(JSON.stringify({ files: files.length, bytes: files.length * data.length,
            milliseconds: timings, speedup: +(mean(timings.serial) / mean(timings.parallel)).toFixed(2) }, null, 2));
    } finally {
        if (path.dirname(path.resolve(root)) !== temp || !path.basename(root).startsWith('merlin-resume-bench-')) {
            throw new Error('unsafe_benchmark_cleanup');
        }
        fs.rmSync(root, { recursive: true, force: true });
    }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
