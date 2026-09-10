// Structural + functional integration test (no SillyTavern runtime available)
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path').resolve(__dirname, '..');

const results = [];
function check(name, ok, detail = '') { results.push({ name, ok, detail }); }

const index = fs.readFileSync(path + '/index.js', 'utf8');
check('import PermissionQueue', index.includes("import { PermissionQueue } from './src/core/permission-queue.js'"));
check('import AuditLog', index.includes("import { AuditLog } from './src/core/audit-log.js'"));
check('approvalGate wired to registry', index.includes('beforeExecute: ({ action, payload, source, execution }) => approvalGate(action, payload, source, execution)'));
check('auditLog instantiated', index.includes('new AuditLog({'));
check('permissionQueue instantiated', index.includes('new PermissionQueue({'));
check('renderApprovals exists', index.includes('function renderApprovals'));
check('renderAudit exists', index.includes('function renderAudit'));
check('renderScopes exists', index.includes('function renderScopes'));
check('approve handler', index.includes('data-kesatria-approve'));
check('reject handler', index.includes('data-kesatria-reject'));
check('renderApprovals called in init', /renderApprovals\(\);\s*\r?\n\s*renderAudit\(\);\s*\r?\n\s*renderScopes\(\);/.test(index));
check('actionScopes default', index.includes('actionScopes: {}'));
check('character.write default false', index.includes("'character.write': false"));

const html = fs.readFileSync(path + '/html/settings.html', 'utf8');
check('approvals tab nav', html.includes('data-kesatria-tab="approvals"'));
check('approvals page section', html.includes('data-kesatria-page="approvals"'));
check('approvals list container', html.includes('id="kesatria-approvals-list"'));
check('scope list container', html.includes('id="kesatria-scope-list"'));
check('audit list container', html.includes('id="kesatria-audit-list"'));
check('badge element', html.includes('id="kesatria-approvals-badge"'));

const reg = fs.readFileSync(path + '/src/core/action-registry.js', 'utf8');
check('registry beforeExecute hook', reg.includes('if (this.beforeExecute)'));
check('registry accepts beforeExecute', reg.includes('beforeExecute } = {})'));

const highRisk = [...index.matchAll(/id: '([a-z._]+)'[\s\S]{0,600}?risk: 'high'/g)].map(m => m[1]);
check('high-risk actions found', highRisk.length >= 4, highRisk.join(', '));

const css = fs.readFileSync(path + '/style.css', 'utf8');
check('CSS approval-card', css.includes('.kesatria-approval-card'));
check('CSS scope-row', css.includes('.kesatria-scope-row'));
check('CSS badge', css.includes('.kesatria-approvals-badge'));

for (const f of ['index.js', 'src/core/permission-queue.js', 'src/core/audit-log.js', 'src/core/action-registry.js', 'src/adapters/sillytavern-adapter.js', 'src/agent/runner.js']) {
    try {
        execSync('node --check "' + path + '/' + f + '"', { stdio: 'pipe' });
        check('syntax ' + f, true);
    } catch (e) {
        check('syntax ' + f, false, (e.stderr || '').toString().slice(0, 200));
    }
}

// Functional test of PermissionQueue + AuditLog logic in a sandbox
const pq = fs.readFileSync(path + '/src/core/permission-queue.js', 'utf8').replace('export class', 'class');
const audit = fs.readFileSync(path + '/src/core/audit-log.js', 'utf8').replace('export class', 'class');
const sandbox = new Function(pq + '\n' + audit + '\nreturn { PermissionQueue, AuditLog };')();
const { PermissionQueue, AuditLog } = sandbox;

(async () => {
    const entries = [];
    const log = new AuditLog({ load: () => [], save: e => { entries.length = 0; entries.push(...e); } });
    const pqi = new PermissionQueue({ auditLog: log, timeoutMs: 100 });

    check('PQ: empty snapshot', pqi.snapshot().pendingCount === 0);

    check('PQ: scope allow', pqi.evaluateScope('a', { a: 'always-allow' }) === 'allow');
    check('PQ: scope deny', pqi.evaluateScope('a', { a: 'never' }) === 'deny');
    check('PQ: scope ask', pqi.evaluateScope('a', { a: 'ask-every-time' }) === 'ask');
    check('PQ: scope none', pqi.evaluateScope('a', {}) === null);

    const p1 = pqi.request({ actionId: 'test.a', title: 'Test A' });
    check('PQ: pending after request', pqi.snapshot().pendingCount === 1);
    setTimeout(() => pqi.approve(pqi.listPending()[0].id, 'tester'), 10);
    const d1 = await p1;
    check('PQ: approve resolves granted', d1.granted === true && d1.status === 'approved');
    check('PQ: pending cleared after decide', pqi.snapshot().pendingCount === 0);

    const p2 = pqi.request({ actionId: 'test.b' });
    setTimeout(() => pqi.reject(pqi.listPending()[0].id), 10);
    const d2 = await p2;
    check('PQ: reject resolves denied', d2.granted === false && d2.status === 'rejected');

    const p3 = pqi.request({ actionId: 'test.c' });
    setTimeout(() => pqi.decide(pqi.listPending()[0].id, 'expired', 'timeout'), 10);
    const d3 = await p3;
    check('PQ: expired resolves denied', d3.granted === false && d3.status === 'expired');

    const all = log.list({ limit: 50 });
    check('Audit: has entries', all.length >= 5, 'count=' + all.length);
    check('Audit: requested entry', all.some(e => e.type === 'permission.requested' && e.actionId === 'test.a'));
    check('Audit: approved entry', all.some(e => e.type === 'permission.approved'));
    check('Audit: rejected entry', all.some(e => e.type === 'permission.rejected'));
    check('Audit: expired entry', all.some(e => e.type === 'permission.expired'));
    log.clear();
    check('Audit: clear works', log.list().length === 0);
    pqi.dispose();

    const failed = results.filter(r => !r.ok);
    console.log('=== INTEGRATION TEST: ' + (results.length - failed.length) + '/' + results.length + ' passed ===');
    failed.forEach(f => console.log('FAIL: ' + f.name + ' ' + f.detail));
    process.exit(failed.length ? 1 : 0);
})();
