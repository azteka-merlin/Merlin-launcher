const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const script = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/custom-games/custom-games.js'), 'utf8');

function element(tag = 'div') {
    const listeners = new Map();
    return {
        tag, hidden: false, value: '', textContent: '', style: {}, children: [], replacements: 0, disabled: false,
        classList: { add() {}, remove() {}, toggle() {} },
        addEventListener(name, handler) { listeners.set(name, handler); },
        click() { if (!this.disabled) return listeners.get('click')?.({ target: this }); },
        input() { return listeners.get('input')?.({ target: this }); },
        setAttribute(name, value) { (this.attributes ||= {})[name] = value; },
        removeAttribute(name) { delete this[name]; },
        replaceChildren(...children) { this.children = children; this.replacements++; },
        append(...children) { this.children.push(...children); },
        querySelector() { return this.span ||= element('span'); },
        querySelectorAll() { return []; },
    };
}

function renderer(options = {}) {
    const nodes = new Map();
    const events = new Map();
    const frames = new Map();
    const translations = { ptbr: {}, en: {}, es: {}, fr: {}, de: {} };
    const viewCalls = [];
    const notifications = [];
    const intervals = new Map();
    let nextFrame = 0;
    let nextInterval = 0;
    let language = 'ptbr';
    let progressListener;
    let imageCreates = 0;
    const get = id => {
        if (!nodes.has(id)) nodes.set(id, element());
        return nodes.get(id);
    };
    const document = {
        getElementById: get,
        addEventListener(name, handler) { events.set(`document:${name}`, handler); },
        createElement(tag) { if (tag === 'img') imageCreates++; return element(tag); },
    };
    const window = {
        electronAPI: { auth: { async status() { return { authenticated: true, license: { status: 'active', planTier: 'ouro' } }; } }, customGames: {
            onProgress(callback) { progressListener = callback; },
            async list() { return options.list ? options.list() : { success: true, games: [
                { id: 'one', name: 'Game One', archiveSize: 100, imageUrl: 'image-1.png' },
                { id: 'two', name: 'Game Two', archiveSize: 100, imageUrl: 'image-2.png' },
            ], drives: [] }; },
            async refresh() { return options.list ? options.list() : { success: true, games: [], drives: [] }; },
            async drives(id) { return options.drives(id); },
            async install(id, drive) { return options.install(id, drive); },
            async cancel() { return options.cancel(); },
            async uninstall(id) { return options.uninstall ? options.uninstall(id) : { success: true }; },
            async verify(id) { return options.verify ? options.verify(id) : { success: true, healthy: true, totalFiles: 3 }; },
            async update(id) { return options.update ? options.update(id) : { success: true }; },
            async repair(id) { return options.repair ? options.repair(id) : { success: true, updatedFiles: 1, protectedFiles: 0 }; },
            async running(ids) { return options.running ? options.running(ids) : { success: true, running: {} }; },
            async closeGame(id) { return options.closeGame ? options.closeGame(id) : { success: true }; },
        } },
        merlinI18n: { t: key => translations[language][key], current: () => language },
        showNotification: (...args) => notifications.push(args),
        merlinView: { set(view) { viewCalls.push(view); } },
        addEventListener(name, handler) { events.set(name, handler); },
        requestAnimationFrame(callback) { frames.set(++nextFrame, callback); return nextFrame; },
        cancelAnimationFrame(id) { frames.delete(id); },
        setInterval(callback, delay) { intervals.set(++nextInterval, { callback, delay }); return nextInterval; },
        clearInterval(id) { intervals.delete(id); },
    };
    vm.runInNewContext(script, { window, document, translations });
    events.get('document:DOMContentLoaded')();
    get('customGamesView').hidden = true;
    get('customGamesInstallModal').hidden = true;
    return { get, events, frames, intervals, translations, viewCalls, notifications,
        progress: state => progressListener(state),
        flush() { const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach(callback => callback()); },
        imageCreates: () => imageCreates,
        language(value) { language = value; events.get('merlin-language-changed')(); },
        async open() {
            events.get('merlin-entitlement-changed')({ detail: { authenticated: true, expired: false, planTier: 'ouro' } });
            events.get('merlin-view-changed')({ detail: { view: 'custom-games' } });
            await new Promise(resolve => setImmediate(resolve));
        },
        entitlement(detail) { events.get('merlin-entitlement-changed')({ detail }); },
        navigate(view) { events.get('merlin-view-changed')({ detail: { view } }); },
        hide() { events.get('merlin-view-changed')({ detail: { view: 'home' } }); },
    };
}

