const { randomUUID } = require('node:crypto');

function createInstanceGuard({ fs, path, appDataPath, pid = process.pid, isProcessRunning, terminateProcess = () => false,
    getProcessInfo, executable = process.execPath, now = Date.now, record = () => {} }) {
    const lockDirectory = path.join(appDataPath, 'Merlin');
    const lockPath = path.join(lockDirectory, 'merlin.instance.lock');
    let ownsLock = false;
    const token = randomUUID();
    let ownerIdentityVerified = false;
    const log = (event, detail) => { try { record(event, detail); } catch {} };

    const readOwner = () => {
        try {
            const value = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
            return Number.isInteger(value?.pid) && value.pid > 0 ? value : null;
        } catch {
            return null;
        }
    };

    const removeStaleLock = () => {
        try {
            fs.unlinkSync(lockPath);
            return true;
        } catch {
            return false;
        }
    };

    function isOwnerAlive(owner) {
        ownerIdentityVerified = false;
        if (!owner || !isProcessRunning(owner.pid)) return false;
        if (!getProcessInfo) { ownerIdentityVerified = true; return true; }
        const info = getProcessInfo(owner.pid);
        if (!info) {
            if (!isProcessRunning(owner.pid)) return false;
            log('instance_identity_unavailable', { ownerPid: owner.pid });
            return true; // Never terminate or replace a process whose identity is unknown.
        }
        let writtenAt = owner.createdAt;
        if (!Number.isFinite(writtenAt)) {
            // Compatibility with old {pid} lock files, including after a crash.
            try { writtenAt = fs.statSync(lockPath).mtimeMs; } catch { return true; }
        }
        const differentStart = info.startedAt > writtenAt;
        const differentExecutable = typeof owner.executable === 'string' &&
            path.resolve(info.executable).toLowerCase() !== path.resolve(owner.executable).toLowerCase();
        if (differentStart || differentExecutable) {
            log('instance_pid_reused', { ownerPid: owner.pid });
            return false;
        }
        ownerIdentityVerified = true;
        return true;
    }

    const acquire = ({ replaceExisting = false } = {}) => {
        try { fs.mkdirSync(lockDirectory, { recursive: true }); }
        catch (error) { log('instance_lock_failed', { error }); return false; }
        for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
                fs.writeFileSync(lockPath, JSON.stringify({ pid, token, createdAt: now(), executable }), { encoding: 'utf8', flag: 'wx' });
                ownsLock = true;
                return true;
            } catch (error) {
                if (error?.code !== 'EEXIST') { log('instance_lock_failed', { error }); return false; }
                const owner = readOwner();
                if (isOwnerAlive(owner)) {
                    if (!replaceExisting || !ownerIdentityVerified || owner.pid === pid || !terminateProcess(owner.pid) || isProcessRunning(owner.pid)) {
                        log('instance_lock_active', { ownerPid: owner.pid });
                        return false;
                    }
                }
                // Do not delete a replacement written since our inspection.
                if (JSON.stringify(readOwner()) !== JSON.stringify(owner)) continue;
                if (!removeStaleLock()) { log('instance_lock_cleanup_failed', {}); return false; }
                log('instance_stale_lock_removed', { ownerPid: owner?.pid });
            }
        }
        return false;
    };

    const release = () => {
        if (!ownsLock) return;
        if (readOwner()?.token === token) removeStaleLock();
        ownsLock = false;
    };

    return { acquire, release, lockPath };
}

module.exports = { createInstanceGuard };
