const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const statusLabels = { queued: 'Diterima', running: 'Berjalan', done: 'Selesai', cancelled: 'Dibatalkan', interrupted: 'Terputus', error: 'Gagal', ready: 'Siap ditinjau', blocked: 'Tes belum lulus', planning: 'Menganalisis', applied: 'Diterapkan', rolled_back: 'Dipulihkan' };
export function mountWorkspace({ root, bridge, getSettings, saveSettings, toast }) {
    const $ = id => root.querySelector('#' + id);
    let state = { profiles: [], roles: {}, jobs: [], proposals: [] }, refreshing = false;
    const request = async (path, body, timeoutMs = 15000) => {
        const { data } = await bridge.fetchJson(path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, timeoutMs);
        if (!data?.ok) throw new Error(data?.error || 'Bridge tidak mengembalikan hasil valid');
        return data;
    };
    const sessionId = () => getSettings().sessionId;
    const roles = { controller: 'Pengendali roleplay', telegram: 'Asisten Telegram', improvement: 'Self-improvement' };
    const selectOptions = selected => '<option value="">Pilih penyedia…</option>' + state.profiles.map(p => `<option value="${escape(p.id)}" ${p.id === selected ? 'selected' : ''}>${escape(p.name)} · ${escape(p.defaultModel || p.type)}</option>`).join('');
    const button = (action, id, text, cls = 'kesatria-secondary-button') => `<button type="button" class="${cls}" data-v4="${action}" data-id="${escape(id)}">${text}</button>`;
    const update = () => {
        $('k4-profiles').innerHTML = state.profiles.map(p => `<article class="k4-provider-card"><div class="k4-card-top"><span class="k4-provider-icon">${p.type === 'sillytavern' ? 'ST' : 'AI'}</span><div><h4>${escape(p.name)}</h4><small>${escape(p.type)} · ${p.hasKey ? 'Key tersimpan' : 'Tanpa key'}</small></div></div><p>${escape(p.defaultModel || 'Preset SillyTavern aktif')}</p><div class="kesatria-button-row">${button('provider-test', p.id, 'Tes respons')}${button('provider-edit', p.id, 'Edit')}${button('provider-remove', p.id, 'Hapus')}</div></article>`).join('') || '<div class="kesatria-empty">Tambahkan penyedia pertama untuk mengaktifkan agen.</div>';
        $('k4-roles').innerHTML = Object.entries(roles).map(([role, label]) => `<label class="kesatria-field"><span>${label}</span><select data-v4-role="${role}">${selectOptions(state.roles[role])}</select></label>`).join('');
        const chosen = $('k4-rp-provider').value; $('k4-rp-provider').innerHTML = '<option value="">Ikuti peran pekerjaan</option>' + state.profiles.map(p => `<option value="${escape(p.id)}" ${chosen === p.id ? 'selected' : ''}>${escape(p.name)}</option>`).join('');
        $('k4-jobs').innerHTML = state.jobs.map(j => `<article class="k4-job"><div class="k4-card-top"><span class="k4-status" data-state="${escape(j.status)}">${escape(statusLabels[j.status] || j.status)}</span><small>${new Date(j.createdAt).toLocaleString()}</small></div><h4>${escape(j.instruction)}</h4><p>${escape(j.stage)}</p><ol class="k4-timeline">${(j.steps || []).slice(-6).map(s => `<li>${escape(s.stage)}</li>`).join('')}</ol>${j.report ? `<div class="k4-report">${escape(j.report)}</div>` : ''}${j.error ? `<p class="k4-error">${escape(j.error)}</p>` : ''}${j.reply ? `<details><summary>Balasan karakter · ${escape(j.reply.name)}</summary><p class="k4-response">${escape(j.reply.content)}</p></details>` : ''}${j.status === 'running' ? button('job-cancel', j.id, 'Hentikan') : ''}<small class="k4-job-id">${escape(j.id)}</small></article>`).join('') || '<div class="kesatria-empty">Belum ada pekerjaan. Mulai dari halaman Roleplay.</div>';
        $('k4-proposals').innerHTML = state.proposals.map(p => `<article class="k4-job"><div class="k4-card-top"><span class="k4-status" data-state="${escape(p.status)}">${escape(statusLabels[p.status] || p.status)}</span><small>${new Date(p.createdAt).toLocaleString()}</small></div><h4>${escape(p.instruction)}</h4><p>${escape(p.summary || p.stage || '')}</p>${p.error ? `<p class="k4-error">${escape(p.error)}</p>` : ''}${(p.changes || []).map(c => `<details><summary>${escape(c.path)} · Lihat perubahan</summary><div class="k4-diff"><div><b>Sebelum</b><pre>${escape(c.before)}</pre></div><div><b>Usulan</b><pre>${escape(c.content)}</pre></div></div></details>`).join('')}<details><summary>Hasil pengujian</summary><pre>${escape(p.tests?.output || 'Pengujian belum selesai')}</pre></details><div class="kesatria-button-row">${p.status === 'ready' ? button('improvement-apply', p.id, 'Tinjau & terapkan', 'kesatria-primary-button') : ''}${['planning', 'ready', 'blocked'].includes(p.status) ? button('improvement-cancel', p.id, 'Batalkan') : ''}${p.status === 'applied' || p.status === 'interrupted' && p.backup ? button('improvement-rollback', p.id, 'Pulihkan backup') : ''}</div></article>`).join('') || '<div class="kesatria-empty">Jelaskan perubahan yang kamu inginkan. Model akan mengusulkan patch untuk ditinjau.</div>';
        const running = state.jobs.find(j => j.status === 'running');
        $('k4-current-stage').textContent = running ? running.stage : 'Siap untuk pekerjaan berikutnya';
    };
    async function refresh() {
        if (refreshing || !bridge.endpoints().length) return;
        refreshing = true;
        try {
            const [providers, jobs, improvement, status] = await Promise.all([
                request('/v4/providers'), request('/v4/jobs?sessionId=' + encodeURIComponent(sessionId())), request('/v4/improvement'), request('/v4/status'),
            ]);
            state = { ...providers, jobs: jobs.jobs, proposals: improvement.proposals };
            $('k4-connection-detail').textContent = `Extension ${status.extension.extensionConnected ? 'terhubung' : 'offline'} · Telegram ${status.bot ? '@' + status.bot : 'belum aktif'} · ${status.pairedUsers} pengguna paired`;
            $('k4-tunnel-url').textContent = status.tunnel.url || status.tunnel.error || (status.tunnel.running ? 'Menyiapkan URL…' : 'Tunnel belum aktif');
            $('k4-live').textContent = 'Terhubung'; $('k4-live').dataset.state = 'done';
            update();
        } catch (error) {
            $('k4-live').textContent = 'Perlu koneksi'; $('k4-live').dataset.state = 'error';
            $('k4-connection-detail').textContent = error.message + '. Buka Koneksi untuk mengatur URL dan token.';
        } finally { refreshing = false; }
    }
    root.addEventListener('change', async event => {
        const role = event.target.dataset.v4Role; if (!role || !event.target.value) return;
        try { await request('/v4/providers/role', { role, id: event.target.value }); toast('Peran model disimpan', 'success'); } catch (error) { toast(error.message, 'error'); }
    });
    const resetProfile = () => { $('k4-provider-form').reset(); $('k4-provider-id').value = ''; };
    $('k4-provider-form').addEventListener('submit', async event => {
        event.preventDefault();
        const form = new FormData(event.target);
        try {
            await request('/v4/providers/save', Object.fromEntries(form));
            resetProfile(); await refresh(); toast('Penyedia disimpan di bridge', 'success');
        } catch (error) { toast(error.message, 'error'); }
    });
    $('k4-roleplay-form').addEventListener('submit', async event => {
        event.preventDefault();
        const submit = event.submitter; if (submit) submit.disabled = true;
        try {
            if (!bridge.running) throw new Error('Hubungkan bridge dahulu dari halaman Koneksi');
            const data = await request('/v4/jobs/start', { sessionId: sessionId(), requestId: crypto.randomUUID(), instruction: $('k4-instruction').value, kind: $('k4-rp-kind').value, turns: Number($('k4-turns').value), providerId: $('k4-rp-provider').value || undefined });
            toast('Pekerjaan dimulai: ' + data.job.id.slice(0, 8), 'success');
            root.querySelector('[data-kesatria-tab="jobs"]').click(); await refresh();
        } catch (error) { toast(error.message, 'error'); }
        finally { if (submit) submit.disabled = false; }
    });
    $('k4-improve-form').addEventListener('submit', async event => {
        event.preventDefault();
        try { await request('/v4/improvement/start', { instruction: $('k4-improve-goal').value, sessionId: sessionId() }); toast('Analisis dimulai', 'success'); await refresh(); }
        catch (error) { toast(error.message, 'error'); }
    });
    root.addEventListener('click', async event => {
        const target = event.target.closest('[data-v4]'); if (!target) return;
        const action = target.dataset.v4, id = target.dataset.id;
        target.disabled = true;
        try {
            if (action === 'refresh') return await refresh();
            if (action === 'provider-new') return resetProfile();
            if (action === 'provider-edit') {
                const p = state.profiles.find(p => p.id === id);
                for (const [name, value] of Object.entries(p)) { const input = $('k4-provider-form').elements.namedItem(name); if (input) input.value = value; }
                $('k4-provider-form').elements.namedItem('apiKey').value = ''; $('k4-provider-form').scrollIntoView({ block: 'start' }); return;
            }
            if (action === 'provider-test') { const result = await request('/v4/providers/test', { id, sessionId: sessionId() }, 610000); toast(`Respons berhasil · ${result.latency} ms · ${result.text}`, 'success'); }
            if (action === 'provider-remove') { if (!confirm('Hapus profil penyedia ini?')) return; await request('/v4/providers/remove', { id }); }
            if (action === 'provider-migrate') {
                const legacy = getSettings().providers || [];
                if (!legacy.length) throw new Error('Tidak ada profil lama');
                if (!confirm('Pindahkan profil dan API key lama ke bridge yang terhubung?')) return;
                const migrated = [];
                for (const p of legacy.filter(p => p.type !== 'hermes-bridge')) { await request('/v4/providers/save', p); migrated.push(p.id); }
                getSettings().providers = legacy.filter(p => !migrated.includes(p.id)); saveSettings(); toast('Profil dipindahkan; pilih peran model', 'success');
            }
            if (action === 'job-cancel') await request('/v4/jobs/cancel', { id });
            if (action === 'tunnel-start' || action === 'tunnel-stop') await request(action === 'tunnel-start' ? '/tunnel/start' : '/tunnel/stop', {});
            if (action === 'tunnel-copy') await navigator.clipboard.writeText($('k4-tunnel-url').textContent);
            if (action === 'improvement-cancel') await request('/v4/improvement/cancel', { id });
            if (action === 'improvement-apply') {
                const p = state.proposals.find(p => p.id === id);
                if (!confirm(`Terapkan ${p.changes.length} perubahan setelah meninjau diff dan tes? Backup dibuat sebelum menulis. Reload mungkin diperlukan.`)) return;
                await request('/v4/improvement/apply', { id, patchHash: p.patchHash });
            }
            if (action === 'improvement-rollback') { if (!confirm('Pulihkan backup sebelum perubahan ini?')) return; await request('/v4/improvement/rollback', { id }); }
            await refresh();
        } catch (error) { toast(error.message, 'error'); }
        finally { target.disabled = false; }
    });
    const timer = setInterval(() => {
        const page = root.querySelector('.kesatria-page.is-active');
        const reading = page?.querySelector('input:focus, textarea:focus, select:focus, #k4-proposals details[open], #k4-jobs details[open]');
        if (root.querySelector('dialog[open]') && !reading) void refresh();
    }, 4000);
    void refresh(); return () => clearInterval(timer);
}
