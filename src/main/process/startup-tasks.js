// Optional integrations must not prevent the Launcher window from opening.
// Keep their failures in the startup log without deleting or resetting data.
function runOptionalStartupTask(stage, task, record) {
    try {
        task();
        return true;
    } catch (error) {
        try { record('startup_optional_failed', { stage, error }); } catch {}
        return false;
    }
}

module.exports = { runOptionalStartupTask };
