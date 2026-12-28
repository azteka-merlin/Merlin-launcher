const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { extractSafeZip, safeEntryPath } = require('./safe-zip');
const { createTransferMeter } = require('./transfer-progress');
const { runFolderTransferPipeline } = require('./folder-transfer-pipeline');
const { normalizeIntegrityManifest, verifyInstalledFiles } = require('./integrity');
const { createUpdatePlan, stageUpdate, applyUpdate, recoverUpdate, removeWorkspace, protectedFile } = require('./update-files');
const { privilegedGameOperations } = require('./privileged-game-operations');
const { removeGameFiles } = require('./remove-game-files');
const { MAX_R2_OBJECT_BYTES } = require('./size-limits');

const CHUNK_SIZE = 64 * 1024 * 1024;
const FOLDER_CHUNK_SIZE = 256 * 1024 * 1024;
const MAX_BUNDLE_MEMBER_SIZE = 200 * 1024 * 1024;
const DOWNLOAD_WORKERS = 4;
const SMALL_FILE_WORKERS = 12;
const SMALL_FILE_LIMIT = 64 * 1024 * 1024;
const DOWNLOAD_IDLE_TIMEOUT_MS = 45_000;
const INSTALL_SAFETY_BYTES = 512 * 1024 * 1024;
const MARKER = '.merlin-install.json';
const BASE_PROTOCOL_HEADERS = { 'x-merlin-custom-games-protocol': '2' };

function hasRunningGameProcess(directory) {
    if (process.platform !== 'win32') return Promise.resolve(false);
    const encoded = Buffer.from(`${path.resolve(directory)}${path.sep}`, 'utf8').toString('base64');
    const command = `$gameRoot = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')); ` +
        "$found = Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($gameRoot, [StringComparison]::OrdinalIgnoreCase) } | Select-Object -First 1; if ($found) { Write-Output 'running' }";
    return new Promise((resolve, reject) => execFile('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
        { windowsHide: true, timeout: 15000, maxBuffer: 8192 }, (error, output) => {
            if (error) reject(new Error('game_running_check_failed'));
            else resolve(output.trim() === 'running');
        }));
}

function validFolderManifestFileCount(files) {
    return Array.isArray(files) && files.length > 0;
}

function validArchiveSize(value) {
    const size = Number(value);
    return Number.isSafeInteger(size) && size > 0 && size <= MAX_R2_OBJECT_BYTES;
}

function requiredFreeBytes(archiveSize, partialSize = 0, packageType = 'zip') {
    const size = Number(archiveSize);
    if (packageType === 'folder') return Math.max(0, size - Number(partialSize)) + INSTALL_SAFETY_BYTES;
    return Math.max(0, size - Number(partialSize)) + size + INSTALL_SAFETY_BYTES;
}

function allocatedFileBytes(stat) {
    // A range download has its final logical size from truncate(), but a sparse
    // file may still need disk space for unfinished ranges.
    return Number.isFinite(stat.blocks) && stat.blocks >= 0
        ? Math.min(stat.size, stat.blocks * 512) : stat.size;
}

function runPowerShell(command, timeout = 15000) {
    return new Promise((resolve, reject) => execFile('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
        { windowsHide: true, timeout, maxBuffer: 64 * 1024 }, (error, output) => {
            if (error) reject(new Error('game_process_check_failed'));
            else resolve(output.trim());
        }));
}

async function findRunningExecutables(targets) {
    const entries = [...new Map(targets.filter(target => target && typeof target.id === 'string'
        && typeof target.executable === 'string' && typeof target.root === 'string')
        .map(target => [target.id, target])).values()];
    if (process.platform !== 'win32' || !entries.length) return new Set();
    const encoded = Buffer.from(JSON.stringify(entries), 'utf8').toString('base64');
    const command = `$targets = @(ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')))); ` +
        '$processPaths = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { $_.ExecutablePath } | ' +
        'ForEach-Object { $_.ExecutablePath }); $running = @(); foreach ($target in $targets) { ' +
        '$root = [string]$target.root; if (-not $root.EndsWith([IO.Path]::DirectorySeparatorChar)) { $root += [IO.Path]::DirectorySeparatorChar }; ' +
        '$match = $processPaths | Where-Object { [String]::Equals($_, [string]$target.executable, [StringComparison]::OrdinalIgnoreCase) ' +
        '-or $_.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) } | Select-Object -First 1; ' +
        'if ($match) { $running += [string]$target.id } }; ' +
        '$json = ConvertTo-Json -InputObject @($running) -Compress; [Console]::Out.Write($json)';
    let rows;
    try { rows = JSON.parse(await runPowerShell(command)); }
    catch { throw new Error('game_process_check_failed'); }
    return new Set((Array.isArray(rows) ? rows : rows ? [rows] : [])
        .filter(value => typeof value === 'string'));
}

async function requestCloseExecutable(executablePath, installRoot, privilegedCloseGame = privilegedGameOperations.closeGame) {
    if (process.platform !== 'win32') throw new Error('game_close_unsupported');
    const encoded = Buffer.from(JSON.stringify({ executable: executablePath, root: installRoot }), 'utf8').toString('base64');
    const command = `$target = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))); ` +
        '$root = [string]$target.root; if (-not $root.EndsWith([IO.Path]::DirectorySeparatorChar)) { $root += [IO.Path]::DirectorySeparatorChar }; ' +
        '$isTarget = { param($path) [String]::Equals($path, [string]$target.executable, [StringComparison]::OrdinalIgnoreCase) ' +
        '-or $path.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) }; ' +
        '$matches = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { $_.ExecutablePath -and (& $isTarget $_.ExecutablePath) }); ' +
        'if (-not $matches.Count) { [Console]::Out.Write("not_running"); exit 0 }; ' +
        'foreach ($row in $matches) { try { $proc = Get-Process -Id $row.ProcessId -ErrorAction Stop; [void]$proc.CloseMainWindow() } catch {} }; ' +
        '$deadline = [DateTime]::UtcNow.AddSeconds(12); do { $alive = @(); foreach ($row in $matches) { ' +
        '$current = Get-CimInstance Win32_Process -Filter ("ProcessId=" + [int]$row.ProcessId) -ErrorAction SilentlyContinue; ' +
        'if ($current.ExecutablePath -and (& $isTarget $current.ExecutablePath)) { $alive += $current } }; ' +
        'if (-not $alive.Count) { [Console]::Out.Write("closed"); exit 0 }; ' +
        'Start-Sleep -Milliseconds 400 } while ([DateTime]::UtcNow -lt $deadline); ' +
        '$accessDenied = $false; foreach ($row in $alive) { try { ' +
        '$current = Get-CimInstance Win32_Process -Filter ("ProcessId=" + [int]$row.ProcessId) -ErrorAction Stop; ' +
        'if ($current.ExecutablePath -and (& $isTarget $current.ExecutablePath)) { ' +
        'Stop-Process -Id $row.ProcessId -Force -ErrorAction Stop } } catch { ' +
        'if ($_.Exception -is [System.ComponentModel.Win32Exception] -or $_.FullyQualifiedErrorId -match "AccessDenied|UnauthorizedAccess") { $accessDenied = $true } } }; ' +
        '$deadline = [DateTime]::UtcNow.AddSeconds(4); do { $remaining = @(); foreach ($row in $alive) { ' +
        '$current = Get-CimInstance Win32_Process -Filter ("ProcessId=" + [int]$row.ProcessId) -ErrorAction SilentlyContinue; ' +
        'if ($current.ExecutablePath -and (& $isTarget $current.ExecutablePath)) { $remaining += $current } }; ' +
        'if (-not $remaining.Count) { [Console]::Out.Write("closed"); exit 0 }; ' +
        'Start-Sleep -Milliseconds 400 } while ([DateTime]::UtcNow -lt $deadline); ' +
        'if ($accessDenied) { [Console]::Out.Write("access_denied") } else { [Console]::Out.Write("timeout") }';
    let result;
    try { result = await runPowerShell(command, 22000); }
    catch { result = 'access_denied'; }
    if (result === 'closed' || result === 'not_running') return result;
    if (!['access_denied', 'timeout'].includes(result)) return result;

    try {
        const relativeExecutable = path.relative(installRoot, executablePath).replace(/\\/g, '/');
        const elevated = await privilegedCloseGame({ root: installRoot, executable: relativeExecutable, graceMilliseconds: 0 });
        if (elevated?.success) return 'closed';
        if (elevated?.code === 'game_not_running') return result === 'not_running' ? result : 'closed';
        if (['access_denied', 'game_path_not_allowed'].includes(elevated?.code)) return 'access_denied';
        if (elevated?.code === 'close_timeout') return 'timeout';
    } catch { /* An uninstalled helper leaves the existing same-user close path available. */ }
    return result;
}