const MiB = 1024 ** 2;
const downloading = overrides => ({ id: 'one', name: 'Game One', stage: 'downloading',
    received: 20 * MiB, total: 100 * MiB, speedBytesPerSecond: MiB, etaSeconds: 80, ...overrides });

test('login automatically recovers a pending download on its original drive without opening the catalog', async () => {
    const calls = [];
    let finish;
    const pending = { id: 'one', name: 'Game One', drive: 'Z', archiveKey: 'old-package', archiveSize: 100 };
    const ui = renderer({
        list: async () => ({ success: true, games: [{ ...pending, archiveKey: 'new-package' }], pendingDownloads: [pending] }),
        install: (id, drive) => { calls.push({ id, drive }); return new Promise(resolve => { finish = resolve; }); },
        cancel: async () => { finish({ success: false, code: 'cancelled' }); return { success: true }; },
    });
    ui.entitlement({ authenticated: true, expired: false, planTier: 'ouro' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(JSON.stringify(calls), JSON.stringify([{ id: 'one', drive: 'Z' }]));
    assert.equal(ui.get('customGamesView').hidden, true);
    assert.equal(ui.get('customGamesProgressModal').hidden, true);
    assert.equal(ui.get('customGamesDownloadWidget').hidden, false);
    assert.equal(ui.get('customGamesWidgetTitle').textContent, 'Retomando download');
    assert.match(ui.notifications[0][0], /Game One.*Z:/);
    ui.entitlement({ authenticated: true, expired: false, planTier: 'ouro' });
    ui.get('customGamesWidgetOpen').click();
    await ui.get('customGamesProgressCancel').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ui.get('customGamesProgressTitle').textContent, 'Download cancelado');
    assert.equal(calls.length, 1, 'a stale catalog or another entitlement event must not restart a canceled download');
});

test('manual recovery selects the saved drive and defers folder space checking to the installer', async () => {
    const pending = { id: 'one', drive: 'Z', name: 'Game One', archiveKey: 'old-package', archiveSize: 200 * MiB };
    const calls = [];
    const ui = renderer({
        list: async () => ({ success: true, games: [{ ...pending, installName: 'Game One' }], pendingDownloads: calls.length ? [pending] : [] }),
        drives: async () => [
            { letter: 'C', freeBytes: MiB, requiredFreeBytes: 200 * MiB },
            { letter: 'Z', freeBytes: 60 * MiB, requiredFreeBytes: 0, resume: pending, spaceCheckPending: true },
        ],
        install: async (id, drive) => { calls.push({ id, drive }); return { success: false, code: 'disk_space' }; },
    });
    await ui.open();
    assert.equal(calls.length, 0);
    await ui.get('customGamesGrid').children[0].children[3].children[0].click();
    await new Promise(resolve => setImmediate(resolve));
    assert.match(ui.get('customGamesInstallPath').textContent, /Z:/);
    assert.match(ui.get('customGamesInstallSpace').textContent, /download pendente.*espaço restante/i);
    assert.equal(ui.get('customGamesInstallConfirm').disabled, false);
    await ui.get('customGamesInstallConfirm').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls[0].drive, 'Z');
    assert.equal(calls.length, 1, 'failed resume is not retried in a loop');
    assert.match(ui.get('customGamesProgressDetail').textContent, /espaço suficiente/);
});

