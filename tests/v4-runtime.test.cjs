const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');
const { Providers } = require('../bridge/runtime/providers');
const { Jobs } = require('../bridge/runtime/jobs');
const { Improvement, checkedPath } = require('../bridge/runtime/improvement');
const { KesatriaTelegramBot } = require('../bridge/telegram-bot');
const { KesatriaBridgeServer } = require('../bridge/server');
const { attachRuntime } = require('../bridge/runtime/api');
function temp(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'k4-test-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }
const wait = ms => new Promise(r => setTimeout(r, ms));
test('provider roles, key redaction, edit retains key, and test invokes generation', async t => {
    let call; const dir = temp(t);
    const providers = new Providers({ file: path.join(dir, 'providers.json'), fetchImpl: async (url, options) => { call = { url, options }; return { ok: true, json: async () => ({ choices: [{ message: { content: 'OK' } }] }) }; } });
    const { id } = providers.save({ name: 'Test', type: 'openai-compat', baseUrl: 'https://example.test/v1', apiKey: 'private-key', defaultModel: 'model' });
    providers.role('telegram', id); assert.ok(!JSON.stringify(providers.list()).includes('private-key'));
    providers.save({ ...providers.list().profiles[0], apiKey: '' });
    assert.throws(() => providers.save({ ...providers.list().profiles[0], baseUrl: 'https://other.test/v1', apiKey: '' }), /Tujuan provider berubah/);
    assert.ok((await providers.test(id)).ok); assert.equal(call.options.headers.Authorization, 'Bearer private-key');
    assert.equal(JSON.parse(call.options.body).model, 'model');
    assert.throws(() => providers.save({ name: 'Hermes', type: 'hermes-bridge' }));
    providers.remove(id); assert.equal(providers.list().roles.telegram, undefined);
});
test('job verifies character reply before requesting generated report', async t => {
    const dir = temp(t), calls = []; let historyPayload, modelContext;
    const bridge = { sessions: new Map([['s', {}]]), isSessionActive: () => true, addSessionEvent() {}, submitAction: async req => {
        calls.push(req.action);
        if (req.action === 'chat.history') historyPayload = req.payload;
        const data = req.action === 'character.info' ? { chat: { id: 'c' }, user: { name: 'Abi' }, character: { name: 'Char' } } : req.action === 'chat.history' ? { messages: ['newest', 'previous'] } : { verified: true, reply: { content: 'Jawaban final', name: 'Char' } };
        return { ok: true, response: { status: 'success', data } };
    } };
    const providers = { chat: async req => { calls.push(req.role); if (req.role === 'controller') modelContext = JSON.parse(req.messages[1].content); return req.role === 'controller' ? 'Pesan user' : 'Laporan'; } };
    const jobs = new Jobs({ file: path.join(dir, 'jobs.json'), bridge, providers });
    const finished = new Promise(r => jobs.once('finished', r)); jobs.create({ sessionId: 's', instruction: 'lanjut' });
    const job = await finished; assert.equal(job.status, 'done'); assert.equal(job.report, 'Laporan');
    assert.deepEqual(calls, ['character.info', 'chat.history', 'controller', 'chat.send_as_user', 'telegram']);
    assert.equal(jobs.store.data.notifications[0].state, 'pending');
    assert.equal(historyPayload.newestFirst, true); assert.deepEqual(modelContext.history, ['previous', 'newest']);
});
test('unverified RP fails without calling reporter or retrying a side effect', async t => {
    const dir = temp(t); let reports = 0, sends = 0;
    const bridge = { sessions: new Map([['s', {}]]), isSessionActive: () => true, submitAction: async req => { if (req.action === 'chat.send_as_user') sends++; return { ok: true, response: { status: 'success', data: req.action === 'character.info' ? { chat: { id: 'c' } } : { reply: { content: 'old' } } } }; } };
    const jobs = new Jobs({ file: path.join(dir, 'jobs.json'), bridge, providers: { chat: async () => { reports++; return 'report'; } } });
    const end = new Promise(r => jobs.once('finished', r)); jobs.create({ sessionId: 's', instruction: 'hello', kind: 'send' });
    assert.equal((await end).status, 'error'); assert.equal(sends, 1); assert.equal(reports, 0);
});
test('restart marks unfinished jobs interrupted instead of replaying writes', t => {
    const dir = temp(t), file = path.join(dir, 'jobs.json'); fs.writeFileSync(file, JSON.stringify({ jobs: [{ id: 'x', status: 'running' }], notifications: [] }));
    const jobs = new Jobs({ file, bridge: {}, providers: {} }); assert.equal(jobs.list()[0].status, 'interrupted'); assert.equal(jobs.running.size, 0);
});
test('Telegram enforces private user identity even for paired chat IDs', async () => {
    let approvals = 0; const bot = new KesatriaTelegramBot({ bridge: { decideApproval: () => approvals++ } }); let answer;
    bot.authorizedChats.add('42'); bot.bindings['42'] = { userId: 42, sessionId: 's' }; bot.api = async (_, args) => answer = args;
    await bot.onCallback({ id: 'q', from: { id: 99 }, message: { chat: { id: 42, type: 'private' } }, data: 'a:yes:request' });
    assert.equal(approvals, 0); assert.equal(answer.text, 'Akses ditolak');
    await bot.onMessage({ from: { id: 42 }, chat: { id: -1, type: 'group' }, text: '/start CODE' }); assert.equal(approvals, 0);
});
test('Telegram escapes model output and splitting keeps formatted messages bounded', async () => {
    const bot = new KesatriaTelegramBot({ bridge: {} }); const messages = []; bot.api = async (_, p) => messages.push(p);
    await bot.say('42', '&'.repeat(2000) + '<script>😀'.repeat(300)); assert.ok(messages.length > 1);
    for (const m of messages) { assert.ok(!m.text.includes('<script>')); assert.ok(m.text.length < 4096); }
});
test('self-improvement prevents traversal and symlink escape', t => {
    const dir = temp(t); assert.throws(() => checkedPath(dir, '../secret')); assert.throws(() => checkedPath(dir, '/tmp/secret'));
    fs.symlinkSync(os.tmpdir(), path.join(dir, 'out')); assert.throws(() => checkedPath(dir, 'out/secret'));
});
test('self-improvement requires tested exact patch and creates reversible backup', async t => {
    const dir = temp(t), root = path.join(dir, 'repo'); fs.mkdirSync(root); fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'a.js'), 'export const a = 1;\n');
    execFileSync('git', ['init', '-q'], { cwd: root }); execFileSync('git', ['add', '.'], { cwd: root });
    let calls = 0;
    const providers = { chat: async () => ++calls === 1 ? '{"paths":["src/a.js"]}' : JSON.stringify({ summary: 'Update', changes: [{ path: 'src/a.js', content: 'export const a = 2;\n' }] }) };
    const worker = new Improvement({ file: path.join(dir, 'state.json'), root, backupDir: path.join(dir, 'backups'), providers, runTests: async () => ({ ok: true, output: 'trusted test pass' }) });
    const p = worker.create({ instruction: 'change value' });
    while (worker.active.size) await wait(10);
    assert.equal(p.status, 'ready'); assert.throws(() => worker.apply({ id: p.id, patchHash: 'wrong', actor: 'test' }));
    fs.writeFileSync(path.join(root, 'src/a.js'), 'export const a = 99;\n');
    assert.throws(() => worker.apply({ id: p.id, patchHash: p.patchHash, actor: 'test' }), /sumber berubah/);
    fs.writeFileSync(path.join(root, 'src/a.js'), 'export const a = 1;\n');
    worker.apply({ id: p.id, patchHash: p.patchHash, actor: 'test' }); assert.equal(fs.readFileSync(path.join(root, 'src/a.js'), 'utf8'), 'export const a = 2;\n');
    assert.ok(fs.existsSync(path.join(dir, 'backups', p.id, 'snapshot.json')));
    fs.writeFileSync(path.join(root, 'src/a.js'), 'export const a = 3;\n');
    assert.throws(() => worker.rollback({ id: p.id, actor: 'test' }), /perubahan lain/);
    fs.writeFileSync(path.join(root, 'src/a.js'), 'export const a = 2;\n');
    worker.rollback({ id: p.id, actor: 'test' }); assert.equal(fs.readFileSync(path.join(root, 'src/a.js'), 'utf8'), 'export const a = 1;\n');
    assert.equal(worker.store.data.notifications[0].state, 'pending');
});

