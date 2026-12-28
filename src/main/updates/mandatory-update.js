const RESTRICTED_CHANNELS = new Set(['download-game', 'games:install-now', 'games:install-all',
    'corrections:prepare-install', 'corrections:download', 'corrections:install', 'premium:activate',
    'custom-games:install', 'custom-games:update', 'custom-games:repair']);

function createMandatoryUpdateGuard({ ipcMain, updateService, onRequired }) {
    const blocked = requirement => {
        onRequired(requirement);
        return { success: false, code: 'launcher_update_required',
            minimumRequiredVersion: requirement.minimumRequiredVersion };
    };
    const guardedIpc = { handle(channel, handler) {
        ipcMain.handle(channel, async (...args) => {
            if (!RESTRICTED_CHANNELS.has(channel)) return handler(...args);
            const requirement = updateService.getRequirement();
            if (requirement) return blocked(requirement);
            const result = await handler(...args);
            if (result?.code === 'launcher_update_required') {
                await updateService.check();
                const current = updateService.getRequirement();
                if (current) onRequired(current);
            }
            return result;
        });
    } };
    return { ipcMain: guardedIpc, responseError(error) {
        if (error?.response?.status === 426 && error.response.data?.code === 'launcher_update_required') {
            updateService.rememberRequirement(error.response.data);
            const requirement = updateService.getRequirement();
            if (requirement) onRequired(requirement);
            error.code = 'launcher_update_required';
        }
        return Promise.reject(error);
    } };
}
module.exports = { createMandatoryUpdateGuard };