test('recovery messages exist in all supported languages', () => {
    const ui = renderer();
    for (const language of ['ptbr', 'en', 'es', 'fr', 'de']) {
        for (const key of ['custom_games_resume_notice', 'custom_games_resume_drive', 'custom_games_resume_space', 'custom_games_resuming', 'custom_games_resume_action']) {
            assert.ok(ui.translations[language][key], `${language}: ${key}`);
        }
    }
});

test('offline startup waits for a connection before recovering and does not require opening the catalog', async () => {
    let offline = true;
    const calls = [];
    const pending = { id: 'one', name: 'Game One', drive: 'D', archiveKey: 'old-package', archiveSize: 100 };
    const ui = renderer({ list: async () => ({ success: true, offline, games: [pending], pendingDownloads: [pending] }),
        install: (id, drive) => { calls.push({ id, drive }); return new Promise(() => {}); } });
    ui.entitlement({ authenticated: false });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, 0);
    ui.entitlement({ authenticated: true, expired: false, planTier: 'ouro' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, 0);
    offline = false;
    ui.events.get('online')();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].drive, 'D');
});

test('a new manual download that fails is not immediately restarted by catalog refresh', async () => {
    const calls = [];
    const game = { id: 'one', name: 'Game One', installName: 'Game One', archiveKey: 'package', archiveSize: 100 };
    const ui = renderer({
        list: async () => ({ success: true, games: [game], pendingDownloads: calls.length ? [{ ...game, drive: 'C' }] : [] }),
        drives: async () => [{ letter: 'C', freeBytes: MiB, requiredFreeBytes: 100 }],
        install: async (id, drive) => { calls.push({ id, drive }); return { success: false, code: 'download_stalled' }; },
    });
    await ui.open();
    await ui.get('customGamesGrid').children[0].children[3].children[0].click();
    ui.get('customGamesInstallConfirm').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, 1);
});

test('installed filter combines with search and exposes a reversible pressed state', async () => {
    const ui = renderer({ list: async () => ({ success: true, games: [
        { id: 'one', name: 'Alpha Installed', installed: true },
        { id: 'two', name: 'Beta Installed', installed: true },
        { id: 'three', name: 'Alpha Available', installed: null },
    ], drives: [] }) });
    await ui.open();
    const filter = ui.get('customGamesInstalledOnly');
    assert.equal(filter.attributes['aria-pressed'], 'false');
    filter.click();
    assert.equal(filter.attributes['aria-pressed'], 'true');
    assert.equal(filter.title, 'Mostrar todos os jogos');
    assert.equal(ui.get('customGamesGrid').children.length, 2);
    const search = ui.get('customGamesSearch');
    search.value = 'alpha';
    search.input();
    assert.equal(ui.get('customGamesGrid').children.length, 1);
    assert.equal(ui.get('customGamesGrid').children[0].children[1].textContent, 'Alpha Installed');
    filter.click();
    assert.equal(filter.attributes['aria-pressed'], 'false');
    assert.equal(ui.get('customGamesGrid').children.length, 2);
});

test('installed filter explains an empty result and remains active after refresh', async () => {
    const ui = renderer();
    await ui.open();
    ui.get('customGamesInstalledOnly').click();
    assert.equal(ui.get('customGamesGrid').hidden, true);
    assert.equal(ui.get('customGamesState').children.at(-1).textContent, 'Nenhum jogo instalado encontrado.');
    await ui.get('customGamesRefresh').click();
    assert.equal(ui.get('customGamesInstalledOnly').attributes['aria-pressed'], 'true');
    assert.equal(ui.get('customGamesGrid').hidden, true);
});