test('failed sandbox blocks Apply and does not change source files', async t => {
    const dir = temp(t), root = path.join(dir, 'repo'); fs.mkdirSync(root); fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/a.js'), 'const a = 1;\n');
    execFileSync('git', ['init', '-q'], { cwd: root }); execFileSync('git', ['add', '.'], { cwd: root });
    let calls = 0;
    const worker = new Improvement({ file: path.join(dir, 'state.json'), root, backupDir: path.join(dir, 'backups'), providers: { chat: async () => ++calls === 1 ? '{"paths":["src/a.js"]}' : '{"changes":[{"path":"src/a.js","content":"const a = 2;"}]}' }, runTests: async () => ({ ok: false, output: 'sandbox unavailable' }) });
    const p = worker.create({ instruction: 'change' }); while (worker.active.size) await wait(10);
    assert.equal(p.status, 'blocked'); assert.throws(() => worker.apply({ id: p.id, patchHash: p.patchHash }));
    assert.equal(fs.readFileSync(path.join(root, 'src/a.js'), 'utf8'), 'const a = 1;\n');
});

test('Telegram completion outbox respects session, initiator, and prior delivery', async () => {
    const makeStore = (key, item) => ({ data: { [key]: [item], notifications: [{ id: item.id, state: 'pending', sessionId: 's', actor: 'telegram:42' }] }, save() {} });
    const jobs = { store: makeStore('jobs', { id: 'j', status: 'done', report: 'verified report' }) };
    const improvement = { store: makeStore('proposals', { id: 'p', status: 'blocked', error: 'sandbox failed' }) };
    const bot = new KesatriaTelegramBot({ bridge: { runtime: { jobs, improvement } } }); const recipients = [];
    for (const [id, sessionId] of [['42', 's'], ['43', 's'], ['44', 'other']]) { bot.authorizedChats.add(id); bot.bindings[id] = { userId: id, sessionId }; }
    bot.say = async (id, text) => recipients.push({ id, text });
    await bot.flushNotifications(); await bot.flushNotifications();
    assert.equal(recipients.length, 2); assert.ok(recipients.every(r => r.id === '42'));
    assert.match(recipients[1].text, /sandbox failed/);
});

