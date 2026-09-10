'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync, spawn } = require('child_process');
const { EventEmitter } = require('events');
const { Store } = require('./store');
const hash = text => crypto.createHash('sha256').update(text).digest('hex');
const writable = name => /^(src\/|bridge\/runtime\/|html\/|index\.js$|style\.css$)/.test(name) && /\.(js|css|html)$/.test(name);
function checkedPath(root, name) {
    if (typeof name !== 'string' || name.includes('\\') || name.split('/').some(x => !x || x === '.' || x === '..') || path.isAbsolute(name)) throw new Error('Path patch invalid');
    const full = path.resolve(root, name);
    let current = root;
    for (const part of name.split('/')) {
        current = path.join(current, part);
        if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) throw new Error('Symlink tidak boleh ditulis');
    }
    if (!full.startsWith(path.resolve(root) + path.sep)) throw new Error('Path di luar proyek');
    return full;
}
class Improvement extends EventEmitter {
    constructor({ file, root, backupDir, providers, runTests }) {
        super();
        this.root = fs.realpathSync(root); this.backupDir = path.resolve(backupDir); this.providers = providers;
        if (this.backupDir === this.root || this.backupDir.startsWith(this.root + path.sep)) throw new Error('Backup harus di luar folder extension');
        this.store = new Store(file, { proposals: [], notifications: [] });
        this.store.data.notifications ||= [];
        this.active = new Map(); this.runTests = runTests || ((dir, signal) => this.dockerTests(dir, signal));
        for (const p of this.store.data.proposals) if (['planning', 'applying'].includes(p.status)) { p.status = 'interrupted'; p.error = 'Restart; tinjau backup dan perubahan sebelum melanjutkan'; }
        this.store.save();
    }
    list() { return this.store.data.proposals.slice(0, 30); }
    update(p, data) { Object.assign(p, data, { updatedAt: Date.now() }); this.store.save(); }
    files() {
        const names = execFileSync('git', ['ls-files', '-z'], { cwd: this.root, encoding: 'utf8', maxBuffer: 1024 * 1024 }).split('\0').filter(Boolean);
        return names.filter(n => writable(n) || /^bridge\/(server|start|telegram-bot)\.js$/.test(n) || /^tests\/v4-.*\.test\.cjs$/.test(n) || ['package.json', 'bridge/package.json', 'tests/package.json', 'src/package.json'].includes(n));
    }
    create({ instruction, providerId, sessionId, actor = 'dashboard' }) {
        if (!String(instruction || '').trim()) throw new Error('Tujuan perbaikan wajib diisi');
        if (this.active.size) throw new Error('Masih ada pekerjaan self-improvement aktif');
        const p = { id: crypto.randomUUID(), instruction: String(instruction).slice(0, 4000), actor, sessionId, providerId, status: 'planning', createdAt: Date.now(), expiresAt: Date.now() + 3600000 };
        this.store.data.proposals.unshift(p); this.store.data.proposals = this.store.data.proposals.slice(0, 50);
        const controller = new AbortController(); this.active.set(p.id, controller); this.store.save();
        void this.propose(p, controller.signal)
            .catch(error => this.update(p, { status: controller.signal.aborted ? 'cancelled' : 'error', error: error.message }))
            .finally(() => {
                this.active.delete(p.id);
                this.store.data.notifications.push({ id: p.id, sessionId: p.sessionId, actor: p.actor, state: 'pending', at: Date.now() });
                this.store.data.notifications = this.store.data.notifications.slice(-200);
                this.store.save(); this.emit('finished', p);
            });
        return p;
    }
    cancel(id) { this.active.get(id)?.abort(); const p = this.store.data.proposals.find(x => x.id === id); if (p && ['ready', 'planning', 'blocked'].includes(p.status)) this.update(p, { status: 'cancelled' }); }
    async propose(p, signal) {
        const names = this.files().filter(writable);
        const selected = await this.providers.chat({ role: 'improvement', providerId: p.providerId, sessionId: p.sessionId, signal, messages: [
            { role: 'system', content: 'Select at most 5 relevant paths from this list to inspect. Return JSON {"paths":[]}. Do not invent paths.' },
            { role: 'user', content: JSON.stringify({ goal: p.instruction, files: names }) },
        ] });
        const selection = this.parse(selected).paths;
        if (!Array.isArray(selection) || selection.length > 5 || !selection.length || selection.some(n => !names.includes(n))) throw new Error('Pemilihan file model invalid');
        const sources = selection.map(name => ({ path: name, content: fs.readFileSync(checkedPath(this.root, name), 'utf8') }));
        if (JSON.stringify(sources).length > 140000) throw new Error('Konteks terlalu besar; pecah tujuan perbaikan');
        this.update(p, { stage: 'Menyusun patch', inspected: selection });
        const response = await this.providers.chat({ role: 'improvement', providerId: p.providerId, sessionId: p.sessionId, signal, messages: [
            { role: 'system', content: 'Propose a minimal code improvement. Return JSON {"summary":"...","changes":[{"path":"existing inspected path","content":"complete replacement file"}]}. Only change inspected paths. No credentials, shell commands, or claims that tests ran. Human approval is required.' },
            { role: 'user', content: JSON.stringify({ goal: p.instruction, sources }) },
        ] });
        signal.throwIfAborted();
        const proposed = this.parse(response);
        if (!Array.isArray(proposed.changes) || !proposed.changes.length || proposed.changes.length > 5) throw new Error('Patch model tidak valid');
        const seen = new Set();
        p.changes = proposed.changes.map(change => {
            if (seen.has(change.path) || !selection.includes(change.path) || !writable(change.path) || typeof change.content !== 'string' || change.content.length > 250000) throw new Error('Perubahan di luar file yang ditinjau');
            seen.add(change.path);
            const before = sources.find(s => s.path === change.path).content;
            if (before === change.content) throw new Error('Patch tidak mengubah file');
            return { path: change.path, beforeHash: hash(before), before, content: change.content };
        });
        p.summary = String(proposed.summary || '').slice(0, 4000);
        p.patchHash = hash(JSON.stringify(p.changes));
        const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kesatria-review-'));
        try {
            fs.chmodSync(workspace, 0o755);
            for (const name of this.files()) {
                const src = checkedPath(this.root, name), dest = checkedPath(workspace, name);
                fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(src, dest);
            }
            for (const change of p.changes) {
                const dest = checkedPath(workspace, change.path); fs.writeFileSync(dest, change.content);
                if (change.path.endsWith('.js')) execFileSync(process.execPath, ['--check', dest], { timeout: 15000, stdio: 'pipe', env: { PATH: process.env.PATH } });
            }
            signal.throwIfAborted();
            const tests = await this.runTests(workspace, signal);
            signal.throwIfAborted();
            this.update(p, { status: tests.ok ? 'ready' : 'blocked', stage: 'Menunggu review', tests });
        } finally { fs.rmSync(workspace, { recursive: true, force: true }); }
    }
    parse(text) {
        return JSON.parse(String(text).replace(/^\s*```(?:json)?\s*/, '').replace(/\s*```\s*$/, ''));
    }
    dockerTests(workspace, signal) {
        signal?.throwIfAborted();
        return new Promise(resolve => {
            const container = 'kesatria-test-' + crypto.randomUUID();
            const env = { PATH: process.env.PATH, ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}) };
            const child = spawn('docker', ['run', '--name', container, '--rm', '--pull=never', '--network=none', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--read-only', '--pids-limit=128', '--memory=256m', '--cpus=1', '--user=65534:65534', '--tmpfs=/tmp:rw,size=64m', '--mount', `type=bind,src=${workspace},dst=/work,readonly`, '-w', '/work', 'kesatria-test:node22', 'node', '--test', 'tests/v4-core.test.cjs', 'tests/v4-runtime.test.cjs'], { env });
            let output = '', settled = false;
            const finish = async (data, remove = false) => {
                if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
                if (remove) {
                    child.kill('SIGKILL');
                    await new Promise(done => {
                        const cleanup = spawn('docker', ['rm', '--force', container], { env, stdio: 'ignore' });
                        const limit = setTimeout(() => { cleanup.kill('SIGKILL'); data.output += `\nPeriksa dan hapus container ${container} secara manual; cleanup timeout.`; done(); }, 15000);
                        cleanup.on('error', () => { clearTimeout(limit); data.output += `\nCleanup gagal: ${container}`; done(); });
                        cleanup.on('close', () => { clearTimeout(limit); done(); });
                    });
                }
                resolve(data);
            };
            const abort = () => void finish({ ok: false, output: 'Sandbox dibatalkan' }, true);
            const timer = setTimeout(() => void finish({ ok: false, output: 'Sandbox tes timeout' }, true), 120000);
            signal?.addEventListener('abort', abort, { once: true });
            child.stdout.on('data', b => output = (output + b).slice(-12000)); child.stderr.on('data', b => output = (output + b).slice(-12000));
            child.on('error', () => finish({ ok: false, output: 'Docker atau image kesatria-test:node22 belum tersedia. Siapkan sandbox sebelum Apply.' }));
            child.on('close', code => void finish({ ok: code === 0, output, checkedAt: Date.now() }, code !== 0));
        });
    }
    apply({ id, patchHash, actor }) {
        const p = this.store.data.proposals.find(p => p.id === id);
        if (!p || p.status !== 'ready' || !p.tests?.ok || Date.now() > p.expiresAt || p.patchHash !== patchHash || hash(JSON.stringify(p.changes)) !== patchHash) throw new Error('Patch tidak siap, berubah, atau kedaluwarsa');
        for (const c of p.changes) if (hash(fs.readFileSync(checkedPath(this.root, c.path), 'utf8')) !== c.beforeHash) throw new Error('Kode sumber berubah; buat proposal baru');
        const backup = path.join(this.backupDir, p.id);
        fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(backup, 'snapshot.json'), JSON.stringify({ changes: p.changes, patchHash }), { mode: 0o600 });
        this.update(p, { status: 'applying', decidedBy: actor, backup });
        try {
            for (const c of p.changes) { const dest = checkedPath(this.root, c.path); fs.writeFileSync(dest + '.kesatria-tmp', c.content); fs.renameSync(dest + '.kesatria-tmp', dest); }
            for (const c of p.changes) if (hash(fs.readFileSync(checkedPath(this.root, c.path), 'utf8')) !== hash(c.content)) throw new Error('Verifikasi file gagal');
            this.update(p, { status: 'applied', appliedAt: Date.now(), stage: 'Diterapkan; reload SillyTavern saat siap' });
        } catch (error) {
            for (const c of p.changes) fs.writeFileSync(checkedPath(this.root, c.path), c.before);
            this.update(p, { status: 'rolled_back', error: error.message }); throw error;
        }
        return p;
    }
    rollback({ id, actor }) {
        const p = this.store.data.proposals.find(p => p.id === id);
        if (!p || !['applied', 'interrupted'].includes(p.status) || !p.backup) throw new Error('Backup penerapan tidak tersedia');
        const snapshot = JSON.parse(fs.readFileSync(path.join(this.backupDir, p.id, 'snapshot.json'), 'utf8'));
        for (const c of snapshot.changes) if (![hash(c.content), c.beforeHash].includes(hash(fs.readFileSync(checkedPath(this.root, c.path), 'utf8')))) throw new Error('Ada perubahan lain setelah Apply; rollback otomatis dihentikan');
        for (const c of snapshot.changes) fs.writeFileSync(checkedPath(this.root, c.path), c.before);
        this.update(p, { status: 'rolled_back', rolledBackBy: actor }); return p;
    }
}
module.exports = { Improvement, checkedPath };