test('Baixe e Jogue stays hidden and blocks navigation without active Gold entitlement', () => {
    const ui = renderer();
    assert.equal(ui.get('customGamesBtn').hidden, true);
    ui.navigate('custom-games');
    assert.deepEqual(ui.viewCalls, ['home']);
    ui.entitlement({ authenticated: true, expired: false, planTier: 'prata' });
    assert.equal(ui.get('customGamesBtn').hidden, true);
    ui.get('customGamesBtn').click();
    assert.deepEqual(ui.viewCalls, ['home']);
    ui.entitlement({ authenticated: true, expired: false, planTier: 'ouro' });
    assert.equal(ui.get('customGamesBtn').hidden, false);
    ui.entitlement({ authenticated: true, expired: true, planTier: 'ouro' });
    assert.equal(ui.get('customGamesBtn').hidden, true);
});

test('progress bursts coalesce and repeated frames retain game card/image elements', async () => {
    const ui = renderer();
    await ui.open();
    for (let index = 0; index < 50; index++) ui.progress(downloading({ received: index * MiB }));
    assert.equal(ui.frames.size, 1);
    ui.flush();
    const rebuilds = ui.get('customGamesGrid').replacements;
    const images = ui.imageCreates();
    const firstCard = ui.get('customGamesGrid').children[0];
    for (let index = 0; index < 20; index++) { ui.progress(downloading({ received: (50 + index) * MiB })); ui.flush(); }
    assert.equal(ui.get('customGamesGrid').replacements, rebuilds);
    assert.equal(ui.imageCreates(), images);
    assert.equal(ui.get('customGamesGrid').children[0], firstCard);
    assert.match(ui.get('customGamesProgressDetail').textContent, /69\.0 MB/);
});

test('hidden catalog remains untouched and refreshes controls once after terminal state', async () => {
    const ui = renderer();
    await ui.open();
    ui.progress(downloading()); ui.flush();
    ui.hide();
    const rebuilds = ui.get('customGamesGrid').replacements;
    const images = ui.imageCreates();
    ui.progress(downloading({ received: 70 * MiB })); ui.flush();
    ui.progress({ id: 'one', name: 'Game One', stage: 'completed' });
    assert.equal(ui.get('customGamesGrid').replacements, rebuilds);
    assert.equal(ui.imageCreates(), images);
    await ui.open();
    assert.equal(ui.get('customGamesGrid').replacements, rebuilds + 1);
});

test('terminal progress is immediate and discards the previous pending animation frame', () => {
    const ui = renderer();
    ui.progress(downloading());
    assert.equal(ui.frames.size, 1);
    ui.progress({ id: 'one', name: 'Game One', stage: 'cancelled' });
    assert.equal(ui.frames.size, 0);
    assert.equal(ui.get('customGamesProgressTitle').textContent, 'Download cancelado');
    assert.equal(ui.get('customGamesProgressCancel').hidden, true);
    ui.flush();
    assert.equal(ui.get('customGamesProgressTitle').textContent, 'Download cancelado');
});