function createCustomGamesService({ app, axios, authSession, apiBaseUrl, shell, testDriveRoot = null,
    downloadIdleTimeoutMs = DOWNLOAD_IDLE_TIMEOUT_MS,
    initialCatalog = null, installRunner = null, extractionConcurrency = 2, isGameRunning = hasRunningGameProcess }) {
    const dataRoot = app.getPath('userData');
    const version = app.getVersion?.();
    const PROTOCOL_HEADERS = { ...BASE_PROTOCOL_HEADERS,
        ...(typeof version === 'string' ? { 'X-Merlin-Version': version } : {}) };
    const source = new URL(apiBaseUrl).hostname.replace(/[^a-z0-9.-]/gi, '_');
    const registryFile = path.join(dataRoot, `custom-games-installs-${source}.json`);
    const cacheFile = path.join(dataRoot, `custom-games-catalog-${source}.json`);
    const integrityRoot = path.join(dataRoot, `custom-games-integrity-${source}`);
    let active = null;
    const progressListeners = new Set();
    const integrityProblems = new Map();
    let catalog = initialCatalog || loadJson(cacheFile, []);
    let registry = loadJson(registryFile, {});

    async function ensureGameRootAccess(letter) {
        if (process.platform !== 'win32') return;
        const drive = String(letter || '').trim().toUpperCase();
        if (!/^[C-Z]$/.test(drive)) throw new Error('invalid_drive');
        if (testDriveRoot) {
            const testGamesRoot = path.join(testDriveRoot(drive), 'Merlin-games');
            await fs.promises.mkdir(testGamesRoot, { recursive: true });
            await fs.promises.access(testGamesRoot, fs.constants.R_OK | fs.constants.W_OK);
            return;
        }
        const gamesRoot = `${drive}:\\Merlin-games`;
        try {
            await fs.promises.mkdir(gamesRoot, { recursive: true });
            await fs.promises.access(gamesRoot, fs.constants.R_OK | fs.constants.W_OK);
            return;
        } catch (error) {
            if (!['EACCES', 'EPERM', 'ENOENT'].includes(error.code)) throw error;
        }

        const result = await privilegedGameOperations.prepareDrive(drive);
        if (!result?.success) {
            const error = new Error(result?.code === 'helper_unavailable'
                ? 'game_folder_permission_helper_missing' : 'game_folder_permission_failed');
            error.helperCode = result?.code || null;
            throw error;
        }
        try {
            await fs.promises.access(gamesRoot, fs.constants.R_OK | fs.constants.W_OK);
        } catch { throw new Error('game_folder_permission_failed'); }
    }

    function loadJson(file, fallback) {
        try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
        catch { return fallback; }
    }

    async function sha256File(filePath, onProgress = () => {}, signal = null) {
        const hash = createHash('sha256');
        let bytesRead = 0;
        for await (const chunk of fs.createReadStream(filePath, { highWaterMark: 8 * 1024 * 1024 })) {
            if (signal?.aborted) throw new Error('cancelled');
            hash.update(chunk);
            bytesRead += chunk.length;
            onProgress(bytesRead);
        }
        return hash.digest('hex');
    }

    async function saveJson(file, value) {
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
        try {
            await fs.promises.writeFile(temp, JSON.stringify(value), 'utf8');
            for (let attempt = 0; ; attempt++) {
                try { await fs.promises.rename(temp, file); break; }
                catch (error) {
                    if (process.platform !== 'win32' || attempt >= 4 ||
                        !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
                    await new Promise(resolve => setTimeout(resolve, 20 * (attempt + 1)));
                }
            }
        } finally { await fs.promises.unlink(temp).catch(() => {}); }
    }

    function integrityFile(id, archiveKey) {
        return path.join(integrityRoot, `${createHash('sha256').update(`${id}\0${archiveKey}`).digest('hex')}.json`);
    }

    function transferParams(operation) {
        return { archiveKey: operation.item.archiveKey,
            ...(operation.downloadSessionId ? { downloadSessionId: operation.downloadSessionId } : {}) };
    }

    async function openDownloadSession(operation) {
        // Small injected HTTP adapters used by offline fixtures can expose GET only.
        if (typeof axios.post !== 'function') return;
        const token = await authSession.getAccessToken();
        const response = await axios.post(`${apiBaseUrl}/custom-games/${operation.item.id}/download-session`,
            { archiveKey: operation.item.archiveKey }, { headers: { ...PROTOCOL_HEADERS, Authorization: `Bearer ${token}` },
                timeout: 30000, signal: operation.controller.signal });
        const lease = response.data;
        if (typeof lease?.leaseId !== 'string' || !/^[a-zA-Z0-9_-]{1,120}$/.test(lease.leaseId) ||
            lease.archiveKey !== operation.item.archiveKey) throw new Error('invalid_download_session');
        operation.downloadSessionId = lease.leaseId;
        const snapshot = lease.game || lease.package || lease.snapshot || lease;
        if (snapshot && snapshot.archiveKey === operation.item.archiveKey) {
            for (const field of ['packageType', 'archiveSize', 'executablePath', 'origin', 'protectedPaths']) {
                if (snapshot[field] !== undefined) operation.item[field] = snapshot[field];
            }
        }
        operation.heartbeatTimer = setInterval(() => {
            if (operation.heartbeatPending) return;
            operation.heartbeatPending = (async () => {
                const accessToken = await authSession.getAccessToken();
                await axios.post(`${apiBaseUrl}/custom-games/${operation.item.id}/download-session/${lease.leaseId}/heartbeat`, {},
                    { headers: { ...PROTOCOL_HEADERS, Authorization: `Bearer ${accessToken}` }, timeout: 15000 });
            })().catch(() => { /* The next chunk or heartbeat retries a temporary network failure. */ })
                .finally(() => { operation.heartbeatPending = null; });
        }, 60000);
        operation.heartbeatTimer.unref?.();
    }

    async function closeDownloadSession(operation) {
        clearInterval(operation?.heartbeatTimer);
        if (!operation?.downloadSessionId) return;
        try {
            await operation.heartbeatPending;
            const token = await authSession.getAccessToken();
            await axios.post(`${apiBaseUrl}/custom-games/${operation.item.id}/download-session/${operation.downloadSessionId}/${operation.stage === 'completed' ? 'complete' : 'cancel'}`,
                {}, { headers: { ...PROTOCOL_HEADERS, Authorization: `Bearer ${token}` }, timeout: 10000 });
        } catch { /* A lost connection leaves a bounded lease for server-side expiry. */ }
    }

    function packageSnapshot(item) {
        return Object.fromEntries(['name', 'installName', 'packageType', 'archiveKey', 'archiveSize', 'executablePath',
            'origin', 'protectedPaths'].filter(field => item[field] !== undefined).map(field => [field, item[field]]));
    }

    function resumableItem(item, letter) {
        return pendingDownload(item, letter)?.item || { ...item };
    }

    function pendingDownload(item, letter) {
        if (!/^[a-z0-9-]{8,80}$/i.test(item.id)) return null;
        const gamesRoot = path.join(driveRoot(letter), 'Merlin-games');
        const downloads = path.join(gamesRoot, '.merlin-downloads');
        const regularFile = file => {
            try { const stat = fs.lstatSync(file); return stat.isFile() && !stat.isSymbolicLink(); }
            catch { return false; }
        };
        // Older checkpoints predate source tagging; keep their existing resume contract.
        const sameSource = state => !state.source || state.source === source;
        const zipPath = path.join(downloads, `${item.id}.json`);
        const folderPath = path.join(downloads, `${item.id}.folder.json`);
        const hasZip = regularFile(zipPath);
        const hasFolder = regularFile(folderPath);
        if (!hasZip && !hasFolder) return null;
        try { assertRealDirectory(gamesRoot); assertRealDirectory(downloads); }
        catch { return null; }
        const zip = hasZip ? loadJson(zipPath, null) : null;
        if (zip?.id === item.id &&
            typeof zip.archiveKey === 'string' && validArchiveSize(zip.size) && Array.isArray(zip.completed) &&
            zip.completed.length === Math.ceil(zip.size / CHUNK_SIZE) && sameSource(zip) &&
            regularFile(path.join(downloads, `${item.id}.zip.part`))) {
            const resumed = { ...item, ...zip.snapshot, id: item.id, archiveKey: zip.archiveKey, archiveSize: zip.size, packageType: 'zip' };
            return { item: resumed, drive: letter, path: installPath(letter, resumed.installName) };
        }
        const folder = hasFolder ? loadJson(folderPath, null) : null;
        if (folder?.id === item.id &&
            typeof folder.packageKey === 'string' && Number.isSafeInteger(folder.totalBytes) && folder.totalBytes > 0 &&
            Array.isArray(folder.files) && sameSource(folder)) {
            try { assertRealDirectory(path.join(gamesRoot, `.merlin-installing-${item.id}`)); }
            catch { return null; }
            const resumed = { ...item, ...folder.snapshot, id: item.id, archiveKey: folder.packageKey,
                archiveSize: folder.totalBytes, packageType: 'folder' };
            return { item: resumed, drive: letter, path: installPath(letter, resumed.installName) };
        }
        return null;
    }

    async function loadIntegrityManifest(id, archiveKey, root, signal, operation = null) {
        if (typeof archiveKey !== 'string' || !archiveKey) throw new Error('integrity_index_unavailable');
        const local = loadJson(integrityFile(id, archiveKey), null);
        if (local) {
            try { return normalizeIntegrityManifest(local, id, archiveKey, root); }
            catch { /* A damaged cache is replaced only with the exact server package. */ }
        }
        try {
            const token = await authSession.getAccessToken();
            const response = await axios.get(`${apiBaseUrl}/custom-games/${encodeURIComponent(id)}/integrity`, {
                params: { archiveKey, ...(operation?.downloadSessionId ? { downloadSessionId: operation.downloadSessionId } : {}) },
                headers: { ...PROTOCOL_HEADERS, Authorization: `Bearer ${token}` }, timeout: 15000, signal,
            });
            const manifest = normalizeIntegrityManifest(response.data, id, archiveKey, root);
            await saveJson(integrityFile(id, archiveKey), manifest);
            return manifest;
        } catch (error) {
            if (signal?.aborted) throw new Error('cancelled');
            const code = error.response?.data?.code || error.response?.data?.error;
            if (['package_changed', 'integrity_index_pending', 'integrity_index_unavailable'].includes(code)) throw new Error(code);
            if (error.message === 'invalid_integrity_manifest') throw error;
            throw new Error('integrity_unavailable');
        }
    }

    function driveRoot(letter) {
        if (!/^[C-Z]$/i.test(String(letter || ''))) throw new Error('invalid_drive');
        if (testDriveRoot) return testDriveRoot(letter.toUpperCase());
        const root = `${letter.toUpperCase()}:\\`;
        if (!fs.existsSync(root)) throw new Error('drive_unavailable');
        return root;
    }

    function assertRealDirectory(directory) {
        const actual = fs.realpathSync.native(directory);
        if (actual.toLowerCase() !== path.resolve(directory).toLowerCase()) throw new Error('unsafe_install_path');
    }

    function listDrives(gameId = null) {
        const item = gameId ? catalog.find(game => game.id === gameId) : null;
        const describe = (letter, root) => {
            const stats = fs.statfsSync(root);
            const pending = item && pendingDownload(item, letter);
            const packageItem = pending?.item || item;
            const partial = item && path.join(root, 'Merlin-games', '.merlin-downloads', `${item.id}.zip.part`);
            let partialSize = 0;
            if (partial) {
                try { const file = fs.lstatSync(partial); if (file.isFile() && !file.isSymbolicLink()) partialSize = allocatedFileBytes(file); }
                catch { /* This game has no partial download on this drive. */ }
            }
            return {
                letter, path: path.join(root, 'Merlin-games'),
                freeBytes: Number(stats.bavail) * Number(stats.bsize),
                // Folder checkpoints need the existing manifest/hash validation to
                // determine reusable bytes. Never reject them using the full size.
                spaceCheckPending: pending?.item.packageType === 'folder',
                resume: pending ? { id: item.id, drive: letter, path: pending.path,
                    ...packageSnapshot(pending.item) } : null,
                requiredFreeBytes: packageItem ? pending?.item.packageType === 'folder' ? 0
                    : requiredFreeBytes(packageItem.archiveSize, partialSize, packageItem.packageType) : null,
            };
        };
        if (testDriveRoot) return [describe('X', testDriveRoot('X'))];
        if (process.platform !== 'win32') return [];
        const drives = [];
        for (let code = 67; code <= 90; code++) {
            const letter = String.fromCharCode(code);
            try { if (fs.statSync(`${letter}:\\`).isDirectory()) drives.push(describe(letter, `${letter}:\\`)); }
            catch { /* Drive absent or inaccessible. */ }
        }
        return drives;
    }

    function installPath(letter, installName) {
        const root = path.join(driveRoot(letter), 'Merlin-games');
        if (!installName || installName === '.' || installName === '..' ||
            /[<>:"/\\|?*\x00-\x1f]/.test(installName) || /[. ]$/.test(installName)) throw new Error('invalid_install_name');
        const target = path.resolve(root, installName);
        if (path.dirname(target).toLowerCase() !== path.resolve(root).toLowerCase()) throw new Error('invalid_install_path');
        return target;
    }

    async function resolveInstalledExecutable(root, relative) {
        const normalized = String(relative || '').trim().replace(/\\/g, '/');
        if (!normalized || !/\.exe$/i.test(normalized)) throw new Error('play_unavailable');
        const target = path.resolve(root, ...normalized.split('/'));
        if (!target.toLowerCase().startsWith(`${path.resolve(root).toLowerCase()}${path.sep}`)) throw new Error('invalid_executable');
        const real = await fs.promises.realpath(target);
        if (!real.toLowerCase().startsWith(`${path.resolve(root).toLowerCase()}${path.sep}`)) throw new Error('invalid_executable');
        return real;
    }

    function markerFor(item, letter) {
        try {
            const target = installPath(letter, item.installName);
            const root = fs.realpathSync.native(target);
            if (root.toLowerCase() !== target.toLowerCase()) return null;
            const marker = loadJson(path.join(target, MARKER), null);
            return marker?.id === item.id ? { path: target, marker } : null;
        } catch { return null; }
    }

    function installed(item, drives = listDrives()) {
        const record = registry[item.id];
        if (record) {
            const match = markerFor({ ...item, installName: record.installName }, record.drive);
            if (match) return { drive: record.drive, path: match.path };
        }
        for (const { letter } of drives) {
            const match = markerFor(item, letter);
            if (match) {
                registry[item.id] = { drive: letter, installName: item.installName, name: item.name,
                    executablePath: match.marker.executablePath || null };
                if (!active?.external) void saveJson(registryFile, registry).catch(() => { /* This cache can be rebuilt from markers. */ });
                return { drive: letter, path: match.path };
            }
        }
        return null;
    }

    async function refresh() {
        try {
            await recoverKnownUpdates();
            const token = await authSession.getAccessToken();
            const response = await axios.get(`${apiBaseUrl}/custom-games`, {
                headers: { ...PROTOCOL_HEADERS, Authorization: `Bearer ${token}` }, timeout: 30000,
            });
            if (!Array.isArray(response.data?.games)) throw new Error('catalog_unavailable');
            catalog = response.data.games.map(game => ({
                ...game,
                imageUrl: game.imageUrl ? new URL(game.imageUrl, apiBaseUrl).href : null,
            }));
            await saveJson(cacheFile, catalog);
            return listCached(false);
        } catch (error) {
            if (Number(error?.response?.status) === 403) return { success: false, code: 'gold_required' };
            throw error;
        }
    }

    function listCached(offline) {
        const drives = listDrives();
        const pendingDownloads = [];
        const merged = [...catalog];
        for (const [id, record] of Object.entries(registry)) {
            if (merged.some(item => item.id === id)) continue;
            const orphan = {
                id, name: record.name || record.installName, installName: record.installName,
                executablePath: record.executablePath || null, imageUrl: null, archiveSize: 0,
            };
            // Keep games removed from the catalog only while their Merlin marker
            // still exists. A stale registry entry alone is not a downloadable game.
            if (installed(orphan, drives)) merged.push(orphan);
        }
        return { success: true, games: merged.map(item => {
            const found = installed(item, drives);
            if (!found && item.archiveKey && active?.item.id !== item.id) {
                for (const drive of drives) {
                    try {
                        const pending = pendingDownload(item, drive.letter);
                        if (pending) pendingDownloads.push({ id: item.id, drive: drive.letter, path: pending.path,
                            ...packageSnapshot(pending.item) });
                    } catch { /* A disconnected drive must not hide the catalog. */ }
                }
            }
            const marker = found && loadJson(path.join(found.path, MARKER), null);
            return { ...item, installed: found,
                updateAvailable: Boolean(found && marker?.archiveKey && item.archiveKey && marker.archiveKey !== item.archiveKey),
                requiredFreeBytes: requiredFreeBytes(item.archiveSize, 0, item.packageType),
                // Admin metadata can be updated after a game was installed. Prefer the catalog value
                // so an old local registry entry (including null) cannot hide the Play action.
                executablePath: item.executablePath || (found ? registry[item.id]?.executablePath || marker?.executablePath : null) || null };
        }),
            drives, offline, pendingDownloads, operation: active?.snapshot ? { ...active.snapshot } : null };
    }

    async function list() {
        try { return await refresh(); }
        catch (error) {
            if (Number(error?.response?.status) === 403) return { success: false, code: 'gold_required' };
            if (!catalog.length && !Object.keys(registry).length) return { success: false, code: 'catalog_unavailable' };
            return listCached(true);
        }
    }

    async function recoverKnownUpdates() {
        if (active) return;
        const items = new Map(catalog.map(item => [item.id, item]));
        for (const [id, record] of Object.entries(registry)) items.set(id, { ...items.get(id), id, ...record });
        for (const item of items.values()) {
            if (!/^[a-f0-9-]{36}$/i.test(item.id)) continue;
            const current = installed(item);
            if (current) {
                await recoverUpdate(current.path, item.id);
                // Failed folder transfers are resumable, but abandoned checkpoints
                // must not retain disk space indefinitely.
                const staging = path.join(path.dirname(current.path), `.merlin-updating-${item.id}`);
                try {
                    const checkpoint = await fs.promises.lstat(path.join(staging, '.merlin-transfer.json'));
                    if (checkpoint.isFile() && !checkpoint.isSymbolicLink() &&
                        Date.now() - checkpoint.mtimeMs > 7 * 24 * 60 * 60 * 1000) {
                        await removeWorkspace(staging, path.dirname(current.path));
                    }
                } catch (error) {
                    if (error.code !== 'ENOENT') console.warn('[CustomGames] Stale repair cleanup failed', error.code || error.message);
                }
            }
        }
    }

    function emit(operation, onProgress, stage, extra = {}, force = false) {
        operation.stage = stage;
        const now = Date.now();
        const progressValue = stage === 'downloading' ? Number(extra.received) : Number(extra.bytes);
        const progressTotal = stage === 'downloading' ? Number(extra.total) : Number(extra.totalBytes);
        const terminal = ['completed', 'failed', 'cancelled'].includes(stage);
        // Rate calculations share the meter used by folder extraction and repair.
        const shouldPublish = force || terminal || !operation.lastEmit || now - operation.lastEmit >= 400;
        let speedBytesPerSecond = operation.snapshot?.speedBytesPerSecond || 0;
        let etaSeconds = operation.snapshot?.etaSeconds ?? null;
        if (shouldPublish) {
            speedBytesPerSecond = 0;
            etaSeconds = null;
            if (Number.isFinite(progressValue) && Number.isFinite(progressTotal)) {
                operation.rateMeters ||= Object.create(null);
                const meter = operation.rateMeters[stage] ||= createTransferMeter();
                ({ speedBytesPerSecond, etaSeconds } = meter.update(progressValue, progressTotal, 0, 0, now));
            }
            // Folder repair/update also accounts for the number of pending objects.
            if (stage === 'downloading' && ['repair', 'update'].includes(operation.kind) &&
                operation.item.packageType === 'folder' && Object.hasOwn(extra, 'etaSeconds')) {
                speedBytesPerSecond = extra.speedBytesPerSecond;
                etaSeconds = extra.etaSeconds;
            }
        }
        operation.snapshot = {
            ...operation.snapshot,
            id: operation.item.id, name: operation.item.name, drive: operation.drive,
            stage, ...extra, speedBytesPerSecond, etaSeconds,
            retryAttempt: operation.retrying?.size ? Math.max(...operation.retrying.values()) : null,
            maxAttempts: 4,
        };
        if (!shouldPublish) return;
        operation.lastEmit = now;
        try { onProgress(operation.snapshot); } catch { /* UI may be reloading while the install continues. */ }
        for (const listener of progressListeners) {
            try { listener(operation.snapshot); } catch { /* One disconnected window must not interrupt the install. */ }
        }
    }

    function subscribeProgress(listener) {
        progressListeners.add(listener);
        return () => progressListeners.delete(listener);
    }

    async function cleanupTemporaryFiles(gamesRoot) {
        const rootStat = await fs.promises.lstat(gamesRoot).catch(() => null);
        if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) return;
        const realRoot = await fs.promises.realpath(gamesRoot).catch(() => null);
        if (!realRoot || realRoot.toLowerCase() !== path.resolve(gamesRoot).toLowerCase()) return;
        const downloads = path.join(gamesRoot, '.merlin-downloads');
        try {
            const stat = await fs.promises.lstat(downloads);
            if (!stat.isDirectory() || stat.isSymbolicLink()) return;
            const names = await fs.promises.readdir(downloads);
            for (const name of names) {
                const match = /^([a-z0-9-]{8,80})\.zip\.part$/i.exec(name);
                const candidateId = match?.[1] || /^([a-z0-9-]{8,80})(?:\.folder)?\.json$/i.exec(name)?.[1];
                // Finishing one game must not delete another interrupted download,
                // including one belonging to a different API environment.
                if (candidateId && retainedCheckpoint(gamesRoot, candidateId)) continue;
                if (match) {
                    const partial = path.join(downloads, name);
                    const partialStat = await fs.promises.lstat(partial).catch(() => null);
                    if (partialStat?.isFile() && !partialStat.isSymbolicLink()) await fs.promises.unlink(partial).catch(() => {});
                }
                const stateMatch = /^([a-z0-9-]{8,80})(?:\.folder)?\.json$/i.exec(name);
                const id = match?.[1] || stateMatch?.[1];
                if (!id) continue;
                const stateFile = path.join(downloads, `${id}.json`);
                const stateStat = await fs.promises.lstat(stateFile).catch(() => null);
                const partialPath = path.join(downloads, `${id}.zip.part`);
                const remainingPartial = await fs.promises.lstat(partialPath).catch(() => null);
                if (!remainingPartial && stateStat?.isFile() && !stateStat.isSymbolicLink()) {
                    await fs.promises.unlink(stateFile).catch(() => {});
                } else if (match && stateStat?.isFile() && !stateStat.isSymbolicLink()) {
                    await fs.promises.unlink(stateFile).catch(() => {});
                }
            }
            if (!(await fs.promises.readdir(downloads)).length) await fs.promises.rmdir(downloads).catch(() => {});
        } catch { /* Drive absent or no Merlin download folder. */ }
    }

    async function cleanupStaleInstallStages(gamesRoot) {
        try {
            const rootStat = await fs.promises.lstat(gamesRoot);
            if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return;
            for (const name of await fs.promises.readdir(gamesRoot)) {
                if (!/^\.merlin-installing-[a-z0-9-]{8,80}(?:-[a-f0-9-]{36})?$/i.test(name)) continue;
                const id = name.slice('.merlin-installing-'.length);
                if (retainedCheckpoint(gamesRoot, id)) continue;
                const staging = path.join(gamesRoot, name);
                const stat = await fs.promises.lstat(staging).catch(() => null);
                if (stat?.isDirectory() && !stat.isSymbolicLink() && path.dirname(path.resolve(staging)) === path.resolve(gamesRoot)) {
                    await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
                }
            }
        } catch { /* Drive absent or inaccessible. */ }
    }

    async function cleanupAllTemporaryFiles() {
        const letters = testDriveRoot ? ['X'] : process.platform === 'win32'
            ? Array.from({ length: 24 }, (_, index) => String.fromCharCode(67 + index)) : [];
        await Promise.all(letters.map(async letter => {
            let gamesRoot;
            try {
                gamesRoot = path.join(driveRoot(letter), 'Merlin-games');
                await cleanupTemporaryFiles(gamesRoot);
                await cleanupStaleInstallStages(gamesRoot);
            } catch { /* Only clean reachable drives. */ }
        }));
    }

    function retainedCheckpoint(gamesRoot, id) {
        const downloads = path.join(gamesRoot, '.merlin-downloads');
        const zip = loadJson(path.join(downloads, `${id}.json`), null);
        if (zip?.id === id && typeof zip.archiveKey === 'string' && validArchiveSize(zip.size) &&
            Array.isArray(zip.completed) && zip.completed.length === Math.ceil(zip.size / CHUNK_SIZE) &&
            fs.existsSync(path.join(downloads, `${id}.zip.part`))) return true;
        const folder = loadJson(path.join(downloads, `${id}.folder.json`), null);
        return folder?.id === id && typeof folder.packageKey === 'string' &&
            Number.isSafeInteger(folder.totalBytes) && folder.totalBytes > 0 && Array.isArray(folder.files) &&
            fs.existsSync(path.join(gamesRoot, `.merlin-installing-${id}`));
    }

    async function download(item, letter, operation, onProgress) {
        const gamesRoot = path.join(driveRoot(letter), 'Merlin-games');
        const downloads = path.join(gamesRoot, '.merlin-downloads');
        await fs.promises.mkdir(gamesRoot, { recursive: true });
        assertRealDirectory(gamesRoot);
        await fs.promises.mkdir(downloads, { recursive: true });
        assertRealDirectory(downloads);
        const partial = path.join(downloads, `${item.id}.zip.part`);
        const stateFile = path.join(downloads, `${item.id}.json`);
        operation.files = { partial, stateFile };
        const total = Number(item.archiveSize);
        if (!validArchiveSize(total)) throw new Error('invalid_archive_size');
        const statfs = await fs.promises.statfs(gamesRoot);
        const available = Number(statfs.bavail) * Number(statfs.bsize);
        const partialStat = fs.existsSync(partial) ? fs.lstatSync(partial) : null;
        if (partialStat && (!partialStat.isFile() || partialStat.isSymbolicLink())) throw new Error('unsafe_install_path');
        const partialSize = partialStat ? allocatedFileBytes(partialStat) : 0;
        if (available < Math.max(0, total - partialSize) + total + INSTALL_SAFETY_BYTES) {
            throw new Error('disk_space');
        }
        const count = Math.ceil(total / CHUNK_SIZE);
        let state = loadJson(stateFile, null);
        if (!state || state.id !== item.id || state.archiveKey !== item.archiveKey || state.size !== total ||
            !Array.isArray(state.completed) || state.completed.length !== count || !fs.existsSync(partial)) {
            state = { id: item.id, source, archiveKey: item.archiveKey, size: total, completed: Array(count).fill(false), snapshot: packageSnapshot(item) };
            await saveJson(stateFile, state);
        }
        if (fs.existsSync(partial) && !fs.lstatSync(partial).isFile()) throw new Error('unsafe_install_path');
        const handle = await fs.promises.open(partial, fs.existsSync(partial) ? 'r+' : 'w+');
        await handle.truncate(total);
        const progress = state.completed.map((done, index) => done ? Math.min(CHUNK_SIZE, total - index * CHUNK_SIZE) : 0);
        let next = 0;
        let writeState = Promise.resolve();
        const report = (force = false) => emit(operation, onProgress, 'downloading', {
            received: progress.reduce((sum, bytes) => sum + bytes, 0), total,
        }, force);
        report();
        const downloadChunk = async index => {
            const start = index * CHUNK_SIZE;
            const end = Math.min(total - 1, start + CHUNK_SIZE - 1);
            for (let attempt = 0; attempt < 4; attempt++) {
                if (operation.controller.signal.aborted) throw new Error('cancelled');
                try {
                    const token = await authSession.getAccessToken();
                    const response = await axios.get(`${apiBaseUrl}/custom-games/${item.id}/archive`, {
                        responseType: 'stream', decompress: false, timeout: 600000,
                        signal: operation.controller.signal,
                        params: transferParams(operation),
                        headers: { ...PROTOCOL_HEADERS, Authorization: `Bearer ${token}`, Range: `bytes=${start}-${end}` },
                    });
                    if (response.status !== 206 || response.headers['content-range'] !== `bytes ${start}-${end}/${total}`) {
                        response.data.destroy();
                        throw new Error('invalid_range_response');
                    }
                    let position = start;
                    for await (const chunk of response.data) {
                        if (operation.controller.signal.aborted) throw new Error('cancelled');
                        if (position + chunk.length > end + 1) throw new Error('invalid_range_response');
                        let offset = 0;
                        while (offset < chunk.length) {
                            const result = await handle.write(chunk, offset, chunk.length - offset, position + offset);
                            if (!result.bytesWritten) throw new Error('disk_write_failed');
                            offset += result.bytesWritten;
                        }
                        position += chunk.length;
                        progress[index] = position - start;
                        report();
                    }
                    if (position !== end + 1) throw new Error('incomplete_range');
                    state.completed[index] = true;
                    writeState = writeState.then(() => saveJson(stateFile, state));
                    await writeState;
                    return;
                } catch (error) {
                    progress[index] = 0;
                    report();
                    if (operation.controller.signal.aborted) throw new Error('cancelled');
                    if (attempt === 3) throw error;
                    await new Promise(resolve => setTimeout(resolve, 900 * (attempt + 1)));
                }
            }
        };
        try {
            const worker = async () => {
                while (next < count) {
                    const index = next++;
                    if (!state.completed[index]) {
                        try { await downloadChunk(index); }
                        catch (error) { operation.controller.abort(); throw error; }
                    }
                }
            };
            const results = await Promise.allSettled(Array.from({ length: Math.min(DOWNLOAD_WORKERS, count) }, worker));
            const failure = results.find(result => result.status === 'rejected');
            if (failure) throw failure.reason;
            await handle.sync();
            report(true);
            return { partial, stateFile, gamesRoot };
        } finally { await handle.close(); }
    }

    async function downloadFolder(item, letter, operation, staging, onProgress) {
        const gamesRoot = path.join(driveRoot(letter), 'Merlin-games');
        const downloads = path.join(gamesRoot, '.merlin-downloads');
        const stateFile = path.join(downloads, `${item.id}.folder.json`);
        operation.files = { staging, stateFile, gamesRoot, folder: true };
        const manifestUrl = `${apiBaseUrl}/custom-games/${item.id}/manifest`;
        await fs.promises.mkdir(gamesRoot, { recursive: true });
        assertRealDirectory(gamesRoot);
        await fs.promises.mkdir(downloads, { recursive: true });
        assertRealDirectory(downloads);
        const token = await authSession.getAccessToken();
        emit(operation, onProgress, 'reading_manifest', { bytes: 0, totalBytes: 0 }, true);
        const response = await axios.get(manifestUrl, {
            headers: { ...PROTOCOL_HEADERS, Authorization: `Bearer ${token}` }, timeout: 60000,
            params: transferParams(operation),
            signal: operation.controller.signal,
            onDownloadProgress: ({ loaded, total }) => {
                if (operation.stage === 'reading_manifest' && !operation.controller.signal.aborted) {
                    emit(operation, onProgress, 'reading_manifest', { bytes: loaded, totalBytes: total || 0 });
                }
            },
        });
        const manifest = response.data;
        const files = manifest?.files;
        const bundles = manifest?.bundles || [];
        const total = Number(manifest?.totalSizeBytes);
        const finalFileCount = (Array.isArray(files) ? files.length : 0) +
            (Array.isArray(bundles) ? bundles.reduce((sum, bundle) => sum + (Array.isArray(bundle.files) ? bundle.files.length : 0), 0) : 0);
        if (manifest?.gameId !== item.id || !Array.isArray(files) || !Array.isArray(bundles) ||
            finalFileCount < 1 ||
            !Number.isSafeInteger(total) || total < 1 || total !== Number(item.archiveSize)) {
            throw new Error('invalid_folder_manifest');
        }
        emit(operation, onProgress, 'checking_manifest', { totalInstallFiles: finalFileCount }, true);

        let declared = 0;
        const seen = new Set();
        const normalizedFiles = files.map(file => {
            if (!/^[a-f0-9-]{36}$/i.test(String(file.id || '')) || !Number.isSafeInteger(file.sizeBytes) ||
                file.sizeBytes < 0 || file.sizeBytes > MAX_R2_OBJECT_BYTES || typeof file.path !== 'string' ||
                (file.sha256 != null && !/^[a-f0-9]{64}$/i.test(String(file.sha256)))) {
                throw new Error('invalid_folder_manifest');
            }
            if (file.sizeBytes === 0 && String(file.sha256).toLowerCase() !==
                'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855') {
                throw new Error('invalid_folder_manifest');
            }
            const target = safeEntryPath(staging, file.path);
            const relative = path.relative(staging, target).toLocaleLowerCase();
            if (seen.has(relative)) throw new Error('invalid_folder_manifest');
            seen.add(relative);
            declared += file.sizeBytes;
            if (!Number.isSafeInteger(declared)) throw new Error('invalid_folder_manifest');
            return { id: file.id, path: file.path, sizeBytes: file.sizeBytes, etag: file.etag || null,
                sha256: file.sha256 ? String(file.sha256).toLowerCase() : null,
                target, count: Math.ceil(file.sizeBytes / FOLDER_CHUNK_SIZE) };
        });
        const directIds = new Set(normalizedFiles.map(file => file.id.toLowerCase()));
        const normalizedBundles = bundles.map(bundle => {
            if (!/^[a-f0-9-]{36}$/i.test(String(bundle.id || '')) ||
                !Number.isSafeInteger(bundle.sizeBytes) || bundle.sizeBytes < 1 || bundle.sizeBytes > 1024 ** 3 ||
                !/^[a-f0-9]{64}$/i.test(String(bundle.sha256 || '')) ||
                !Array.isArray(bundle.files) || bundle.files.length < 1 || bundle.files.length > 3000 ||
                directIds.has(bundle.id.toLowerCase())) {
                throw new Error('invalid_folder_manifest');
            }
            const members = bundle.files.map(member => {
                if (!Number.isSafeInteger(member.sizeBytes) || member.sizeBytes < 0 || member.sizeBytes > MAX_BUNDLE_MEMBER_SIZE ||
                    typeof member.path !== 'string' || !/^[a-f0-9]{64}$/i.test(String(member.sha256 || ''))) {
                    throw new Error('invalid_folder_manifest');
                }
                const target = safeEntryPath(staging, member.path);
                const relative = path.relative(staging, target).toLocaleLowerCase();
                if (seen.has(relative)) throw new Error('invalid_folder_manifest');
                seen.add(relative);
                declared += member.sizeBytes;
                if (!Number.isSafeInteger(declared)) throw new Error('invalid_folder_manifest');
                return { path: member.path, target, sizeBytes: member.sizeBytes,
                    sha256: String(member.sha256).toLowerCase() };
            });
            const virtualPath = `.merlin-bundle-${bundle.id}.zip`;
            if (seen.has(virtualPath.toLowerCase())) throw new Error('invalid_folder_manifest');
            seen.add(virtualPath.toLowerCase());
            return { id: bundle.id, path: virtualPath, sizeBytes: bundle.sizeBytes,
                etag: bundle.etag || null, sha256: String(bundle.sha256).toLowerCase(),
                target: safeEntryPath(staging, virtualPath), members,
                count: Math.ceil(bundle.sizeBytes / FOLDER_CHUNK_SIZE) };
        });
        const bundleIds = new Set(normalizedBundles.map(bundle => bundle.id.toLowerCase()));
        if (bundleIds.size !== normalizedBundles.length) {
            throw new Error('invalid_folder_manifest');
        }
        normalizedFiles.push(...normalizedBundles);
        if (declared !== total) throw new Error('invalid_folder_manifest');
        for (const relative of seen) {
            const parts = relative.split(path.sep);
            for (let index = 1; index < parts.length; index++) {
                if (seen.has(parts.slice(0, index).join(path.sep))) throw new Error('invalid_folder_manifest');
            }
        }

        const integrityFiles = [...normalizedFiles.filter(file => !file.members), ...normalizedBundles.flatMap(bundle => bundle.members)]
            .map(({ path: relativePath, sizeBytes, sha256 }) => ({ path: relativePath, sizeBytes, sha256 }));
        if (integrityFiles.every(file => file.sha256)) {
            operation.integrityManifest = normalizeIntegrityManifest({ version: 1, gameId: item.id,
                archiveKey: item.archiveKey, totalSizeBytes: total, files: integrityFiles }, item.id, item.archiveKey, staging);
        }

        const gamesRootPath = path.join(gamesRoot, item.installName);
        const existingState = loadJson(stateFile, null);
        let state = existingState;
        const stateMatches = state?.id === item.id && state.packageKey === item.archiveKey &&
            state.totalBytes === total && Array.isArray(state.files) && state.files.length === normalizedFiles.length &&
            normalizedFiles.every((file, index) => {
                const saved = state.files[index];
                return saved?.id === file.id && saved.path === file.path && saved.sizeBytes === file.sizeBytes &&
                    (saved.etag || null) === file.etag && (saved.sha256 || null) === file.sha256;
            });
        if (!stateMatches) {
            const stageStat = await fs.promises.lstat(staging).catch(() => null);
            if (stageStat) {
                if (!stageStat.isDirectory() || stageStat.isSymbolicLink()) throw new Error('unsafe_install_path');
                if (path.dirname(path.resolve(staging)) !== path.resolve(gamesRoot)) throw new Error('unsafe_install_path');
                await fs.promises.rm(staging, { recursive: true, force: true });
            }
            await fs.promises.mkdir(staging, { recursive: false });
            assertRealDirectory(staging);
            state = { id: item.id, source, packageKey: item.archiveKey, totalBytes: total, snapshot: packageSnapshot(item),
                files: normalizedFiles.map(({ id, path: relativePath, sizeBytes, etag, sha256 }) =>
                    ({ id, path: relativePath, sizeBytes, etag, sha256 })) };
        } else {
            const stageStat = await fs.promises.lstat(staging).catch(() => null);
            if (!stageStat || !stageStat.isDirectory() || stageStat.isSymbolicLink()) {
                state = { id: item.id, source, packageKey: item.archiveKey, totalBytes: total, snapshot: packageSnapshot(item),
                    files: normalizedFiles.map(({ id, path: relativePath, sizeBytes, etag, sha256 }) =>
                        ({ id, path: relativePath, sizeBytes, etag, sha256 })) };
                await fs.promises.mkdir(staging, { recursive: false });
            }
            assertRealDirectory(staging);
        }

        const checkedParents = new Set([staging.toLowerCase()]);
        const ensureSafeParent = async target => {
            const parent = path.dirname(target);
            let current = staging;
            for (const segment of path.relative(staging, parent).split(path.sep).filter(Boolean)) {
                current = path.join(current, segment);
                if (checkedParents.has(current.toLowerCase())) continue;
                await fs.promises.mkdir(current).catch(error => { if (error.code !== 'EEXIST') throw error; });
                const stat = await fs.promises.lstat(current);
                const real = await fs.promises.realpath(current);
                if (!stat.isDirectory() || stat.isSymbolicLink() || real.toLowerCase() !== current.toLowerCase()) {
                    throw new Error('unsafe_install_path');
                }
                checkedParents.add(current.toLowerCase());
            }
        };
        // A completed bundle is checkpointed before deleting its ZIP. On resume,
        // trust neither the checkpoint nor the extracted files without validation.
        const extractedBundles = new Set();
        const checkpointBundles = new Set(Array.isArray(state.extractedBundles) ? state.extractedBundles : []);
        const resumedMembers = [];
        const memberBundles = new Map();
        let resumedBytes = 0;
        for (const bundle of normalizedBundles) {
            if (!checkpointBundles.has(bundle.id)) continue;
            extractedBundles.add(bundle.id);
            for (const member of bundle.members) {
                resumedMembers.push(member);
                memberBundles.set(member.path, bundle.id);
                resumedBytes += member.sizeBytes;
            }
        }
        if (resumedMembers.length) {
            const reportResume = progress => emit(operation, onProgress, 'verifying', {
                bytes: progress.bytes, totalBytes: resumedBytes,
                checkedFiles: progress.checkedFiles, totalFiles: resumedMembers.length,
            }, progress.checkedFiles === 0 || progress.checkedFiles === resumedMembers.length);
            reportResume({ bytes: 0, checkedFiles: 0 });
            const result = await verifyInstalledFiles(staging, { files: resumedMembers, totalSizeBytes: resumedBytes },
                reportResume, operation.controller.signal, relative => extractedBundles.delete(memberBundles.get(relative)));
            if (result.unreadableFiles) throw new Error('unsafe_install_path');
        }
        for (const bundle of normalizedBundles) {
            if (extractedBundles.has(bundle.id)) {
                const zipStat = await fs.promises.lstat(bundle.target).catch(() => null);
                if (zipStat && (!zipStat.isFile() || zipStat.isSymbolicLink())) throw new Error('unsafe_install_path');
                if (zipStat) await fs.promises.unlink(bundle.target);
            }
        }
        state.extractedBundles = [...extractedBundles];
        const localSizes = new Map();
        for (const file of normalizedFiles) {
            if (extractedBundles.has(file.id)) { localSizes.set(file.id, file.sizeBytes); continue; }
            await ensureSafeParent(file.target);
            const existing = await fs.promises.lstat(file.target).catch(() => null);
            if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw new Error('unsafe_install_path');
            if (!existing && file.sizeBytes === 0) await fs.promises.writeFile(file.target, Buffer.alloc(0), { flag: 'wx' });
            if (existing && existing.size > file.sizeBytes) {
                await fs.promises.rm(file.target, { force: true });
                localSizes.set(file.id, 0);
            } else localSizes.set(file.id, existing?.size || 0);
        }
        let verifiedExistingBytes = 0;
        const resumableFiles = normalizedFiles.filter(file => file.sha256 && !extractedBundles.has(file.id) && localSizes.get(file.id) === file.sizeBytes);
        const verifyTotal = resumableFiles.reduce((sum, entry) => sum + entry.sizeBytes, 0);
        for (const file of resumableFiles) {
            const actualHash = await sha256File(file.target, bytes => emit(operation, onProgress, 'verifying', {
                bytes: verifiedExistingBytes + bytes, totalBytes: verifyTotal,
            }), operation.controller.signal);
            if (actualHash !== file.sha256) {
                await fs.promises.unlink(file.target);
                localSizes.set(file.id, 0);
            } else verifiedExistingBytes += file.sizeBytes;
            emit(operation, onProgress, 'verifying', { bytes: verifiedExistingBytes, totalBytes: verifyTotal });
        }
        const alreadyDownloaded = [...localSizes.values()].reduce((sum, bytes) => sum + bytes, 0);
        const transferTotal = normalizedFiles.reduce((sum, file) => sum + file.sizeBytes, 0);
        const statfs = await fs.promises.statfs(gamesRoot);
        const available = Number(statfs.bavail) * Number(statfs.bsize);
        const restoredBytes = normalizedBundles.filter(bundle => extractedBundles.has(bundle.id))
            .reduce((sum, bundle) => sum + bundle.members.reduce((value, member) => value + member.sizeBytes, 0), 0);
        const restoredTransferBytes = normalizedBundles.filter(bundle => extractedBundles.has(bundle.id))
            .reduce((sum, bundle) => sum + bundle.sizeBytes, 0);
        if (available < total + normalizedBundles.filter(bundle => !extractedBundles.has(bundle.id))
            .reduce((sum, bundle) => sum + bundle.sizeBytes, 0) -
            (alreadyDownloaded - restoredTransferBytes) - restoredBytes + INSTALL_SAFETY_BYTES) throw new Error('disk_space');
        await saveJson(stateFile, state);

        let received = alreadyDownloaded;
        let completedFiles = normalizedFiles.filter(file => localSizes.get(file.id) === file.sizeBytes).length;
        let installedFiles = normalizedFiles.filter(file => !file.members && localSizes.get(file.id) === file.sizeBytes).length;
        let extractedFiles = normalizedBundles.filter(bundle => extractedBundles.has(bundle.id))
            .reduce((sum, bundle) => sum + bundle.members.length, 0);
        let extractedBytes = restoredBytes;
        const extractionTotalBytes = normalizedBundles.reduce((sum, bundle) => sum + bundle.members.reduce((value, member) => value + member.sizeBytes, 0), 0);
        const extractionTotalFiles = normalizedBundles.reduce((sum, bundle) => sum + bundle.members.length, 0);
        const extracting = new Map();
        const extractionMeter = createTransferMeter();
        let extractionRate = { speedBytesPerSecond: 0, etaSeconds: null };
        let extractionRateAt = 0;
        let downloadsFinished = false;
        let stateWrites = Promise.resolve();
        const inFlight = new Map();
        operation.retrying = new Map();
        const report = (force = false) => {
            downloadsFinished = normalizedBundles.length > 0 && completedFiles === normalizedFiles.length;
            const current = [...extracting.values()];
            const bytes = extractedBytes + current.reduce((sum, entry) => sum + entry.bytes, 0);
            const files = extractedFiles + current.reduce((sum, entry) => sum + entry.files, 0);
            const now = Date.now();
            if ((bytes || files) && (force || now - extractionRateAt >= 400)) {
                extractionRate = extractionMeter.update(bytes, extractionTotalBytes, files, extractionTotalFiles, now);
                extractionRateAt = now;
            }
            emit(operation, onProgress, downloadsFinished ? 'extracting' : 'downloading', {
                received: received + [...inFlight.values()].reduce((sum, value) => sum + value, 0), total: transferTotal,
                completedFiles, totalFiles: normalizedFiles.length,
                installedFiles: installedFiles + files, totalInstallFiles: finalFileCount,
                extractedBytes: bytes, extractionTotalBytes,
                extractionSpeedBytesPerSecond: extractionRate.speedBytesPerSecond,
                extractionEtaSeconds: extractionRate.etaSeconds,
                ...(downloadsFinished ? { bytes, totalBytes: extractionTotalBytes, files, totalFiles: extractionTotalFiles } : {}),
            }, force);
        };
        report();

        const extractBundle = async bundle => {
            if (extractedBundles.has(bundle.id)) return;
            if (operation.controller.signal.aborted) throw new Error('cancelled');
            for (const member of bundle.members) {
                await ensureSafeParent(member.target);
                const existing = await fs.promises.lstat(member.target).catch(() => null);
                if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw new Error('unsafe_install_path');
                if (existing) await fs.promises.unlink(member.target);
            }
            extracting.set(bundle.id, { files: 0, bytes: 0 });
            await extractSafeZip(bundle.target, staging, details => {
                extracting.set(bundle.id, details);
                report();
            }, () => operation.controller.signal.aborted,
            new Map(bundle.members.map(member => [member.path.toLowerCase(), member.sizeBytes])),
            { expectedHashes: new Map(bundle.members.map(member => [member.path.toLowerCase(), member.sha256])) });
            extracting.delete(bundle.id);
            extractedBytes += bundle.members.reduce((sum, member) => sum + member.sizeBytes, 0);
            extractedFiles += bundle.members.length;
            extractedBundles.add(bundle.id);
            state.extractedBundles = [...extractedBundles];
            stateWrites = stateWrites.then(() => saveJson(stateFile, state));
            await stateWrites;
            await fs.promises.unlink(bundle.target);
            report();
        };

        const downloadFile = async (file, integrityAttempt = 0) => {
            let offset = localSizes.get(file.id) || 0;
            let hash = file.sha256 ? createHash('sha256') : null;
            if (hash && offset > 0) {
                for await (const chunk of fs.createReadStream(file.target, { end: offset - 1, highWaterMark: 1024 * 1024 })) {
                    if (operation.controller.signal.aborted) throw new Error('cancelled');
                    hash.update(chunk);
                }
            }
            let output;
            try {
                output = await fs.promises.open(file.target, offset ? 'r+' : 'w+');
                while (offset < file.sizeBytes) {
                    if (operation.controller.signal.aborted) throw new Error('cancelled');
                    const start = offset;
                    const end = Math.min(file.sizeBytes - 1, start + FOLDER_CHUNK_SIZE - 1);
                    let lastError;
                    for (let attempt = 0; attempt < 4; attempt++) {
                        if (operation.controller.signal.aborted) throw new Error('cancelled');
                        let rangeResponse;
                        const requestController = new AbortController();
                        const abortRequest = () => requestController.abort();
                        operation.controller.signal.addEventListener('abort', abortRequest, { once: true });
                        let idleTimer;
                        let stalled = false;
                        const rangeHash = hash?.copy();
                        const armIdleTimer = () => {
                            clearTimeout(idleTimer);
                            idleTimer = setTimeout(() => {
                                stalled = true;
                                requestController.abort();
                                rangeResponse?.data?.destroy(new Error('download_stalled'));
                            }, downloadIdleTimeoutMs);
                            idleTimer.unref?.();
                        };
                        try {
                            const accessToken = await authSession.getAccessToken();
                            armIdleTimer();
                            rangeResponse = await axios.get(`${apiBaseUrl}/custom-games/${item.id}/files/${file.id}`, {
                                responseType: 'stream', decompress: false, timeout: 600000,
                                signal: requestController.signal,
                                params: transferParams(operation),
                                headers: { ...PROTOCOL_HEADERS, Authorization: `Bearer ${accessToken}`, Range: `bytes=${start}-${end}` },
                            });
                            if (rangeResponse.status !== 206 || rangeResponse.headers['content-range'] !==
                                `bytes ${start}-${end}/${file.sizeBytes}` ||
                                (file.etag && String(rangeResponse.headers.etag || '').replace(/^"|"$/g, '') !== file.etag)) {
                                rangeResponse.data.destroy();
                                throw new Error('invalid_range_response');
                            }
                            let position = start;
                            for await (const chunk of rangeResponse.data) {
                                if (operation.controller.signal.aborted) throw new Error('cancelled');
                                clearTimeout(idleTimer);
                                if (operation.retrying.delete(file.id)) report(true);
                                if (position + chunk.length > end + 1) throw new Error('invalid_range_response');
                                let written = 0;
                                while (written < chunk.length) {
                                    const result = await output.write(chunk, written, chunk.length - written, position + written);
                                    if (!result.bytesWritten) throw new Error('disk_write_failed');
                                    written += result.bytesWritten;
                                }
                                position += chunk.length;
                                rangeHash?.update(chunk);
                                inFlight.set(file.id, position - start);
                                report();
                                armIdleTimer();
                            }
                            clearTimeout(idleTimer);
                            if (position !== end + 1) throw new Error('incomplete_range');
                            offset = end + 1;
                            received += end + 1 - start;
                            inFlight.delete(file.id);
                            operation.retrying.delete(file.id);
                            localSizes.set(file.id, offset);
                            hash = rangeHash;
                            lastError = null;
                            report();
                            break;
                        } catch (error) {
                            lastError = stalled ? new Error('download_stalled') : error;
                            inFlight.delete(file.id);
                            if (operation.controller.signal.aborted) throw new Error('cancelled');
                            if (attempt === 3) break;
                            operation.retrying.set(file.id, attempt + 2);
                            report(true);
                            await new Promise(resolve => setTimeout(resolve, 900 * (attempt + 1)));
                        } finally {
                            clearTimeout(idleTimer);
                            operation.controller.signal.removeEventListener('abort', abortRequest);
                            rangeResponse?.data?.destroy();
                        }
                    }
                    if (lastError) {
                        operation.retrying.delete(file.id);
                        report(true);
                        console.warn('[CustomGames] Download range failed', {
                            gameId: item.id, fileId: file.id, start, end,
                            reason: lastError.message === 'download_stalled' ? 'idle_timeout' : lastError.code || 'stream_error',
                        });
                        const actual = await fs.promises.stat(file.target).then(value => value.size).catch(() => 0);
                        if (actual > offset) {
                            received += actual - offset;
                            offset = actual;
                            localSizes.set(file.id, actual);
                        }
                        throw lastError;
                    }
                }
                await output.sync();
            } finally { await output?.close().catch(() => {}); }
            if (file.sha256) {
                const actualHash = hash.digest('hex');
                if (actualHash !== file.sha256) {
                    await fs.promises.unlink(file.target).catch(() => {});
                    received = Math.max(0, received - file.sizeBytes);
                    localSizes.set(file.id, 0);
                    if (integrityAttempt >= 1) throw new Error('checksum_mismatch');
                    return downloadFile(file, integrityAttempt + 1);
                }
            }
            completedFiles += 1;
            if (!file.members) installedFiles += 1;
            report();
        };
        const pendingFiles = normalizedFiles.filter(file => localSizes.get(file.id) !== file.sizeBytes);
        // Complete ZIPs from an interrupted run can extract immediately. New ZIPs
        // extract as soon as their download/hash finishes, not after the whole game.
        const readyBundles = normalizedBundles.filter(bundle => !extractedBundles.has(bundle.id) && localSizes.get(bundle.id) === bundle.sizeBytes);
        await runFolderTransferPipeline({ files: pendingFiles, readyBundles,
            download: downloadFile, extract: extractBundle, signal: operation.controller.signal,
            onError: () => operation.controller.abort(),
            downloadConcurrency: pendingFiles.every(file => file.sizeBytes < SMALL_FILE_LIMIT) ? SMALL_FILE_WORKERS : DOWNLOAD_WORKERS,
            extractionConcurrency: Math.max(1, Math.min(2, Number(extractionConcurrency) || 1)),
            maxPendingBundles: 6, smallFileLimit: SMALL_FILE_LIMIT });
        if (normalizedFiles.some(file => localSizes.get(file.id) !== file.sizeBytes)) throw new Error('incomplete_download');
        report(true);
        await saveJson(stateFile, state);
        return { staging, stateFile, gamesRoot, folder: true, gamesRootPath };
    }

    async function install(id, letter, onProgress = () => {}) {
        if (active || installRunner?.pending?.()) return { success: false, code: 'busy' };
        const catalogItem = catalog.find(game => game.id === id);
        if (!catalogItem || !catalogItem.archiveKey) return { success: false, code: 'game_not_found' };
        let item;
        try { item = resumableItem(catalogItem, letter); }
        catch (error) { return { success: false, code: error.message }; }
        if (installed(item)) return { success: false, code: 'already_installed' };
        let target;
        try { target = installPath(letter, item.installName); }
        catch (error) { return { success: false, code: error.message }; }
        if (fs.existsSync(target)) return { success: false, code: 'folder_exists' };
        const operation = { item, drive: letter.toUpperCase(), stage: 'starting', controller: new AbortController() };
        operation.snapshot = { id: item.id, name: item.name, drive: operation.drive, stage: 'starting',
            received: 0, total: Number(item.archiveSize) || 0, speedBytesPerSecond: 0, etaSeconds: null };
        let finishOperation;
        operation.finished = new Promise(resolve => { finishOperation = resolve; });
        active = operation;
        if (installRunner) {
            operation.external = true;
            try {
                const result = await installRunner.run({ id, letter, catalog }, progress => {
                    operation.snapshot = progress;
                    try { onProgress(progress); } catch { /* Window reloading. */ }
                    for (const listener of progressListeners) {
                        try { listener(progress); } catch { /* Window reloading. */ }
                    }
                });
                registry = loadJson(registryFile, registry);
                if (!['completed', 'failed', 'cancelled'].includes(operation.snapshot.stage)) {
                    emit(operation, onProgress, result.success ? 'completed' : 'failed',
                        { done: true, ...(result.success ? {} : { code: result.code || 'install_process_failed' }) }, true);
                }
                return result;
            } finally { active = null; finishOperation(); }
        }
        const folderPackage = item.packageType === 'folder';
        const staging = path.join(path.dirname(target), folderPackage
            ? `.merlin-installing-${item.id}` : `.merlin-installing-${item.id}-${require('node:crypto').randomUUID()}`);
        let folderDownloadComplete = false;
        try {
            await ensureGameRootAccess(letter);
            await openDownloadSession(operation);
            const files = folderPackage
                ? await downloadFolder(item, letter, operation, staging, onProgress)
                : await download(item, letter, operation, onProgress);
            folderDownloadComplete = folderPackage;
            if (operation.controller.signal.aborted) throw new Error('cancelled');
            if (!folderPackage) {
                emit(operation, onProgress, 'extracting');
                await extractSafeZip(files.partial, staging, details => emit(operation, onProgress, 'extracting', details),
                    () => operation.controller.signal.aborted);
                emit(operation, onProgress, 'extracting', operation.snapshot, true);
            }
            if (operation.controller.signal.aborted) throw new Error('cancelled');
            if (item.executablePath) {
                const executable = path.resolve(staging, ...item.executablePath.split('/'));
                if (!executable.startsWith(`${staging}${path.sep}`) || !fs.existsSync(executable)) throw new Error('executable_missing');
            }
            if (!operation.integrityManifest && !folderPackage) {
                try {
                    operation.integrityManifest = await loadIntegrityManifest(item.id, item.archiveKey, staging, operation.controller.signal, operation);
                } catch (error) {
                    if (operation.controller.signal.aborted) throw error;
                    // Legacy packages remain installable while their index is queued in the admin.
                }
            }
            if (operation.controller.signal.aborted) throw new Error('cancelled');
            if (operation.integrityManifest) await saveJson(integrityFile(item.id, item.archiveKey), operation.integrityManifest);
            await fs.promises.writeFile(path.join(staging, MARKER), JSON.stringify({
                id: item.id, archiveKey: item.archiveKey, executablePath: item.executablePath,
                installedAt: new Date().toISOString(),
            }), { flag: 'wx' });
            if (fs.existsSync(target)) throw new Error('folder_exists');
            await fs.promises.rename(staging, target);
            registry[item.id] = { drive: letter.toUpperCase(), installName: item.installName,
                name: item.name, executablePath: item.executablePath };
            await saveJson(registryFile, registry);
            if (files.partial) await fs.promises.unlink(files.partial).catch(() => {});
            if (files.stateFile) await fs.promises.unlink(files.stateFile).catch(() => {});
            await cleanupAllTemporaryFiles();
            active = null;
            emit(operation, onProgress, 'completed', { done: true });
            return { success: true, path: target };
        } catch (error) {
            if ((!folderPackage || folderDownloadComplete || operation.cancelRequested) && fs.existsSync(staging)) {
                await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
            }
            if (operation.cancelRequested) {
                if (operation.files?.partial) await fs.promises.unlink(operation.files.partial).catch(() => {});
                if (operation.files?.stateFile) await fs.promises.unlink(operation.files.stateFile).catch(() => {});
                if (operation.files?.partial) await fs.promises.rmdir(path.dirname(operation.files.partial)).catch(() => {});
            }
            const code = error.response?.status === 426 && error.response.data?.code === 'launcher_update_required'
                ? 'launcher_update_required' : error.code === 'ENOSPC' ? 'disk_space' : error.code === 'EACCES' || error.code === 'EPERM'
                ? error.code : error.message || 'install_failed';
            active = null;
            emit(operation, onProgress, 'failed', { code, done: true });
            return { success: false, code };
        } finally { await closeDownloadSession(operation); active = null; finishOperation(); }
    }

    async function cancel() {
        if (!active) return { success: false, code: 'not_running' };
        if (active.kind === 'uninstall') return { success: false, code: 'busy' };
        if (active.external) return installRunner.cancel();
        const operation = active;
        operation.cancelRequested = true;
        operation.controller.abort();
        await operation.finished;
        return { success: true };
    }

    async function suspend() {
        if (!active) return;
        if (active.external) { await installRunner.dispose(); return; }
        if (active.kind !== 'uninstall') active.controller.abort();
        await active.finished;
    }

    function requireInstalled(id) {
        const item = catalog.find(game => game.id === id) || {
            id, installName: registry[id]?.installName, executablePath: registry[id]?.executablePath,
        };
        const current = item.installName && installed(item);
        if (!current) throw new Error('not_installed');
        return { item, current };
    }

    async function verify(id, onProgress = () => {}) {
        if (active || installRunner?.pending?.()) return { success: false, code: 'busy' };
        let operation;
        let finishOperation;
        try {
            const { item, current } = requireInstalled(id);
            integrityProblems.delete(id);
            const marker = loadJson(path.join(current.path, MARKER), null);
            operation = { item: { ...item, name: item.name || registry[id]?.name || item.installName },
                drive: current.drive, controller: new AbortController(), kind: 'integrity' };
            operation.finished = new Promise(resolve => { finishOperation = resolve; });
            operation.snapshot = { id, name: operation.item.name, kind: 'integrity', stage: 'verifying', bytes: 0, totalBytes: 0 };
            active = operation;
            emit(operation, onProgress, 'verifying', { kind: 'integrity', checkedFiles: 0, totalFiles: 0 }, true);
            const manifest = await loadIntegrityManifest(id, marker?.archiveKey, current.path, operation.controller.signal);
            emit(operation, onProgress, 'verifying', { bytes: 0, totalBytes: manifest.totalSizeBytes,
                checkedFiles: 0, totalFiles: manifest.files.length }, true);
            const paths = [];
            const result = await verifyInstalledFiles(current.path, manifest,
                progress => emit(operation, onProgress, 'verifying', progress), operation.controller.signal, relative => paths.push(relative));
            if (paths.length) integrityProblems.set(id, { archiveKey: manifest.archiveKey, paths });
            emit(operation, onProgress, 'completed', { ...result, done: true }, true);
            return { success: true, ...result };
        } catch (error) {
            const code = operation?.controller.signal.aborted ? 'cancelled' : error.message || 'integrity_unavailable';
            if (operation) emit(operation, onProgress, code === 'cancelled' ? 'cancelled' : 'failed', { code, done: true }, true);
            return { success: false, code };
        } finally {
            if (operation && active === operation) active = null;
            finishOperation?.();
        }
    }

    async function repair(id, onProgress = () => {}) {
        const report = integrityProblems.get(id);
        if (!report?.paths.length) return { success: false, code: 'integrity_verification_required' };
        const result = await update(id, onProgress, { repair: true, archiveKey: report.archiveKey, repairPaths: report.paths });
        if (result.success) integrityProblems.delete(id);
        return result;
    }

    async function update(id, onProgress = () => {}, options = {}) {
        if (active || installRunner?.pending?.()) return { success: false, code: 'busy' };
        const latest = catalog.find(game => game.id === id);
        if (!latest?.archiveKey) return { success: false, code: 'game_not_found' };
        let current;
        try { ({ current } = requireInstalled(id)); }
        catch (error) { return { success: false, code: error.message }; }
        const repairing = options.repair === true;
        const item = { ...latest, ...(repairing ? { archiveKey: options.archiveKey } : {}) };
        const kind = repairing ? 'repair' : 'update';
        const operation = { item, drive: current.drive, kind, controller: new AbortController() };
        operation.snapshot = { id, name: item.name, drive: current.drive, kind, stage: 'preparing', received: 0, total: 0 };
        let finishOperation;
        operation.finished = new Promise(resolve => { finishOperation = resolve; });
        active = operation;
        if (installRunner) {
            operation.external = true;
            try {
                const result = await installRunner.run({ id, letter: current.drive, catalog, mode: repairing ? 'repair' : 'update',
                    ...(repairing ? { archiveKey: options.archiveKey, repairPaths: options.repairPaths } : {}) }, progress => {
                    operation.snapshot = progress;
                    try { onProgress(progress); } catch { /* Window reloading. */ }
                    for (const listener of progressListeners) {
                        try { listener(progress); } catch { /* Window reloading. */ }
                    }
                });
                registry = loadJson(registryFile, registry);
                if (!['completed', 'failed', 'cancelled'].includes(operation.snapshot.stage)) {
                    emit(operation, onProgress, result.success ? 'completed' : result.code === 'cancelled' ? 'cancelled' : 'failed',
                        { done: true, ...(result.success ? {} : { code: result.code || 'install_process_failed' }) }, true);
                }
                return result;
            } finally { active = null; finishOperation(); }
        }
        const staging = path.join(path.dirname(current.path), item.packageType === 'folder'
            ? `.merlin-updating-${id}` : `.merlin-updating-${id}-${randomUUID()}`);
        try {
            emit(operation, onProgress, 'preparing', { kind, preparation: 'recovering' }, true);
            await ensureGameRootAccess(current.drive);
            await recoverUpdate(current.path, id);
            const marker = loadJson(path.join(current.path, MARKER), null);
            if (repairing && (marker?.archiveKey !== item.archiveKey || !Array.isArray(options.repairPaths) ||
                !options.repairPaths.length)) throw new Error('integrity_verification_required');
            if (!repairing && marker?.archiveKey === item.archiveKey) throw new Error('no_update');
            emit(operation, onProgress, 'preparing', { kind, preparation: 'checking_game' }, true);
            if (await isGameRunning(current.path)) throw new Error('game_running');
            emit(operation, onProgress, 'preparing', { kind, preparation: 'opening_session' }, true);
            await openDownloadSession(operation);
            emit(operation, onProgress, 'preparing', { kind, preparation: 'reading_manifests' }, true);
            const next = await loadIntegrityManifest(id, item.archiveKey, current.path, operation.controller.signal, operation);
            let previous = null;
            try { previous = await loadIntegrityManifest(id, marker?.archiveKey, current.path, operation.controller.signal); }
            catch { if (operation.controller.signal.aborted) throw new Error('cancelled'); }
            const plan = await createUpdatePlan(current.path, previous, next, item, operation.controller.signal, progress => {
                emit(operation, onProgress, 'preparing', { kind, ...progress });
            });
            if (repairing) {
                const wanted = new Set(options.repairPaths.map(relative => String(relative).toLowerCase()));
                const packageHasGame = item.origin === 'port' && next.files.some(file =>
                    file.path.replace(/\\/g, '/').toLowerCase().startsWith('game/'));
                plan.replace = next.files.map((file, entryIndex) => ({ ...file, entryIndex })).filter(file =>
                    wanted.has(file.path.toLowerCase()) && !(protectedFile(file.path, item.origin, item.protectedPaths, packageHasGame) &&
                        fs.existsSync(safeEntryPath(current.path, file.path))));
                plan.remove = [];
                plan.protectedFiles = wanted.size - plan.replace.length;
            }
            const request = async (relative, options = {}) => {
                const token = await authSession.getAccessToken();
                return axios.get(`${apiBaseUrl}/custom-games/${id}/${relative}`, { ...options,
                    params: transferParams(operation), signal: operation.controller.signal,
                    headers: { ...PROTOCOL_HEADERS, ...options.headers, Authorization: `Bearer ${token}` } });
            };
            let folderManifest;
            if (item.packageType === 'folder') {
                folderManifest = (await request('manifest', { timeout: 60000 })).data;
                if (folderManifest?.gameId !== id || Number(folderManifest.totalSizeBytes) !== next.totalSizeBytes) {
                    throw new Error('invalid_folder_manifest');
                }
            }
            const staged = await stageUpdate({ staging, item, manifest: next, folderManifest, plan, request,
                signal: operation.controller.signal, onProgress: progress => emit(operation, onProgress, 'downloading', progress) });
            if (await isGameRunning(current.path)) throw new Error('game_running');
            if (operation.controller.signal.aborted) throw new Error('cancelled');
            await saveJson(integrityFile(id, item.archiveKey), next);
            emit(operation, onProgress, 'applying', { files: 0, totalFiles: plan.replace.length + plan.remove.length }, true);
            await applyUpdate({ root: current.path, id, payload: staged.payload, plan,
                marker: { ...marker, id, archiveKey: item.archiveKey, executablePath: item.executablePath || marker.executablePath,
                    [repairing ? 'repairedAt' : 'updatedAt']: new Date().toISOString() },
                signal: operation.controller.signal,
                onProgress: progress => emit(operation, onProgress, 'applying', progress) });
            registry[id] = { drive: current.drive, installName: path.basename(current.path), name: item.name,
                executablePath: item.executablePath || marker.executablePath || null };
            await saveJson(registryFile, registry).catch(() => { /* The installation marker can rebuild this cache. */ });
            emit(operation, onProgress, 'completed', { kind, done: true, updatedFiles: plan.replace.length,
                removedFiles: plan.remove.length, unchangedFiles: plan.unchangedFiles, protectedFiles: plan.protectedFiles }, true);
            return { success: true, path: current.path, updatedFiles: plan.replace.length, removedFiles: plan.remove.length,
                protectedFiles: plan.protectedFiles };
        } catch (error) {
            const code = operation.controller.signal.aborted ? 'cancelled' : error.code === 'ENOSPC' ? 'disk_space'
                : error.response?.data?.code || error.response?.data?.error || error.message || 'update_failed';
            emit(operation, onProgress, code === 'cancelled' ? 'cancelled' : 'failed', { code, done: true }, true);
            return { success: false, code };
        } finally {
            if (item.packageType !== 'folder' || ['completed', 'cancelled'].includes(operation.stage)) {
                await removeWorkspace(staging, path.dirname(current.path)).catch(() => {});
            }
            await closeDownloadSession(operation);
            if (active === operation) active = null;
            finishOperation();
        }
    }

    async function openFolder(id) {
        try {
            const { current } = requireInstalled(id);
            const error = await shell.openPath(current.path);
            return error ? { success: false, code: 'open_failed' } : { success: true };
        } catch (error) { return { success: false, code: error.message }; }
    }

    async function runningGames(ids = []) {
        if (!Array.isArray(ids) || ids.length > 250) return { success: false, code: 'invalid_game_list' };
        if (process.platform !== 'win32') return { success: true, running: {} };
        const requested = [...new Set(ids.filter(id => typeof id === 'string' && id.length > 0 && id.length <= 120))];
        const catalogById = new Map(catalog.map(item => [item.id, item]));
        const targets = [];
        for (const id of requested) {
            const record = registry[id];
            if (!record?.drive || !record.installName) continue;
            try {
                const item = catalogById.get(id) || { id, installName: record.installName };
                const current = markerFor({ ...item, installName: record.installName }, record.drive);
                if (!current) continue;
                const relative = item.executablePath || record.executablePath || current.marker.executablePath;
                const executable = await resolveInstalledExecutable(current.path, relative);
                targets.push({ id, executable, root: current.path });
            } catch { /* Missing games and stale registrations are not running targets. */ }
        }
        try {
            const runningIds = await findRunningExecutables(targets);
            const running = Object.fromEntries([...runningIds].map(id => [id, true]));
            return { success: true, running };
        } catch (error) { return { success: false, code: error.message || 'game_process_check_failed' }; }
    }

    async function closeGame(id) {
        try {
            const { item, current } = requireInstalled(id);
            const marker = loadJson(path.join(current.path, MARKER), null);
            const relative = item.executablePath || registry[id]?.executablePath || marker?.executablePath;
            const executable = await resolveInstalledExecutable(current.path, relative);
            const result = await requestCloseExecutable(executable, current.path);
            if (result === 'not_running') return { success: false, code: 'game_not_running' };
            if (result === 'access_denied') return { success: false, code: 'game_close_access_denied' };
            if (result === 'timeout') return { success: false, code: 'game_close_failed' };
            if (result !== 'closed') return { success: false, code: 'game_close_unsupported' };
            return { success: true };
        } catch (error) {
            return { success: false, code: error.message || 'game_process_check_failed' };
        }
    }

    async function play(id) {
        try {
            const { item, current } = requireInstalled(id);
            if (['update', 'repair'].includes(active?.kind) && active.item.id === id) throw new Error('busy');
            if (/^[a-f0-9-]{36}$/i.test(id)) await recoverUpdate(current.path, id);
            const relative = item.executablePath || registry[id]?.executablePath;
            const executable = await resolveInstalledExecutable(current.path, relative);
            try {
                // Use the desktop shell so Windows can request UAC elevation when required.
                const error = await shell.openPath(executable);
                return error ? { success: false, code: 'play_failed' } : { success: true };
            } catch { return { success: false, code: 'play_failed' }; }
        } catch (error) {
            return { success: false, code: error.code === 'ENOENT' ? 'executable_missing' : error.message || 'play_failed' };
        }
    }

    async function uninstall(id) {
        if (active || installRunner?.pending?.()) return { success: false, code: 'busy' };
        const operation = { kind: 'uninstall', item: { id } };
        let finishOperation;
        operation.finished = new Promise(resolve => { finishOperation = resolve; });
        active = operation;
        try {
            const { current } = requireInstalled(id);
            emit(operation, () => {}, 'uninstalling', { kind: 'uninstall', phase: 'counting', totalItems: 0, removedItems: 0 }, true);
            await ensureGameRootAccess(current.drive);
            const root = path.resolve(current.path);
            const stat = await fs.promises.lstat(root);
            if (!stat.isDirectory() || stat.isSymbolicLink() ||
                (await fs.promises.realpath(root)).toLowerCase() !== root.toLowerCase()) {
                throw new Error('invalid_install_path');
            }
            const markerPath = path.join(root, MARKER);
            const marker = await fs.promises.readFile(markerPath, 'utf8');
            if (JSON.parse(marker).id !== id) throw new Error('invalid_install_path');
            // Keep the marker until the contents are gone so an interrupted removal can be retried.
            const counts = await removeGameFiles(root, progress =>
                emit(operation, () => {}, 'uninstalling', { kind: 'uninstall', ...progress },
                    operation.snapshot?.phase !== progress.phase));
            await fs.promises.unlink(markerPath);
            try { await fs.promises.rmdir(root); }
            catch (error) {
                await fs.promises.writeFile(markerPath, marker, { flag: 'wx' }).catch(() => {});
                throw error;
            }
            emit(operation, () => {}, 'completed', { kind: 'uninstall', ...counts, done: true }, true);
            delete registry[id];
            integrityProblems.delete(id);
            try { await saveJson(registryFile, registry); }
            catch (error) {
                console.warn('[CustomGames] Uninstall completed, but the local registry could not be saved', {
                    id, code: error.code || null, message: error.message || String(error),
                });
            }
            return { success: true };
        } catch (error) {
            const code = error.code || error.message || 'uninstall_failed';
            emit(operation, () => {}, 'failed', { kind: 'uninstall', code, done: true }, true);
            console.error('[CustomGames] Uninstall failed', { id, code, message: error.message || String(error) });
            return { success: false, code };
        } finally { if (active === operation) active = null; finishOperation(); }
    }

    return { list, refresh, install, update, verify, repair, cancel, suspend, openFolder, play, runningGames, closeGame,
        uninstall, listDrives, subscribeProgress };
}

module.exports = { createCustomGamesService, requiredFreeBytes, validFolderManifestFileCount, validArchiveSize };
