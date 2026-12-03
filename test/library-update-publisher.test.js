const test = require('node:test');
const assert = require('node:assert/strict');
const { createLibraryUpdatePublisher } = require('../src/main/library/library-update-publisher');
const settle = () => new Promise(resolve => setImmediate(resolve));

test('publishes the current local inventory and coalesces repeated invalidations', async () => {
    const sent = [];
    let reads = 0;
    const window = { webContents: { send: (...args) => sent.push(args) } };
    const publish = createLibraryUpdatePublisher({ getWindow: () => window,
        getItems: async () => { reads++; return { success: true, items: [{ appId: '3240220', gameName: 'GTA V Enhanced' }] }; } });
    publish(); publish();
    await settle();
    assert.equal(reads, 1);
    assert.deepEqual(sent, [['library:updated', [{ appId: '3240220', gameName: 'GTA V Enhanced' }]]]);
});

test('an older list cannot overwrite a later invalidation', async () => {
    const sent = [], pending = [];
    const window = { webContents: { send: (...args) => sent.push(args) } };
    const publish = createLibraryUpdatePublisher({ getWindow: () => window,
        getItems: () => new Promise(resolve => pending.push(resolve)) });
    publish(); await settle(); publish(); await settle();
    pending[1]({ success: true, items: ['new'] }); await settle();
    pending[0]({ success: true, items: ['old'] }); await settle();
    assert.deepEqual(sent, [['library:updated', ['new']]]);
});

test('closed windows and failed reads do not publish or fail installation', async () => {
    let window = { isDestroyed: () => false, webContents: { send: () => assert.fail('Unexpected publication') } };
    const warnings = [];
    const publish = createLibraryUpdatePublisher({ getWindow: () => window,
        getItems: async () => { throw new Error('fixture failure'); }, logger: { warn: (...args) => warnings.push(args) } });
    publish(); await settle(); assert.equal(warnings.length, 1);
    window = null; publish(); await settle(); assert.equal(warnings.length, 1);
});