test('a rapid retry starts with clean modal and widget progress after cancellation', async () => {
    const installs = [];
    const cancels = [];
    let driveRequests = 0;
    const ui = renderer({
        drives: async () => {
            driveRequests++;
            return [{ letter: 'C', freeBytes: 100 * MiB, requiredFreeBytes: MiB }];
        },
        install: (id, drive) => new Promise(resolve => installs.push({ id, drive, resolve })),
        cancel: () => new Promise(resolve => cancels.push(resolve)),
    });
    const downloadButton = () => ui.get('customGamesGrid').children[0].children[3].children[0];
    const confirm = ui.get('customGamesInstallConfirm');
    const cancel = ui.get('customGamesProgressCancel');
    const turn = () => new Promise(resolve => setImmediate(resolve));

    await ui.open();
    const download = downloadButton();
    const opening = download.click();
    download.click();
    await opening;
    assert.equal(driveRequests, 1);
    confirm.click();
    confirm.click();
    assert.equal(installs.length, 1);
    assert.equal(installs[0].id, 'one');
    assert.equal(installs[0].drive, 'C');

    ui.progress(downloading({ received: 60 * MiB }));
    ui.flush();
    assert.equal(ui.get('customGamesWidgetBar').style.width, '60%');
    const firstCancel = cancel.click();
    ui.progress(downloading({ received: 70 * MiB }));
    ui.progress({ id: 'one', name: 'Game One', stage: 'cancelled' });
    assert.equal(ui.frames.size, 0);
    assert.equal(downloadButton().disabled, true);
    installs[0].resolve({ success: false, code: 'cancelled' });
    await turn();
    assert.equal(ui.get('customGamesProgressTitle').textContent, 'Download cancelado');
    ui.get('customGamesProgressClose').click();

    await downloadButton().click();
    confirm.click();
    assert.equal(installs.length, 2);
    assert.equal(cancel.disabled, false);
    assert.equal(ui.get('customGamesProgressClose').hidden, true);
    for (const prefix of ['customGamesProgress', 'customGamesWidget']) {
        assert.equal(ui.get(prefix + 'Title').textContent, 'Preparando download');
        assert.equal(ui.get(prefix + 'Detail').textContent, '');
        assert.equal(ui.get(prefix + 'Bar').style.width, '0%');
    }

    const secondCancel = cancel.click();
    cancels[0]({ success: true });
    await firstCancel;
    assert.equal(cancel.disabled, true);
    cancels[1]({ success: true });
    installs[1].resolve({ success: false, code: 'cancelled' });
    await secondCancel;
    await turn();
});

test('manifest preparation reports file list progress separately from game download', () => {
    const ui = renderer();
    ui.progress(downloading({ stage: 'reading_manifest', bytes: 3 * MiB, received: 0 }));
    ui.flush();
    assert.equal(ui.get('customGamesProgressTitle').textContent, 'Preparando download');
    assert.match(ui.get('customGamesProgressDetail').textContent, /Recebendo a lista de arquivos.*3\.0 MB/);
    assert.equal(ui.get('customGamesProgressRate').textContent, '');
    ui.progress(downloading({ stage: 'checking_manifest', totalInstallFiles: 277422, received: 0 }));
    ui.flush();
    assert.match(ui.get('customGamesProgressDetail').textContent, /Conferindo a lista de 277422 arquivos/);
    ui.progress(downloading());
    ui.flush();
    assert.equal(ui.get('customGamesProgressTitle').textContent, 'Baixando jogo');
    assert.equal(ui.get('customGamesProgressBar').style.width, '20%');
});

test('extraction uses global installed totals and remaining files across all packages', () => {
    const ui = renderer();
    ui.progress({ id: 'one', name: 'Game One', stage: 'extracting',
        files: 2, totalFiles: 3, bytes: 2 * MiB, totalBytes: 3 * MiB,
        installedFiles: 7, totalInstallFiles: 12, extractedBytes: 20 * MiB, extractionTotalBytes: 100 * MiB,
        extractionSpeedBytesPerSecond: MiB, extractionEtaSeconds: 80 });
    ui.flush();
    assert.match(ui.get('customGamesProgressDetail').textContent, /7 de 12 arquivos prontos · 5 restantes/);
    assert.equal(ui.get('customGamesProgressBar').style.width, '20%');
    assert.match(ui.get('customGamesProgressRate').textContent, /Restante da extração: 00:01:20/);
    assert.equal(ui.get('customGamesWidgetDetail').title, ui.get('customGamesProgressDetail').textContent);
});

