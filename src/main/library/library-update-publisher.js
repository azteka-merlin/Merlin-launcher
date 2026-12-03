function createLibraryUpdatePublisher({ getItems, getWindow, schedule = queueMicrotask, logger = console }) {
    let queued = false;
    let version = 0;
    return function publishLibraryUpdate() {
        version += 1;
        if (queued) return;
        queued = true;
        schedule(async () => {
            queued = false;
            const expectedVersion = version;
            const window = getWindow();
            if (!window || window.isDestroyed?.() || window.webContents?.isDestroyed?.()) return;
            try {
                const result = await getItems();
                if (!result.success || expectedVersion !== version || getWindow() !== window ||
                    window.isDestroyed?.() || window.webContents.isDestroyed?.()) return;
                window.webContents.send('library:updated', result.items);
            } catch (error) {
                logger.warn('Unable to publish Library changes:', error.message);
            }
        });
    };
}

module.exports = { createLibraryUpdatePublisher };
