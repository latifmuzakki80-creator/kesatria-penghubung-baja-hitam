'use strict';
/**
 * Kesatria Bridge Launcher — gabungkan HTTP server + Telegram bot + CLI ops.
 *
 * Pakai:
 *   node bridge/start.js                 — jalanin server + bot (baca bridge/config.json)
 *   node bridge/start.js --pair          — buat kode pairing, print, keluar
 *   node bridge/start.js --status        — query bridge yang jalan
 *   node bridge/start.js --list          — list approval pending
 *   node bridge/start.js --approve <id>  — approve via bridge
 *   node bridge/start.js --reject <id>   — reject via bridge
 *   node bridge/start.js --action <id>   — kirim aksi ke extension (--payload '{"...":...}', --wait)
 *
 * Semua CLI mode query bridge via HTTP, jadi aman dipanggil dari Hermes terminal
 * tanpa ganggu proses server.
 */

const fs = require('fs');
const path = require('path');
const { KesatriaBridgeServer } = require('./server');
const { KesatriaTelegramBot } = require('./telegram-bot');

const CONFIG_PATH = path.join(__dirname, 'config.json');

function loadConfig() {
    let file = {};
    try { file = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch { /* no config yet */ }
    const config = {
        port: Number(process.env.KESATRIA_PORT) || Number(file.port) || 8787,
        host: process.env.KESATRIA_HOST || file.host || '127.0.0.1',
        authToken: process.env.KESATRIA_TOKEN || file.authToken || '',
        approvalTimeoutMs: Number(file.approvalTimeoutMs) || 10 * 60 * 1000,
        telegram: {
            botToken: process.env.TELEGRAM_BOT_TOKEN || file.telegram?.botToken || '',
            enabled: file.telegram?.enabled !== false,
        },
    };
    return config;
}

function saveConfig(patch) {
    let current = {};
    try { current = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch { /* fresh */ }
    const merged = { ...current, ...patch, telegram: { ...(current.telegram || {}), ...(patch.telegram || {}) } };
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(merged, null, 2));
}

function parseArgs(argv) {
    const args = { _: [] };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--payload') args.payload = argv[++i];
        else if (arg === '--wait') args.wait = true;
        else if (arg === '--wait-timeout') args.waitTimeoutMs = Number(argv[++i]);
        else if (arg.startsWith('--')) args[arg.slice(2)] = argv[++i] ?? true;
        else args._.push(arg);
    }
    return args;
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const config = loadConfig();
    const baseUrl = `http://${config.host}:${config.port}`;

    async function bridgeFetch(pathname, options = {}) {
        const res = await fetch(`${baseUrl}${pathname}`, {
            ...options,
            headers: {
                'Content-Type': 'application/json',
                ...(config.authToken ? { Authorization: `Bearer ${config.authToken}` } : {}),
                ...(options.headers || {}),
            },
        });
        return res.json();
    }

    // ---------- CLI modes (query server yang jalan) ----------
    if (args.status) {
        const health = await bridgeFetch('/health');
        console.log(JSON.stringify(health, null, 2));
        return;
    }
    if (args.list) {
        const all = args.all;
        const data = await bridgeFetch(`/approval/list${all === true ? '?all=1' : ''}`);
        if (!data.ok) { console.error(data.error || 'failed'); process.exitCode = 1; return; }
        console.log(JSON.stringify(data, null, 2));
        return;
    }
    if (args.approve || args.reject) {
        const requestId = args.approve || args.reject;
        const decision = args.approve ? 'approved' : 'rejected';
        const result = await bridgeFetch('/approval/decide', {
            method: 'POST',
            body: JSON.stringify({ requestId, decision, decidedBy: 'cli' }),
        });
        console.log(JSON.stringify(result, null, 2));
        if (!result.ok) process.exitCode = 1;
        return;
    }
    if (args.action) {
        const body = {
            action: args.action,
            payload: args.payload ? JSON.parse(args.payload) : {},
            wait: Boolean(args.wait),
        };
        if (args['wait-timeout']) body.waitTimeoutMs = Number(args['wait-timeout']);
        const result = await bridgeFetch('/action', { method: 'POST', body: JSON.stringify(body) });
        console.log(JSON.stringify(result, null, 2));
        return;
    }
    if (args.pair) {
        const result = await bridgeFetch('/pair/code', { method: 'POST' });
        if (result.ok) {
            console.log(`Kode pairing Telegram (10 menit): ${result.code}`);
            console.log(`Kirim ke bot: /start ${result.code}`);
        } else {
            console.error(result.error || 'Gagal buat kode');
            process.exitCode = 1;
        }
        return;
    }

    // ---------- server mode ----------
    const server = new KesatriaBridgeServer({
        port: config.port,
        host: config.host,
        authToken: config.authToken,
        approvalTimeoutMs: config.approvalTimeoutMs,
        logger: (type, message) => {
            const stamp = new Date().toISOString();
            console.log(`[${stamp}] [${type}] ${message}`);
            if (type === 'error') console.error(message);
        },
    });

    server.on('approval:created', approval => {
        console.log(`[approval] NEW ${approval.actionId} (${approval.id})`);
    });

    await server.listen();
    console.log(`Config: ${CONFIG_PATH}`);

    if (config.telegram.enabled && config.telegram.botToken) {
        var telegramBot = new KesatriaTelegramBot({
            bridge: server,
            botToken: config.telegram.botToken,
            chatsPath: CONFIG_PATH,
            logger: (type, message) => console.log(`[${new Date().toISOString()}] [tg:${type}] ${message}`),
        });
        try {
            await telegramBot.start();
        } catch (err) {
            console.error(`Telegram bot gagal start: ${err.message}`);
            console.error('Server tetap jalan tanpa Telegram. Cek token / koneksi.');
        }
    } else {
        console.log('Telegram disabled / tanpa token — bridge jalan HTTP-only.');
        console.log('Isi telegram.botToken di bridge/config.json untuk aktifkan satpam remote.');
    }

    const shutdown = signal => {
        console.log(`\n${signal} — stop bridge...`);
        try { telegramBot?.stop?.(); } catch {}
        server.close();
        process.exit(0);
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
