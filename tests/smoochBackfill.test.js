// utility/backfillLedgerBalances.js against a real mongod (see tests/helpers/db.js)
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { dbSkip, connectTestDb, disconnectTestDb } = require('./helpers/db');
const { backfill } = require('../utility/backfillLedgerBalances');
const Wallet = require('../models/walletSchema');
const Ledger = require('../models/smoochLedgerSchema');

const G = 'guild1';
const at = minutes => new Date(Date.UTC(2026, 0, 1) + minutes * 60000);
const quiet = () => {};

async function seed() {
    // A: old rows only, adds up to the wallet
    await Wallet.create({ guildId: G, userId: 'A', balance: 70 });
    await Ledger.create([
        { guildId: G, userId: 'A', delta: 50, reason: 'welcome', timestamp: at(0) },
        { guildId: G, userId: 'A', delta: -10, reason: 'bet_place', timestamp: at(1) },
        { guildId: G, userId: 'A', delta: 30, reason: 'award', timestamp: at(2) },
    ]);
    // B: an old row was lost (wallet holds 20 more than the ledger), then new rows with balances
    await Wallet.create({ guildId: G, userId: 'B', balance: 85 });
    await Ledger.create([
        { guildId: G, userId: 'B', delta: 50, reason: 'welcome', timestamp: at(0) },
        { guildId: G, userId: 'B', delta: 5, reason: 'award', timestamp: at(1) },
        { guildId: G, userId: 'B', delta: 10, reason: 'award', balanceAfter: 85, timestamp: at(2) },
    ]);
    // C: lost a row at the end, so the wallet disagrees
    await Wallet.create({ guildId: G, userId: 'C', balance: 60 });
    await Ledger.create({ guildId: G, userId: 'C', delta: 50, reason: 'welcome', timestamp: at(0) });
}

const balances = async userId =>
    (await Ledger.find({ guildId: G, userId }).sort({ timestamp: 1 }).lean()).map(r => r.balanceAfter);

describe('backfillLedgerBalances', { skip: dbSkip }, () => {
    before(async () => {
        await connectTestDb('backfill');
        await seed();
    });
    after(() => disconnectTestDb());

    test('a dry run reports what it would fill and writes nothing', async () => {
        const summary = await backfill({ log: quiet });
        assert.equal(summary.users, 3);
        assert.equal(summary.rowsFilled, 6);
        assert.deepEqual(summary.mismatches, [{ guildId: G, userId: 'C', ledger: 50, wallet: 60 }]);
        assert.equal(await Ledger.countDocuments({ balanceAfter: null }), 6);
    });

    test('--write fills the missing balances', async () => {
        const summary = await backfill({ write: true, log: quiet });
        assert.equal(summary.rowsFilled, 6);
        assert.deepEqual(await balances('A'), [50, 40, 70]);
        assert.deepEqual(await balances('B'), [50, 55, 85]);
        assert.deepEqual(await balances('C'), [50]);
        assert.equal(summary.mismatches.length, 1);
    });

    test('running it again fills nothing and still reports the mismatch', async () => {
        const summary = await backfill({ write: true, log: quiet });
        assert.equal(summary.rowsFilled, 0);
        assert.deepEqual(summary.mismatches.map(m => m.userId), ['C']);
    });
});
