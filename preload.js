const { contextBridge, ipcRenderer } = require('electron');

// direct APIs to renderer in a secure way
contextBridge.exposeInMainWorld('electronAPI', {
    gameCovers: {
        load: (appId, sourceUrl, allowRyuu = true) => ipcRenderer.invoke('game-covers:load', appId, sourceUrl, allowRyuu)
    },
    // Development-only QA switches. They are unset in packaged builds and
    // allow staging to reproduce transient UI states without changing APIs.
    qa: {
        simulateServiceIssue: process.env.MERLIN_SIMULATE_SERVICE_ISSUE === '1'
    },
    serviceStatusV1: {
        enabled: process.env.MERLIN_STATUS_V1 !== '0',
        apiBaseUrl: process.env.MERLIN_API_BASE_URL || 'https://api-merlin.com/api'
    },
    // settings
    getConfig: () => ipcRenderer.invoke('get-config'),
    saveConfig: (config) => ipcRenderer.invoke('save-config', config),
    setMenuLanguage: (language) => ipcRenderer.invoke('app:set-menu-language', language),
    getVersion: () => ipcRenderer.invoke('app:get-version'),
    checkForUpdates: () => ipcRenderer.invoke('app:check-for-updates'),
    onUpdateRequired: callback => ipcRenderer.on('app:update-required', (_event, requirement) => callback(requirement)),
    openUpdateDownload: (downloadUrl) => ipcRenderer.invoke('app:open-update-download', downloadUrl),
    downloadUpdate: (payload) => ipcRenderer.invoke('app:download-update', payload),
    cancelUpdateDownload: (operationId) => ipcRenderer.invoke('app:cancel-update-download', operationId),
    openDownloadedUpdate: (filePath) => ipcRenderer.invoke('app:open-downloaded-update', filePath),
    openDownloadedUpdateFolder: (folderPath) => ipcRenderer.invoke('app:open-downloaded-update-folder', folderPath),
    openDiscordSupport: () => ipcRenderer.invoke('app:open-discord-support'),
    openWhatsAppCommunity: () => ipcRenderer.invoke('app:open-whatsapp-community'),
    openInstagram: () => ipcRenderer.invoke('app:open-instagram'),
    onUpdateDownloadProgress: (callback) => {
        ipcRenderer.on('app:update-download-progress', (_event, progress) => callback(progress));
    },
    removeUpdateDownloadListeners: () => {
        ipcRenderer.removeAllListeners('app:update-download-progress');
    },
    onOpenTutorial: (callback) => ipcRenderer.on('tutorial:open', callback),
    onOpenFaq: (callback) => ipcRenderer.on('faq:open', callback),

    // Authentication
    auth: {
        hasSession: () => ipcRenderer.invoke('auth:has-session'),
        rememberedKey: () => ipcRenderer.invoke('auth:remembered-key'),
        forgetRememberedKey: () => ipcRenderer.invoke('auth:forget-remembered-key'),
        status: (options) => options?.forceRefresh === true
            ? ipcRenderer.invoke('auth:status', { forceRefresh: true })
            : ipcRenderer.invoke('auth:status'),
        login: (licenseKey, rememberKey) => ipcRenderer.invoke('auth:login', licenseKey, rememberKey),
        resetHwid: (licenseKey) => ipcRenderer.invoke('auth:reset-hwid', licenseKey),
        getProfile: () => ipcRenderer.invoke('auth:profile-get'),
        startProfileEmailVerification: (email) => ipcRenderer.invoke('auth:profile-email-start', email),
        updateProfile: (profile) => ipcRenderer.invoke('auth:profile-update', profile),
        logout: () => ipcRenderer.invoke('auth:logout'),
        manageSubscription: () => ipcRenderer.invoke('auth:manage-subscription'),
    openSignup: () => ipcRenderer.invoke('auth:open-signup'),
    openPlans: () => ipcRenderer.invoke('auth:open-plans'),
    openAccess: (options) => ipcRenderer.invoke('auth:open-access', options),
        onRequired: (callback) => ipcRenderer.on('auth:required', (_event, data) => callback(data))
    },

    // Steam management
    selectSteamPath: () => ipcRenderer.invoke('select-steam-path'),
    findSteam: () => ipcRenderer.invoke('find-steam'),
    detectSteam: () => ipcRenderer.invoke('detect-steam'),
    isSteamDetected: () => ipcRenderer.invoke('is-steam-detected'),
    isSteamRunning: () => ipcRenderer.invoke('is-steam-running'),
    closeSteam: () => ipcRenderer.invoke('close-steam'),
    startSteam: () => ipcRenderer.invoke('start-steam'),

    // Download and installation
    downloadGame: (appId) => ipcRenderer.invoke('download-game', appId),
    validateActivation: () => ipcRenderer.invoke('validate-activation'),
    checkFilesStatus: () => ipcRenderer.invoke('check-files-status'),
    verifyFiles: () => ipcRenderer.invoke('verify-files'),
    exportSteamIntegrationLog: () => ipcRenderer.invoke('support:export-steam-log'),
    steamPlugin: {
        status: () => ipcRenderer.invoke('steam-plugin:status'),
        install: () => ipcRenderer.invoke('steam-plugin:install'),
        uninstall: () => ipcRenderer.invoke('steam-plugin:uninstall'),
        setStartAtLogin: enabled => ipcRenderer.invoke('steam-plugin:set-start-at-login', enabled),
        onOpen: callback => ipcRenderer.on('steam-plugin:open', (_event, payload) => callback(payload))
    },
    cloudSync: {
        status: () => ipcRenderer.invoke('cloud-sync:status'),
        accountStatus: () => ipcRenderer.invoke('cloud-sync:account-status'),
        enable: () => ipcRenderer.invoke('cloud-sync:enable'),
        disable: () => ipcRenderer.invoke('cloud-sync:disable'),
        retry: () => ipcRenderer.invoke('cloud-sync:retry'),
        cachedGames: () => ipcRenderer.invoke('cloud-sync:cached-games'),
        listGames: () => ipcRenderer.invoke('cloud-sync:list-games'),
        getGame: (appId) => ipcRenderer.invoke('cloud-sync:get-game', appId),
        export: (appId, versionId, gameName) => ipcRenderer.invoke('cloud-sync:export', appId, versionId, gameName),
        openSaveFolder: (appId) => ipcRenderer.invoke('cloud-sync:open-save-folder', appId),
        restore: (appId, recoveryId) => ipcRenderer.invoke('cloud-sync:restore', appId, recoveryId),
        acknowledgeSteamRestart: () => ipcRenderer.invoke('cloud-sync:ack-steam-restart'),
        onResumed: callback => ipcRenderer.on('cloud-sync:resumed', () => callback())
    },

    // Events
    onDownloadProgress: (callback) => {
        ipcRenderer.on('download-progress', (event, data) => callback(data));
    },
    removeDownloadProgressListener: () => {
        ipcRenderer.removeAllListeners('download-progress');
    },
    onFilesStatus: (callback) => {
        ipcRenderer.on('files-status', (event, data) => callback(data));
    },

    // Isolated "Add games" feature
    games: {
        resolveLink: (link) => ipcRenderer.invoke('games:resolve-link', link),
        search: (query) => ipcRenderer.invoke('games:search', query),
        listQueue: () => ipcRenderer.invoke('games:queue:list'),
        addToQueue: (link) => ipcRenderer.invoke('games:queue:add', link),
        removeFromQueue: (appId) => ipcRenderer.invoke('games:queue:remove', appId),
        clearQueue: () => ipcRenderer.invoke('games:queue:clear'),
        installNow: (link) => ipcRenderer.invoke('games:install-now', link),
        installAll: () => ipcRenderer.invoke('games:install-all'),
        restartSteam: () => ipcRenderer.invoke('games:restart-steam'),
        onQueueUpdated: (callback) => {
            ipcRenderer.on('games:queue-updated', (_event, data) => callback(data));
        },
        onInstallProgress: (callback) => {
            ipcRenderer.on('games:install-progress', (_event, data) => callback(data));
        },
        onInstallComplete: (callback) => {
            ipcRenderer.on('games:install-complete', (_event, data) => callback(data));
        },
        removeListeners: () => {
            ipcRenderer.removeAllListeners('games:queue-updated');
            ipcRenderer.removeAllListeners('games:install-progress');
            ipcRenderer.removeAllListeners('games:install-complete');
        }
    },

    // Native Library feature
    library: {
        list: () => ipcRenderer.invoke('library:list'),
        refresh: () => ipcRenderer.invoke('library:refresh'),
        remove: (appId) => ipcRenderer.invoke('library:remove', appId),
        openGameFolder: (appId) => ipcRenderer.invoke('library:open-game-folder', appId),
        restartSteam: () => ipcRenderer.invoke('library:restart-steam'),
        onUpdated: (callback) => {
            ipcRenderer.on('library:updated', (_event, items) => callback(items));
        },
        onOperationProgress: (callback) => {
            ipcRenderer.on('library:operation-progress', (_event, state) => callback(state));
        },
        removeListeners: () => {
            ipcRenderer.removeAllListeners('library:updated');
            ipcRenderer.removeAllListeners('library:operation-progress');
        }
    },

    corrections: {
        list: () => ipcRenderer.invoke('corrections:list'),
        refresh: () => ipcRenderer.invoke('corrections:refresh'),
        prepareInstall: (appId) => ipcRenderer.invoke('corrections:prepare-install', appId),
        vote: (payload) => ipcRenderer.invoke('corrections:vote', payload),
        download: (payload) => ipcRenderer.invoke('corrections:download', payload),
        install: (payload) => ipcRenderer.invoke('corrections:install', payload),
        cancel: (operationId) => ipcRenderer.invoke('corrections:cancel', operationId),
        openFolder: (folderPath) => ipcRenderer.invoke('corrections:open-folder', folderPath),
        onProgress: (callback) => {
            ipcRenderer.on('corrections:progress', (_event, state) => callback(state));
        },
        removeListeners: () => {
            ipcRenderer.removeAllListeners('corrections:progress');
        }
    },

    customGames: {
        list: () => ipcRenderer.invoke('custom-games:list'),
        refresh: () => ipcRenderer.invoke('custom-games:refresh'),
        drives: id => ipcRenderer.invoke('custom-games:drives', id),
        install: (id, drive) => ipcRenderer.invoke('custom-games:install', { id, drive }),
        verify: id => ipcRenderer.invoke('custom-games:verify', id),
        update: id => ipcRenderer.invoke('custom-games:update', id),
        repair: id => ipcRenderer.invoke('custom-games:repair', id),
        cancel: () => ipcRenderer.invoke('custom-games:cancel'),
        play: id => ipcRenderer.invoke('custom-games:play', id),
        running: ids => ipcRenderer.invoke('custom-games:running', ids),
        closeGame: id => ipcRenderer.invoke('custom-games:close-game', id),
        openFolder: id => ipcRenderer.invoke('custom-games:open-folder', id),
        uninstall: id => ipcRenderer.invoke('custom-games:uninstall', id),
        onProgress: callback => ipcRenderer.on('custom-games:progress', (_event, state) => callback(state)),
        removeListeners: () => ipcRenderer.removeAllListeners('custom-games:progress')
    },

    premium: {
        list: (payload) => ipcRenderer.invoke('premium:list', payload),
        refresh: () => ipcRenderer.invoke('premium:refresh'),
        wishlist: payload => ipcRenderer.invoke('premium:wishlist', payload),
        slotWatch: payload => ipcRenderer.invoke('premium:slot-watch', payload),
        operationStatus: operationId => ipcRenderer.invoke('premium:operation-status', operationId),
        activate: (payload) => ipcRenderer.invoke('premium:activate', payload),
        cancel: (operationId) => ipcRenderer.invoke('premium:cancel', operationId),
        openGameFolder: (appId) => ipcRenderer.invoke('premium:open-game-folder', appId),
        onProgress: (callback) => {
            ipcRenderer.on('premium:progress', (_event, state) => callback(state));
        },
        removeListeners: () => {
            ipcRenderer.removeAllListeners('premium:progress');
        }
    },

    polls: {
        active: () => ipcRenderer.invoke('polls:active'),
        vote: (payload) => ipcRenderer.invoke('polls:vote', payload)
    },

    announcements: {
        eligible: () => ipcRenderer.invoke('announcements:eligible'),
        recordView: (payload) => ipcRenderer.invoke('announcements:view', payload),
        dismiss: (payload) => ipcRenderer.invoke('announcements:dismiss', payload)
    },

    home: {
        get: (payload) => ipcRenderer.invoke('home:get', payload),
        refresh: () => ipcRenderer.invoke('home:refresh'),
        checkForUpdate: () => ipcRenderer.invoke('home:check-for-update')
    },

    releaseNotes: {
        get: (payload) => ipcRenderer.invoke('release-notes:get', payload),
        refresh: (payload) => ipcRenderer.invoke('release-notes:refresh', payload),
        markSeen: (version) => ipcRenderer.invoke('release-notes:mark-seen', version)
    }
});
