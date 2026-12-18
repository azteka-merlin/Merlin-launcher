const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const LOG_NAME = 'merlin_startup.log';
const MAX_BYTES = 1024 * 1024;

function createStartupLog({ localAppData, version, pid = process.pid, fileSystem = fs, now = () => new Date(), privatePaths = [] }) {
    const directory = localAppData && path.join(localAppData, 'Merlin', 'logs');
    const logPath = directory && path.join(directory, LOG_NAME);
    const maskedPaths = [os.homedir(), localAppData, ...privatePaths].filter(Boolean).sort((a, b) => b.length - a.length);
    const clean = value => {
        let text = String(value ?? '');
        for (const root of maskedPaths) {
            for (const spelling of [root, root.replace(/\\/g, '/')]) {
                const escaped = spelling.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                text = text.replace(new RegExp(escaped, 'gi'), '[local]');
            }
        }
        return text.replace(/https?:\/\/[^\s"'<>]+/gi, '[URL]')
            .replace(/\bBearer\s+[^\s]+/gi, 'Bearer [REDACTED]')
            .replace(/\bMERLIN(?:-[A-Z0-9]{4}){3}\b/gi, '[LICENSE]')
            .replace(/\b(?:smm_|cfut_|stpriv_)[A-Za-z0-9_-]+\b/g, '[REDACTED]')
            .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[EMAIL]')
            .replace(/\b((?:password|secret|token|x-api-key|api[_-]?key|auth_code|access[_-]?token|refresh[_-]?token)["']?\s*[:=]\s*["']?)[^\s,"';}]+/gi, '$1[REDACTED]')
            .slice(0, 6000);
    };
    function regular(file) {
        if (!fileSystem.existsSync(file)) return true;
        const stat = fileSystem.lstatSync(file);
        return stat.isFile() && !stat.isSymbolicLink();
    }
    function record(event, details = {}) {
        if (!logPath) return;
        try {
            const entry = { at: now().toISOString(), event: clean(event), version, pid };
            for (const key of ['stage', 'reason', 'origin', 'type', 'code', 'exitCode', 'ownerPid', 'background', 'visible']) {
                if (details[key] !== undefined) entry[key] = typeof details[key] === 'string' ? clean(details[key]) : details[key];
            }
            if (details.error) {
                entry.error = {};
                for (const key of ['name', 'code', 'message', 'stack']) {
                    if (details.error[key] != null) entry.error[key] = clean(details.error[key]);
                }
                if (!Object.keys(entry.error).length) entry.error.message = clean(details.error);
            }
            const line = JSON.stringify(entry) + '\n';
            fileSystem.mkdirSync(directory, { recursive: true });
            if (!regular(logPath) || !regular(logPath + '.1')) return;
            if (fileSystem.existsSync(logPath) && fileSystem.statSync(logPath).size + Buffer.byteLength(line) > MAX_BYTES) {
                if (fileSystem.existsSync(logPath + '.1')) fileSystem.unlinkSync(logPath + '.1');
                fileSystem.renameSync(logPath, logPath + '.1');
            }
            fileSystem.appendFileSync(logPath, line, 'utf8');
        } catch { /* Diagnostics must never prevent startup or crash recursively. */ }
    }
    return { record, logPath };
}

function installStartupDiagnostics({ app, processObject = process, record }) {
    processObject.on('uncaughtExceptionMonitor', (error, origin) => record('uncaught_exception', { error, origin }));
    processObject.on('warning', error => record('process_warning', { error }));
    app.on('child-process-gone', (_event, details) => record('child_process_gone', {
        type: details.type, reason: details.reason, exitCode: details.exitCode
    }));
    // Monitor only: preserve Node/Electron's handling of fatal errors and rejections.
}

module.exports = { LOG_NAME, MAX_BYTES, createStartupLog, installStartupDiagnostics };