test('overlapping network/extraction estimates and file totals translate in all five languages', () => {
    const ui = renderer();
    ui.progress(downloading({ installedFiles: 8, totalInstallFiles: 12,
        extractedBytes: 20 * MiB, extractionTotalBytes: 100 * MiB,
        extractionSpeedBytesPerSecond: MiB, extractionEtaSeconds: 80 }));
    ui.flush();
    for (const language of ['ptbr', 'en', 'es', 'fr', 'de']) {
        ui.language(language);
        const rate = ui.get('customGamesProgressRate').textContent;
        const detail = ui.get('customGamesProgressDetail').textContent;
        const expectedNetwork = ui.translations[language].custom_games_network_eta.split('{speed}')[0];
        const expectedExtraction = ui.translations[language].custom_games_extraction_eta.split('{speed}')[0];
        assert.ok(rate.includes(expectedNetwork));
        assert.ok(rate.includes(expectedExtraction));
        assert.ok(detail.includes('8') && detail.includes('12') && detail.includes('4'));
        assert.doesNotMatch(rate + detail, /undefined|\{[a-z]+\}/);
    }
});

test('cancelling uninstall confirmation clears the target and leaves the dialog reusable', async () => {
    const ui = renderer({ list: async () => ({ success: true, games: [
        { id: 'installed', name: 'Installed Game', installed: true },
    ], drives: [] }) });
    await ui.open();
    const uninstallButton = ui.get('customGamesGrid').children[0].children[3].children[1];
    uninstallButton.click();
    assert.equal(ui.get('customGamesUninstallModal').hidden, false);
    ui.get('customGamesUninstallCancel').click();
    assert.equal(ui.get('customGamesUninstallModal').hidden, true);
    assert.equal(ui.get('customGamesUninstallConfirm').disabled, false);
    uninstallButton.click();
    assert.equal(ui.get('customGamesUninstallModal').hidden, false);
});

test('successful uninstall unlocks its dialog before a slow catalog refresh completes', async () => {
    let listCalls = 0;
    let finishRefresh;
    const ui = renderer({
        list: async () => {
            listCalls++;
            if (listCalls === 1) return { success: true, games: [
                { id: 'installed', name: 'Installed Game', installed: true },
            ], drives: [] };
            return new Promise(resolve => { finishRefresh = resolve; });
        },
        uninstall: async () => ({ success: true }),
    });
    await ui.open();
    ui.get('customGamesGrid').children[0].children[3].children[1].click();
    await ui.get('customGamesUninstallConfirm').click();
    assert.equal(ui.get('customGamesUninstallModal').hidden, true);
    assert.equal(ui.get('customGamesUninstallConfirm').disabled, false);
    assert.equal(ui.get('customGamesUninstallCancel').disabled, false);
    finishRefresh({ success: true, games: [], drives: [] });
});

test('uninstall shows counting followed by measured removal progress in its own dialog', async () => {
    let finish;
    const ui = renderer({
        list: async () => ({ success: true, games: [{ id: 'installed', name: 'Game', installed: true }], drives: [] }),
        uninstall: () => new Promise(resolve => { finish = resolve; }),
    });
    await ui.open();
    ui.get('customGamesGrid').children[0].children[3].children[1].click();
    const pending = ui.get('customGamesUninstallConfirm').click();
    assert.equal(ui.get('customGamesUninstallProgress').hidden, false);
    ui.progress({ id: 'installed', kind: 'uninstall', phase: 'counting', totalItems: 100 });
    assert.match(ui.get('customGamesUninstallDetail').textContent, /100 itens encontrados/);
    assert.equal(ui.get('customGamesUninstallBar').value, undefined);
    ui.progress({ id: 'installed', kind: 'uninstall', phase: 'removing', totalItems: 100, removedItems: 35 });
    assert.equal(ui.get('customGamesUninstallBar').value, 35);
    assert.match(ui.get('customGamesUninstallDetail').textContent, /35 de 100.*35%/);
    assert.equal(ui.frames.size, 0);
    finish({ success: true });
    await pending;
    assert.equal(ui.get('customGamesUninstallModal').hidden, true);
});

