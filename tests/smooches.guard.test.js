// Only lib/smooches.js may change a wallet balance, so no change can skip the balance-change hook.
// Reads the source files; no database.
//
// Two checks, both on the source with comments stripped:
//   1. no file but lib/smooches.js has an $inc or $set (or $setOnInsert) that touches `balance`
//   2. no file but lib/smooches.js (and OTHER_WALLET_WRITERS) that requires models/walletSchema
//      calls a write method on the model (Wallet.updateOne, .create, .bulkWrite, .deleteOne, ...), uses its
//      raw .collection, or calls .save() on anything. This catches plain updates,
//      `wallet.balance += 5; save()`, $mul/$min/$max and computed keys too. Writes to other models
//      in the same file are fine (the backfill script writes ledger rows and reads wallets).
// Limits: it reads text, not code. Getting the model some other way (mongoose.model('Wallet'),
// an alias like `const W = Wallet`) isn't caught, and a `//` inside a string hides the rest of
// that line.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OWNER = 'lib/smooches.js';
// files that write wallet fields other than the balance (e.g. a settings flag). Check 1 still
// applies to them. Keep their wallet writes small, and never let them touch `balance`.
const OTHER_WALLET_WRITERS = ['lib/milestones.js']; // milestonePings
const BALANCE_OPERATORS = [/\$inc[^}]*\bbalance\b/, /\$set[^}]*\bbalance\b/];
const WALLET_REQUIRE = /require\(\s*['"][^'"]*models\/walletSchema(?:\.js)?['"]\s*\)/g;
const BOUND_REQUIRE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"][^'"]*models\/walletSchema(?:\.js)?['"]\s*\)\s*;?/g;
const WRITE_METHODS = 'updateOne|updateMany|findOneAndUpdate|findByIdAndUpdate|bulkWrite|create|insertMany|replaceOne|findOneAndReplace|deleteOne|deleteMany|findOneAndDelete|findByIdAndDelete|save|collection';
const SAVE_CALL = /\.\s*save\s*\(/;

// block comments, then line comments (not the // in a URL like https://)
const stripComments = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
const escape = name => name.replace(/\$/g, '\\$');

const touchesBalance = text => BALANCE_OPERATORS.some(pattern => pattern.test(stripComments(text)));

function writesWallets(text) {
    const code = stripComments(text);
    if (!code.match(WALLET_REQUIRE)) return false;
    if (SAVE_CALL.test(code)) return true;
    // the model as `const Wallet = require(...)`, plus any require used directly
    const names = [...code.matchAll(BOUND_REQUIRE)].map(match => escape(match[1]));
    const unbound = code.replace(BOUND_REQUIRE, '').match(WALLET_REQUIRE) ? [WALLET_REQUIRE.source] : [];
    const subjects = [...names.map(name => `(?<![\\w$.])${name}`), ...unbound];
    return subjects.some(subject => new RegExp(`${subject}\\s*\\.\\s*(?:${WRITE_METHODS})\\b`).test(code));
}

function jsFiles(dir) {
    const files = [];
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const relative = `${dir}/${entry.name}`;
        if (entry.isDirectory()) files.push(...jsFiles(relative));
        else if (entry.name.endsWith('.js')) files.push(relative);
    }
    return files;
}

const sources = [...jsFiles('commands'), ...jsFiles('lib'), ...jsFiles('models'), ...jsFiles('utility'), 'index.js'];
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');

describe('only lib/smooches.js changes wallet balances', () => {
    test('the scan sees the files it should', () => {
        for (const file of [OWNER, 'models/walletSchema.js', 'index.js']) assert.ok(sources.includes(file), file);
        assert.ok(sources.some(file => file.startsWith('commands/')));
    });

    test('no other file uses $inc or $set on balance', () => {
        assert.deepEqual(sources.filter(file => touchesBalance(read(file))), [OWNER]);
    });

    test('no other file that loads the Wallet model writes with it', () => {
        assert.ok(writesWallets(read(OWNER)), 'the check should see lib/smooches.js write wallets');
        const allowed = new Set([OWNER, ...OTHER_WALLET_WRITERS]);
        assert.deepEqual(sources.filter(file => !allowed.has(file) && writesWallets(read(file))), []);
    });
});

describe('the guard patterns themselves', () => {
    const withWallet = code => `const Wallet = require('../../models/walletSchema');\n${code}`;

    test('catch balance operators, including across lines', () => {
        for (const code of [
            "Wallet.updateOne(f, { $inc: { balance: 5 } })",
            "Wallet.updateOne(f, { $inc: { totalAwarded: 1, balance: -5 } })",
            "Wallet.updateOne(f, { $set: { balance: 0 } })",
            "Wallet.updateOne(f, { $setOnInsert: { balance: 50 } }, { upsert: true })",
            "Wallet.findOneAndUpdate(f, {\n    $inc: {\n        balance: amount,\n    },\n})",
        ]) {
            assert.ok(touchesBalance(code), code);
        }
    });

    test('catch writes from a file that loads the Wallet model', () => {
        for (const code of [
            'Wallet.updateOne(f, { balance: 5 })',
            'wallet.balance += 5;\nawait wallet.save();',
            "Wallet.create({ guildId, userId, balance: 999 })",
            'Wallet.insertMany(rows)',
            "Wallet.updateMany({}, { $mul: { balance: 2 } })",
            "Wallet.updateOne(f, { $max: { [field]: 10 } })",
            'Wallet.bulkWrite(ops)',
            'Wallet.findOneAndUpdate (f, update)',
            'Wallet.replaceOne(f, doc)',
            'Wallet.findByIdAndUpdate(id, { ...changes })',
            "Wallet.collection.updateOne(f, { $set: { ['bal' + 'ance']: 1 } })",
            'const doc = await Wallet.findOne(f);\ndoc.set(key, 1);\nawait doc.save();',
            'Wallet.deleteOne({ guildId, userId })',
            'Wallet.deleteMany({ guildId })',
            'Wallet.findOneAndDelete({ guildId, userId })',
            'Wallet.findByIdAndDelete(id)',
        ]) {
            assert.ok(writesWallets(withWallet(code)), code);
        }
        assert.ok(writesWallets("const Wallet = require(\"../models/walletSchema.js\");\nWallet.create({})"));
        assert.ok(writesWallets("const Purse = require('../models/walletSchema');\nPurse.insertMany(rows)"));
        assert.ok(writesWallets("require('../models/walletSchema').updateOne(f, { balance: 1 })"));
    });

    test('allow reads, and writes in files without the Wallet model', () => {
        for (const code of [
            'Wallet.find({ guildId }).sort({ balance: -1 }).lean()',
            'Wallet.findOne({ guildId, userId }).lean()',
            'Wallet.exists({ guildId, userId })',
            'Wallet.countDocuments({ guildId, balance: { $gt: 0 } })',
            "Wallet.aggregate([{ $group: { _id: null, total: { $sum: '$balance' } } }])",
            'console.log(wallet.createdAt(), recreate(x), saveAll(y))',
        ]) {
            assert.ok(!writesWallets(withWallet(code)), code);
            assert.ok(!touchesBalance(code), code);
        }
        assert.ok(!writesWallets('GameLog.updateOne(f, { $set: { awards } })'));
        // a file that reads wallets may write other models
        assert.ok(!writesWallets(withWallet('SmoochLedger.bulkWrite(ops);\nawait GameLog.create({});\nawait Wallet.find({}).lean();')));
        assert.ok(!writesWallets(withWallet('MyWallet.updateOne(f, u); oldWallet.create({});')));
    });

    test('ignore comments, but not URLs', () => {
        assert.ok(!touchesBalance('// never $inc a balance outside lib/smooches.js\nconst x = 1;'));
        assert.ok(!touchesBalance('/* use $set on balance? no:\n   go through credit() */'));
        assert.ok(!writesWallets(withWallet('// Wallet.updateOne(f, { balance: 5 })')));
        assert.ok(writesWallets(withWallet("fetch('https://example.com'); Wallet.create({})")));
    });
});
