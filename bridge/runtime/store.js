'use strict';
const fs = require('fs');
const path = require('path');
class Store {
    constructor(file, fallback = {}) {
        this.file = file;
        try { this.data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {
            if (error.code !== 'ENOENT') throw new Error(`State tidak dapat dibaca: ${file}`);
            this.data = structuredClone(fallback);
        }
    }
    save() {
        if (!this.file) return;
        fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.data, null, 2), { mode: 0o600 });
        fs.renameSync(this.file + '.tmp', this.file);
    }
}
module.exports = { Store };
