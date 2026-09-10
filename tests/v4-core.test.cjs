const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');
const { KesatriaBridgeServer } = require('../bridge/server');
const imp = p => import(pathToFileURL(path.resolve(__dirname, '..', p)).href);
const pause = ms => new Promise(r => setTimeout(r, ms));
const token = 'test-token-long-enough-for-tunnel';
async function server(t) {
    const s = new KesatriaBridgeServer({ port: 0, authToken: token, allowedOrigins: ['http://localhost:8000'] });
    await s.listen();
    t.after(() => { s.httpServer?.closeAllConnections(); s.close(); });
    return { s, base: 'http://127.0.0.1:' + s.httpServer.address().port };
}
test('bearer authentication, origin allowlist, preflight and request limits', async t => {
    const { s, base } = await server(t);
    const denied = await fetch(base + '/pair/code', { method: 'POST' }); assert.equal(denied.status, 401);
    const cors = await fetch(base + '/register', { method: 'OPTIONS', headers: { Origin: 'http://localhost:8000' } });
    assert.equal(cors.status, 204); assert.equal(cors.headers.get('access-control-allow-origin'), 'http://localhost:8000');
    assert.equal((await fetch(base + '/health', { headers: { Origin: 'https://untrusted.test' } })).status, 403);
    const big = await fetch(base + '/action', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: 'x'.repeat(1024 * 1024 + 1) }); assert.equal(big.status, 413);
    const health = await (await fetch(base + '/health')).json(); assert.ok(health.bridgeId); assert.equal(health.extension, undefined);
    s.authToken = ''; assert.equal(s.startTunnel().ok, false);
});
test('approval expires even before sweep and cancelled approval cannot revive execution', async () => {
    const { PermissionQueue } = await imp('src/core/permission-queue.js');
    const { ActionRegistry } = await imp('src/core/action-registry.js');
    const { ActionQueue } = await imp('src/core/action-queue.js');
    const pq = new PermissionQueue({ timeoutMs: 2000 }); let writes = 0;
    const reg = new ActionRegistry({ beforeExecute: async ({ execution }) => {
        const d = await pq.request({ actionId: 'write', signal: execution.signal, deadline: execution.deadline }); if (!d.granted) throw Error('denied');
    } });
    reg.register({ id: 'write', execute: () => writes++ });
    const q = new ActionQueue(reg, { defaultTimeout: 20 }); const pending = q.enqueue({ actionId: 'write' });
    await pause(5); const id = pq.listPending()[0].id;
    await assert.rejects(pending); assert.equal(pq.approve(id), false); await pause(10); assert.equal(writes, 0);
    const expired = pq.request({ actionId: 'write', deadline: Date.now() + 5 }); const expId = pq.listPending()[0].id;
    await pause(10); pq.approve(expId); assert.equal((await expired).status, 'expired'); pq.dispose();
});
test('permission revoked while approval is pending blocks the write', async () => {
    const { ActionRegistry } = await imp('src/core/action-registry.js'); let allowed = true, writes = 0;
    const reg = new ActionRegistry({ permissionResolver: () => allowed, beforeExecute: async () => { allowed = false; } });
    reg.register({ id: 'x', execute: () => writes++ }); await assert.rejects(reg.execute('x')); assert.equal(writes, 0);
});
test('poll handles all actions and approval concurrently, acknowledges, and recovers lost session', async t => {
    const { s, base } = await server(t); const { BridgeClient } = await imp('src/adapters/bridge-client.js');
    let resolve, got = [], eventReceived = false;
    const blocked = new Promise(r => resolve = r);
    const client = new BridgeClient({ getSettings: () => ({ sessionId: 's', bridgeUrlLocal: base, authToken: token, pollingInterval: 1000 }), onRequest: async r => { got.push(r.action); if (r.action === 'first') await blocked; }, onEvent: () => { eventReceived = true; } });
    t.after(() => client.stop()); client.schedule = () => {}; client.running = true; await client.register(); s.getSession('s').lastPollAt = Date.now();
    await s.submitAction({ sessionId: 's', action: 'first' }); await s.submitAction({ sessionId: 's', action: 'second' });
    s.addSessionEvent('s', { type: 'approval_decision', requestId: 'a', status: 'approved' });
    await client.poll(); await pause(60); assert.deepEqual(got, ['first', 'second']); assert.equal(eventReceived, true);
    assert.equal(s.getSession('s').events.filter(e => e.type === 'action_request').length, 1);
    resolve(); await pause(50); assert.equal(s.getSession('s').events.length, 0);
    s.sessions.clear(); await client.poll(); assert.ok(s.getSession('s'));
});
test('request id deduplication and response session binding', async t => {
    const { s } = await server(t); s.getSession('a', true).lastPollAt = Date.now();
    const first = await s.submitAction({ sessionId: 'a', action: 'write', requestId: 'same' }); assert.ok(first.ok);
    assert.ok((await s.submitAction({ sessionId: 'a', action: 'write', requestId: 'same' })).pending);
    assert.equal((await s.submitAction({ sessionId: 'a', action: 'different', requestId: 'same' })).ok, false);
    assert.equal(s.getSession('a').events.length, 1);
    assert.equal(s.handleExtensionResponse({ request_id: 'same', session_id: 'b', status: 'success' }).ok, false);
    assert.equal(s.handleExtensionResponse({ request_id: 'same', session_id: 'a', status: 'success' }).ok, true);
});
test('generation monitor excludes old replies, quiet events, and changed chat', async () => {
    const { GenerationMonitor } = await imp('src/adapters/generation-monitor.js');
    const bus = new EventEmitter(); let context = { chatId: 'c', chat: [{ mes: 'old', name: 'char' }] };
    const eventTypes = Object.fromEntries(['GENERATION_STARTED', 'GENERATION_ENDED', 'GENERATION_STOPPED', 'MESSAGE_RECEIVED'].map(x => [x, x]));
    const monitor = new GenerationMonitor({ getContext: () => context, eventSource: bus, eventTypes });
    const base = monitor.baseline();
    bus.emit('GENERATION_STARTED', 'quiet'); bus.emit('GENERATION_ENDED');
    await assert.rejects(monitor.wait(base, 'new', { timeoutMs: 40 }), /belum terverifikasi/);
    context.chat.push({ is_user: true, mes: 'new' }, { is_user: false, mes: 'fresh', name: 'char' });
    bus.emit('GENERATION_STARTED', 'normal'); bus.emit('GENERATION_ENDED'); monitor.lastEvent = Date.now() - 1000;
    const result = await monitor.wait(base, 'new'); assert.equal(result.reply.content, 'fresh'); assert.ok(result.verified);
    context = { ...context, chatId: 'other' }; await assert.rejects(monitor.wait(base, 'new'), /Chat berubah/); monitor.dispose();
});
test('generation stop never becomes successful completion', async () => {
    const { GenerationMonitor } = await imp('src/adapters/generation-monitor.js'); const bus = new EventEmitter(); const ctx = { chatId: 'c', chat: [] };
    const monitor = new GenerationMonitor({ getContext: () => ctx, eventSource: bus, eventTypes: { GENERATION_STARTED: 'start', GENERATION_ENDED: 'end', GENERATION_STOPPED: 'stop' } });
    const base = monitor.baseline(); bus.emit('start', 'normal'); ctx.chat.push({ is_user: true, mes: 'hello' }, { mes: 'partial' }); bus.emit('stop');
    await assert.rejects(monitor.wait(base, 'hello'), /dihentikan/); monitor.dispose();
});