test('CLI flags do not consume following options and wait timeout is honored', () => {
    const { parseArgs } = require('../bridge/start');
    assert.deepEqual(parseArgs(['--list', '--all']), { _: [], list: true, all: true });
    const args = parseArgs(['--action', 'system.status', '--wait', '--wait-timeout', '2500', '--session', 's']);
    assert.equal(args.action, 'system.status'); assert.equal(args.waitTimeoutMs, 2500); assert.equal(args.session, 's');
    assert.throws(() => parseArgs(['--approve', '--status']));
});
test('missing or corrupt persisted state is never silently overwritten', t => {
    const { Store } = require('../bridge/runtime/store'); const dir = temp(t), file = path.join(dir, 'state.json'); fs.writeFileSync(file, '{broken');
    assert.throws(() => new Store(file, {}), /tidak dapat dibaca/); assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
});

test('runtime HTTP routes require auth, redact keys, enforce methods and bind the dashboard actor', async t => {
    const dir = temp(t), token = 'runtime-test-only-token';
    const bridge = new KesatriaBridgeServer({ port: 0, authToken: token });
    attachRuntime(bridge, { dataDir: dir, projectRoot: path.resolve(__dirname, '..'), backupDir: path.join(dir, 'backups') });
    await bridge.listen();
    t.after(() => { bridge.httpServer?.closeAllConnections(); bridge.close(); });
    const base = 'http://127.0.0.1:' + bridge.httpServer.address().port;
    const post = async (url, data) => (await fetch(base + url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(data) })).json();
    assert.equal((await fetch(base + '/v4/providers')).status, 401);
    const saved = await post('/v4/providers/save', { name: 'Test', type: 'openai-compat', baseUrl: 'https://fixture.invalid/v1', apiKey: 'never-return-this-key', defaultModel: 'fixture' });
    const profiles = await (await fetch(base + '/v4/providers', { headers: { Authorization: `Bearer ${token}` } })).json();
    assert.equal(profiles.profiles[0].id, saved.id); assert.ok(!JSON.stringify(profiles).includes('never-return-this-key'));
    assert.equal((await fetch(base + '/v4/improvement/apply', { headers: { Authorization: `Bearer ${token}` } })).status, 405);
    bridge.getSession('s', true).lastPollAt = Date.now();
    bridge.submitAction = async () => ({ ok: true, response: { status: 'success', data: { chat: { id: 'c' } } } });
    bridge.runtime.providers.chat = async () => 'fixture answer';
    const job = await post('/v4/jobs/start', { sessionId: 's', instruction: 'hello', kind: 'assistant', actor: 'spoofed' });
    assert.equal(job.job.actor, 'dashboard'); assert.equal(job.job.sessionId, 's');
});

