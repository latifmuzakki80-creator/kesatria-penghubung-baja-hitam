'use strict';
/* E2E test Fase 5 — bridge HTTP flow tanpa SillyTavern */
const { KesatriaBridgeServer } = require('../bridge/server');
const server = new KesatriaBridgeServer({ port: 0, authToken: 'e2e-local-test-only' });
let BASE;
const results = [];
function check(name, ok, detail = '') { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); }

async function api(path, opts = {}) {
    const res = await fetch(BASE + path, { headers: { 'Content-Type': 'application/json', Authorization: 'Bearer e2e-local-test-only' }, ...opts });
    return { status: res.status, body: await res.json() };
}

(async () => {
    await server.listen();
    BASE = 'http://127.0.0.1:' + server.httpServer.address().port;
    // 1. health
    let r = await api('/health');
    check('health', r.status === 200 && r.body.ok && r.body.protocol === 'kesatria/4', `sessions=${r.body.sessions} pending=${r.body.approvalsPending}`);

    // 2. register session (simulasi extension)
    r = await api('/register?session=test-session-1', { method: 'POST', body: JSON.stringify({ protocol: 'kesatria/4', client: 'e2e-test', mode: 'hybrid', capabilities: ['chat.send_as_character'] }) });
    check('register', r.status === 200 && r.body.ok, r.body.sessionId || r.body.error);

    // 3. push approval (simulasi extension forward)
    r = await api('/approval/request', { method: 'POST', body: JSON.stringify({ session_id: 'test-session-1', actionId: 'chat.send_as_character', title: 'Send as Character', reason: 'e2e test', source: 'remote' }) });
    const approvalId = r.body.requestId;
    check('approval/request', r.status === 200 && r.body.ok && r.body.status === 'pending', approvalId);

    // 4. list
    r = await api('/approval/list');
    check('approval/list', r.status === 200 && r.body.approvals.length === 1, r.body.approvals.map(a => a.actionId).join(','));

    // 5. decide (simulasi CLI approve)
    r = await api('/approval/decide', { method: 'POST', body: JSON.stringify({ requestId: approvalId, decision: 'approved', decidedBy: 'e2e-cli' }) });
    check('approval/decide', r.status === 200 && r.body.ok && r.body.status === 'approved', r.body.status || r.body.error);

    // 6. double decide harus gagal
    r = await api('/approval/decide', { method: 'POST', body: JSON.stringify({ requestId: approvalId, decision: 'approved' }) });
    check('double-decide rejected', r.status === 409 && !r.body.ok, r.body.error);

    // 7. extension poll → dapat event approval_decision
    r = await api('/poll?session_id=test-session-1');
    const evt = (r.body.events || []).find(e => e.type === 'approval_decision');
    check('poll delivers decision event', Boolean(evt) && evt.status === 'approved' && evt.decidedBy === 'e2e-cli', evt ? `${evt.status} by ${evt.decidedBy}` : 'no event');

    // 8. action request → poll → response (simulasi remote action round-trip)
    const actionPromise = api('/action', { method: 'POST', body: JSON.stringify({ action: 'system.status', payload: {}, wait: true, waitTimeoutMs: 8000 }) });
    await new Promise(res => setTimeout(res, 300));
    r = await api('/poll?session_id=test-session-1');
    const actionEvt = (r.body.events || []).find(e => e.type === 'action_request');
    check('action queued + polled', Boolean(actionEvt) && actionEvt.request.action === 'system.status', actionEvt ? actionEvt.request.request_id : 'no action event');
    if (actionEvt) {
        await api('/response', { method: 'POST', body: JSON.stringify({ request_id: actionEvt.request.request_id, session_id: 'test-session-1', status: 'success', data: { ok: 1 } }) });
    }
    const actionResult = await actionPromise;
    check('action wait resolves via /response', actionResult.body.ok && actionResult.body.response?.data?.ok === 1, JSON.stringify(actionResult.body.response?.data || actionResult.body.error));

    // 9. pair code flow
    r = await api('/pair/code', { method: 'POST' });
    check('pair/code', r.status === 200 && /^[A-Z0-9]{6}$/.test(r.body.code), r.body.code);

    const failed = results.filter(x => !x.ok);
    console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
    server.close();
    process.exit(failed.length ? 1 : 0);
})().catch(err => { console.error('E2E FAILED:', err); server.close(); process.exit(1); });