test('failover checks bridge identity before sending token and does not bypass HTTP denial', async t => {
    const { BridgeClient } = await imp('src/adapters/bridge-client.js');
    const sent = []; let offline = false, denied = false;
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        sent.push({ url, token: options.headers?.Authorization });
        if (url.startsWith('http://local.test') && offline) throw new TypeError('offline');
        if (url.startsWith('http://local.test') && denied) return Response.json({ error: 'Unauthorized' }, { status: 401 });
        return Response.json({ ok: true, bridgeId: url.startsWith('http://local.test') ? 'one' : 'different' });
    });
    const client = new BridgeClient({ getSettings: () => ({ bridgeUrlLocal: 'http://local.test', bridgeUrlRemote: 'https://remote.test', authToken: token }) });
    await client.test(); offline = true;
    await assert.rejects(client.test(), /bridge berbeda/);
    assert.ok(sent.filter(s => s.url.startsWith('https://remote.test')).every(s => !s.token));
    sent.length = 0; offline = false; denied = true;
    await assert.rejects(client.test(), /Unauthorized/);
    assert.equal(sent.length, 1);
});

test('user takeover awaits the native group round and preserves an unsent user draft', async t => {
    const { SillyTavernAdapter } = await imp('src/adapters/sillytavern-adapter.js');
    const bus = new EventEmitter(); const textarea = { value: '', dispatchEvent() {} };
    const oldDocument = globalThis.document;
    globalThis.document = { getElementById: id => id === 'send_textarea' ? textarea : {} };
    t.after(() => { if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument; });
    let finish; const nativeRound = new Promise(resolve => finish = resolve);
    const context = { chatId: 'c', chat: [], generate: async () => {
        bus.emit('start', 'normal'); context.chat.push({ is_user: true, mes: textarea.value }); textarea.value = '';
        context.chat.push({ mes: 'first group member', name: 'A' }); bus.emit('end');
        await nativeRound;
        bus.emit('start', 'normal'); context.chat.push({ mes: 'last group member', name: 'B' }); bus.emit('end');
    } };
    const adapter = new SillyTavernAdapter({ getContext: () => context, eventSource: bus, eventTypes: { GENERATION_STARTED: 'start', GENERATION_ENDED: 'end' } });
    t.after(() => adapter.monitor.dispose());
    let complete = false;
    const pending = adapter.sendAsUser('hello').then(result => { complete = true; return result; });
    adapter.monitor.lastEvent = Date.now() - 1000;
    await pause(15); assert.equal(complete, false);
    finish(); await pause(1); adapter.monitor.lastEvent = Date.now() - 1000;
    const result = await pending;
    assert.equal(result.reply.content, 'last group member'); assert.equal(result.replies.length, 2);
    textarea.value = 'draft from user';
    await assert.rejects(adapter.sendAsUser('overwrite'), /draf/); assert.equal(textarea.value, 'draft from user');
    textarea.value = '';
    await assert.rejects(adapter.sendAsUser('/run unsafe'), /Slash command/);
});

test('a lost response to a billable provider test is not replayed through another endpoint', async t => {
    const { BridgeClient } = await imp('src/adapters/bridge-client.js'); const urls = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        urls.push(url);
        if (options.method === 'POST') throw new TypeError('response lost after acceptance');
        return Response.json({ ok: true, bridgeId: 'same-bridge' });
    });
    const client = new BridgeClient({ getSettings: () => ({ bridgeUrlLocal: 'http://local.test', bridgeUrlRemote: 'https://remote.test', authToken: token }) });
    await assert.rejects(client.fetchJson('/v4/providers/test', { method: 'POST', body: '{"id":"profile"}' }), /belum dapat dipastikan/);
    assert.equal(urls.filter(url => url.includes('/v4/providers/test')).length, 1);
    assert.ok(urls.every(url => !url.includes('remote.test')));
});
