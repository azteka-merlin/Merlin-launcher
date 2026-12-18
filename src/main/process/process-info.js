// Queried only when an existing lock points at a live PID. The ordinary
// uncontested startup does not need to start PowerShell.
function createProcessInfoReader({ execFileSync, path, systemRoot = process.env.SystemRoot || 'C:\\Windows', platform = process.platform, timeoutMs = 4000 }) {
    return function readProcessInfo(pid) {
        if (platform !== 'win32' || !Number.isSafeInteger(pid) || pid <= 0) return null;
        const script = '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); ' +
            `$p = Get-Process -Id ${pid} -ErrorAction Stop; ` +
            '[pscustomobject]@{ executable = $p.Path; startedAt = ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress';
        try {
            const raw = execFileSync(path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
                ['-NoProfile', '-NonInteractive', '-Command', script],
                { encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 16 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
            const info = JSON.parse(raw.replace(/^\uFEFF/, '').trim());
            if (!Number.isFinite(info?.startedAt) || typeof info.executable !== 'string' || !info.executable) return null;
            return info;
        } catch { return null; }
    };
}

module.exports = { createProcessInfoReader };