test('failed uninstall clears the busy progress and allows another attempt', async () => {
    const ui = renderer({
        list: async () => ({ success: true, games: [{ id: 'installed', name: 'Game', installed: true }], drives: [] }),
        uninstall: async () => ({ success: false, code: 'invalid_install_path' }),
    });
    await ui.open();
    ui.get('customGamesGrid').children[0].children[3].children[1].click();
    await ui.get('customGamesUninstallConfirm').click();
    assert.equal(ui.get('customGamesUninstallModal').hidden, false);
    assert.equal(ui.get('customGamesUninstallProgress').hidden, true);
    assert.equal(ui.get('customGamesUninstallConfirm').disabled, false);
    assert.equal(ui.get('customGamesUninstallCancel').disabled, false);
});

test('integrity actions show a verification result and safe paths without installation success messaging', async () => {
    let verified;
    const ui = renderer({ list: async () => ({ success: true, games: [
        { id: 'installed', name: 'Installed Game', installed: true },
    ], drives: [] }), verify: async id => {
        verified = id;
        return { success: true, healthy: false, totalFiles: 3, missingFiles: 1, corruptFiles: 1, unreadableFiles: 0,
            issues: [{ path: '<script>.exe', reason: 'missing' }] };
    } });
    await ui.open();
    const verify = ui.get('customGamesGrid').children[0].children[3].children[2];
    assert.equal(verify.textContent, 'Verificar integridade');
    await verify.click();
    assert.equal(verified, 'installed');
    assert.equal(ui.get('customGamesProgressTitle').textContent, 'Verificação concluída');
    assert.match(ui.get('customGamesProgressDetail').textContent, /1 ausentes · 1 alterados · 0 sem acesso/);
    assert.match(ui.get('customGamesProgressDetail').textContent, /<script>\.exe/);
    assert.equal(ui.get('customGamesProgressDetail').style.whiteSpace, 'pre-line');
    assert.equal(ui.get('customGamesProgressCancel').hidden, true);
});

test('new versions expose Update and show update progress distinct from installation', async () => {
    let updated;
    const ui = renderer({ list: async () => ({ success: true, games: [
        { id: 'installed', name: 'Installed Game', installed: true, updateAvailable: true },
    ], drives: [] }), update: async id => { updated = id; return { success: true }; } });
    await ui.open();
    const update = ui.get('customGamesGrid').children[0].children[3].children[3];
    assert.equal(update.textContent, 'Atualizar jogo');
    await update.click();
    assert.equal(updated, 'installed');
    assert.equal(ui.get('customGamesProgressTitle').textContent, 'Jogo atualizado');
    ui.progress({ id: 'installed', name: 'Installed Game', kind: 'update', stage: 'applying', files: 2, totalFiles: 4 });
    ui.flush();
    assert.equal(ui.get('customGamesProgressTitle').textContent, 'Aplicando atualização');
    assert.equal(ui.get('customGamesProgressBar').style.width, '50%');
});

test('integrity problems expose explicit Repair only after verification and keep repair feedback separate', async () => {
    let repairs = 0;
    const ui = renderer({ list: async () => ({ success: true, games: [
        { id: 'installed', name: 'Installed Game', installed: true },
    ], drives: [] }), repair: async () => { repairs++; return { success: true, updatedFiles: 2, protectedFiles: 1 }; } });
    await ui.open();
    ui.progress({ id: 'installed', kind: 'integrity', stage: 'completed', healthy: false, corruptFiles: 2, totalFiles: 3 });
    assert.equal(repairs, 0);
    assert.equal(ui.get('customGamesProgressRepair').hidden, false);
    await ui.get('customGamesProgressRepair').click();
    assert.equal(repairs, 1);
    assert.equal(ui.get('customGamesProgressRepair').hidden, true);
    assert.equal(ui.get('customGamesProgressTitle').textContent, 'Reparo concluído');
    assert.match(ui.get('customGamesProgressDetail').textContent, /2 arquivos restaurados · 1 arquivos protegidos preservados/);
});
