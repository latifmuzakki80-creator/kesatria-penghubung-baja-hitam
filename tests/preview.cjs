// Local fixture for visual and interaction QA. No external APIs or real Telegram messages.
const http = require('http'), fs = require('fs'), path = require('path'), os = require('os');
const { KesatriaBridgeServer } = require('../bridge/server');
const { attachRuntime } = require('../bridge/runtime/api');
const root = path.resolve(__dirname, '..'), port = 8091;
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'kesatria-preview-'));
const bridge = new KesatriaBridgeServer({ port: 8092, host: '127.0.0.1', authToken: 'fixture-token-for-local-ui-only-1234', allowedOrigins: ['http://127.0.0.1:8091','http://localhost:8091'] });
attachRuntime(bridge, { dataDir: data, projectRoot: root, backupDir: path.join(data, 'backups') });
bridge.runtime.providers.fetch = async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: 'Jawaban model fixture. Pekerjaan telah diproses berdasarkan hasil terverifikasi.' } }] }) });
const p = bridge.runtime.providers.save({ name: 'Model demo (fixture)', type: 'openai-compat', baseUrl: 'https://fixture.invalid/v1', defaultModel: 'test-model' });
for (const role of ['controller','telegram','improvement']) bridge.runtime.providers.role(role,p.id);
const prefix = '/scripts/extensions/third-party/kesatria-penghubung-baja-hitam/';
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture');
    if (url.pathname === '/mobile') { res.setHeader('Content-Type','text/html'); res.end('<html><body style="margin:0;background:#292d35"><iframe title="Mobile 360px" src="/" style="width:360px;height:800px;border:0"></iframe></body></html>'); return; }
    if (url.pathname === '/') {
        res.setHeader('Content-Type', 'text/html');
        res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="${prefix}style.css"></head><body style="background:#30323a;color:#eee;font:16px system-ui"><h1>Fixture SillyTavern</h1><p>UI integration test · synthetic chat and model</p><div id="extensions_settings"></div><div id="chat"></div><textarea id="send_textarea"></textarea><button id="send_but">Send</button><button id="mes_stop">Stop</button><script>window.$={get:async url=>(await fetch(url)).text()};</script><script type="module" src="${prefix}index.js"></script></body></html>`); return;
    }
    if (url.pathname === '/script.js') {
        res.setHeader('Content-Type', 'text/javascript');
        res.end(fs.readFileSync(path.join(__dirname, 'fixtures', 'sillytavern.js'))); return;
    }
    if (url.pathname === '/scripts/extensions.js') {
        res.setHeader('Content-Type', 'text/javascript');
        res.end(`export { getContext } from '/script.js'; export const extension_settings={kesatria:{enabled:true,autoConnect:true,mode:'hybrid',sessionId:'fixture-session',bridgeUrlLocal:'http://127.0.0.1:8092',authToken:'fixture-token-for-local-ui-only-1234'}};`); return;
    }
    if (url.pathname.startsWith(prefix)) {
        const file = path.resolve(root, decodeURIComponent(url.pathname.slice(prefix.length)));
        const relative = path.relative(root, file).split(path.sep).join('/');
        if (!/^(index\.js|style\.css|html\/[\w./-]+\.html|src\/[\w./-]+\.js)$/.test(relative) || !file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); res.end(); return; }
        res.setHeader('Content-Type', file.endsWith('.css') ? 'text/css' : file.endsWith('.html') ? 'text/html' : 'text/javascript'); res.end(fs.readFileSync(file)); return;
    }
    res.writeHead(404);res.end();
});
bridge.listen().then(() => server.listen(port, '127.0.0.1', () => console.log('Fixture ready http://127.0.0.1:8091 (desktop), /mobile (360px iframe)')));
const close = () => { server.close();bridge.close();fs.rmSync(data,{recursive:true,force:true});process.exit(0); };process.on('SIGINT',close);process.on('SIGTERM',close);
