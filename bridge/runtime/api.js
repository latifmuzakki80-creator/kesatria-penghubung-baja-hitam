'use strict';
const path = require('path');
const { Providers } = require('./providers');
const { Jobs } = require('./jobs');
const { Improvement } = require('./improvement');
function attachRuntime(bridge, { dataDir, projectRoot, backupDir }) {
    const providers = new Providers({ file: path.join(dataDir, 'providers.json'), bridge });
    const jobs = new Jobs({ file: path.join(dataDir, 'jobs.json'), bridge, providers });
    const improvement = new Improvement({ file: path.join(dataDir, 'improvement.json'), root: projectRoot, backupDir, providers });
    bridge.runtime = { providers, jobs, improvement };
    bridge.apiHandler = async (req, res, pathname, body) => {
        if (!pathname.startsWith('/v4/')) return false;
        const send = data => { bridge.sendJson(res, 200, { ok: true, ...data }); return true; };
        const url = new URL(req.url, 'http://bridge');
        const read = req.method === 'GET';
        if (read && pathname === '/v4/status') return send({ extension: bridge.sessionSummary(), tunnel: bridge.tunnelStatus(), bot: bridge.bot?.botInfo?.username || null, pairedUsers: bridge.bot?.authorizedChats.size || 0 });
        if (read && pathname === '/v4/providers') return send(providers.list());
        if (read && pathname === '/v4/jobs') return send({ jobs: jobs.list(url.searchParams.get('sessionId')) });
        if (read && pathname === '/v4/improvement') return send({ proposals: improvement.list() });
        if (req.method !== 'POST') { bridge.sendJson(res, 405, { ok: false, error: 'Method not allowed' }); return true; }
        if (pathname === '/v4/providers/save') return send(providers.save(body));
        if (pathname === '/v4/providers/remove') { providers.remove(body.id); return send({}); }
        if (pathname === '/v4/providers/role') { providers.role(body.role, body.id); return send({}); }
        if (pathname === '/v4/providers/test') return send(await providers.test(body.id, body.sessionId));
        if (pathname === '/v4/jobs/start') return send({ job: jobs.create({ ...body, actor: 'dashboard' }) });
        if (pathname === '/v4/jobs/cancel') return send({ cancelled: jobs.cancel(body.id) });
        if (pathname === '/v4/improvement/start') return send({ proposal: improvement.create({ ...body, actor: 'dashboard' }) });
        if (pathname === '/v4/improvement/cancel') { improvement.cancel(body.id); return send({}); }
        if (pathname === '/v4/improvement/apply' || pathname === '/v4/improvement/rollback') {
            if (jobs.running.size) throw new Error('Hentikan pekerjaan roleplay sebelum mengubah extension');
            return send({ proposal: pathname.endsWith('/apply') ? improvement.apply({ ...body, actor: 'dashboard' }) : improvement.rollback({ ...body, actor: 'dashboard' }) });
        }
        bridge.sendJson(res, 404, { ok: false, error: 'Unknown runtime endpoint' }); return true;
    };
    return bridge.runtime;
}
module.exports = { attachRuntime };
