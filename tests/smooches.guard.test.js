// Only lib/smooches.js may change a wallet balance, so no change can skip the balance-change hook.
// Reads the source files; no database.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OWNER = 'lib/smooches.js';
const PATTERNS = [/\$inc[^}]*\bbalance\b/, /\$set[^}]*\bbalance\b/];

function jsFiles(dir) {
    const files = [];
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const relative = `${dir}/${entry.name}`;
        if (entry.isDirectory()) files.push(...jsFiles(relative));
        else if (entry.name.endsWith('.js')) files.push(relative);
    }
    return files;
}

const sources = [...jsFiles('commands'), ...jsFiles('lib'), ...jsFiles('utility'), 'index.js'];

const writesBalance = file => {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    return PATTERNS.some(pattern => pattern.test(text));
};

test('only lib/smooches.js writes to a wallet balance', () => {
    assert.ok(sources.includes(OWNER));
    assert.deepEqual(sources.filter(writesBalance), [OWNER]);
});
