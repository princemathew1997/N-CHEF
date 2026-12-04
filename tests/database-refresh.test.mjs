import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {createContext, runInContext} from 'node:vm';

const source = readFileSync(new URL('../js/api-data.js', import.meta.url), 'utf8');
const tables = ['outlets', 'users', 'vendors', 'items', 'requests', 'indents', 'purchase_orders', 'cuisines'];

function browserFixture({beforeFetch} = {}) {
    let now = 0;
    let poll, pollInterval;
    let serverState = Object.fromEntries(tables.map(table => [table, []]));
    serverState = {...serverState, revision: 1, users: [{id: 'user'}], items: [{id: 'item', name: 'Original'}]};
    const requests = [];
    const events = [];
    const listeners = new Map();
    const document = {
        hidden: false,
        addEventListener: (name, handler) => listeners.set(name, handler)
    };
    const context = createContext({
        currentUser: serverState.users[0], currentView: 'viewMasterOrders', document, initialState: serverState,
        Date: {now: () => now},
        CustomEvent: class { constructor(type) { this.type = type; } },
        window: {addEventListener() {}, dispatchEvent: event => events.push(event.type)},
        setInterval(handler, interval) { poll = handler; pollInterval = interval; },
        async fetch(url) {
            requests.push(url);
            await beforeFetch?.(url);
            return {ok: true, json: async () => url.endsWith('/revision') ? {revision: serverState.revision} : serverState};
        }
    });
    runInContext(source, context);
    runInContext('applyServerState(initialState)', context);
    return {
        document, events, requests, poll, pollInterval,
        setTime(value) { now = value; },
        setRemoteItem(name) { serverState = {...serverState, revision: serverState.revision+1, items: [{id: 'item', name}]}; },
        evaluate(code) { return runInContext(code, context); },
        async activity(name) {
            listeners.get(name)();
            await new Promise(resolve => setImmediate(resolve));
        }
    };
}

test('visible tabs poll only while active and refresh on return without signing out', async () => {
    const browser = browserFixture();
    assert.equal(browser.pollInterval, 10000);
    browser.setTime(10000);
    await browser.poll();
    assert.deepEqual(browser.requests, ['/api/revision']);
    browser.setTime(300000);
    await browser.poll();
    assert.equal(browser.requests.length, 1);

    browser.setRemoteItem('New stock');
    await browser.activity('pointerdown');
    assert.deepEqual(browser.requests.slice(1), ['/api/revision', '/api/state']);
    assert.equal(browser.evaluate('masterItemsData[0].name'), 'New stock');
    assert.equal(browser.evaluate('currentUser.id'), 'user');

    await browser.activity('visibilitychange');
    browser.setTime(310000);
    browser.document.hidden = true;
    await browser.poll();
    assert.equal(browser.requests.length, 3);
});

test('unsaved edits reuse the same downloaded revision and are preserved until resolved', async () => {
    const browser = browserFixture();
    browser.evaluate("masterItemsData[0].name = 'Unsaved local edit'");
    browser.setRemoteItem('Updated catalog');
    browser.setTime(10000);
    await browser.poll();
    assert.equal(browser.evaluate('masterItemsData[0].name'), 'Unsaved local edit');
    assert.equal(browser.evaluate('window.liveCatalogReference[0].name'), 'Updated catalog');
    browser.setTime(20000);
    await browser.poll();
    assert.deepEqual(browser.requests, ['/api/revision', '/api/state', '/api/revision']);
    assert.deepEqual(browser.events, ['catalog-refreshed']);

    browser.evaluate("masterItemsData[0].name = 'Original'");
    browser.setTime(30000);
    await browser.poll();
    assert.equal(browser.evaluate('masterItemsData[0].name'), 'Updated catalog');
    assert.deepEqual(browser.requests, ['/api/revision', '/api/state', '/api/revision', '/api/revision']);
});

test('reports skip timer and focus checks, then work screens catch up', async () => {
    const browser = browserFixture();
    for (const [index,view] of ['inventory:prices','inventory:history','operations:cuisine-issues'].entries()) {
        browser.setTime((index+1)*10000);
        browser.evaluate(`currentView = '${view}'`);
        await browser.poll();
        await browser.activity('visibilitychange');
    }
    assert.deepEqual(browser.requests, []);
    browser.setRemoteItem('Changed while viewing report');
    browser.evaluate("currentView = 'inventory:overview'; resumeSyncAfterReport('operations:cuisine-issues')");
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(browser.requests, ['/api/revision','/api/state']);
    assert.equal(browser.evaluate('masterItemsData[0].name'), 'Changed while viewing report');
});

test('opening a report during a revision check skips the workspace fetch', async () => {
    let finishRevision;
    const pendingRevision = new Promise(resolve => finishRevision = resolve);
    const browser = browserFixture({beforeFetch: url => url.endsWith('/revision') && pendingRevision});
    browser.setRemoteItem('New stock');
    browser.setTime(10000);
    const polling = browser.poll();
    browser.evaluate("currentView = 'inventory:prices'");
    finishRevision();
    await polling;
    assert.deepEqual(browser.requests, ['/api/revision']);
    assert.equal(browser.evaluate('masterItemsData[0].name'), 'Original');
});
