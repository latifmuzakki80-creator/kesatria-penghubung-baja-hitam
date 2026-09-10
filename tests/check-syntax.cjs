const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const ignored = new Set(['node_modules', '.git', 'data', 'tools', 'logs']);
let checked = 0;
function check(name) {
    const full = path.join(root, name);
    if (fs.lstatSync(full).isDirectory()) {
        for (const child of fs.readdirSync(full)) if (!ignored.has(child)) check(path.join(name, child));
    } else if (/\.(js|cjs|mjs)$/.test(name)) {
        execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' });
        checked++;
    }
}
for (const name of ['index.js', 'src', 'bridge', 'tests']) check(name);
console.log(`Syntax OK: ${checked} JavaScript files`);