test('Telegram session buttons remain bound to their original target across refreshed menus', async () => {
    const sessions = new Map([['one', { info: { character: 'A' } }], ['two', { info: { character: 'B' } }]]);
    const bot = new KesatriaTelegramBot({ bridge: { sessions, isSessionActive: s => Boolean(s), runtime: {} } });
    bot.authorizedChats.add('42'); bot.bindings['42'] = { userId: 42, sessionId: 'one' };
    const menus = []; bot.say = async (_id, _text, keyboard) => menus.push(keyboard); bot.api = async () => {};
    await bot.show('42', 'session'); const oldChoice = menus[0][1][0].callback_data;
    sessions.delete('one'); sessions.set('one', { info: { character: 'A' } });
    await bot.show('42', 'session');
    bot.show = async () => {};
    await bot.onCallback({ id: 'q', from: { id: 42 }, message: { chat: { id: 42, type: 'private' } }, data: oldChoice });
    assert.equal(bot.bindings['42'].sessionId, 'two');
});

test('Telegram long approvals provide the complete payload before presenting the decision', async () => {
    const approval = { id: 'a', sessionId: 's', actionId: 'write', payload: { content: 'x'.repeat(5000) }, expiresAt: Date.now() + 60000 };
    const bot = new KesatriaTelegramBot({ bridge: { approvals: new Map([['a', approval]]) } });
    bot.authorizedChats.add('42'); bot.bindings['42'] = { userId: 42, sessionId: 's' };
    const menus = []; let document;
    bot.say = async (_id, _text, keyboard) => menus.push(keyboard); bot.api = async () => {};
    bot.sendTextDocument = async (_id, _filename, content) => document = JSON.parse(content);
    await bot.notifyApproval(approval);
    assert.equal(menus[0][0][0].callback_data, 'a:details:a');
    await bot.onCallback({ id: 'q', from: { id: 42 }, message: { chat: { id: 42, type: 'private' } }, data: 'a:details:a' });
    assert.equal(document.payload.content.length, 5000); assert.equal(menus[1][0][0].callback_data, 'a:yes:a');
});
