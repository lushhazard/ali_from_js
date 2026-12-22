// One-off: fills in balanceAfter on smooch ledger rows written before smooch graphs.
// A dry run unless given --write. Only touches rows whose balanceAfter is null, so running it
// again changes nothing. Old rows are anchored backwards from the first row after them that knows
// its balance, so recent history is exact.
// Reports lost rows, and doesn't invent rows to cover them:
//   - gaps: places where a row was applied to a different balance than the row before it left
//     (also between old and new rows, and at a purse's start, which should be 0)
//   - mismatches: purses whose ledger doesn't end at their wallet balance
// Rows of concurrent changes that landed slightly out of order aren't reported (see orderRows in
// lib/smoochHistory.js).
//
//   node utility/backfillLedgerBalances.js           (dry run)
//   node utility/backfillLedgerBalances.js --write
const mongoose = require('mongoose');
const SmoochLedger = require('../models/smoochLedgerSchema');
const Wallet = require('../models/walletSchema');
const { fillBalances } = require('../lib/smoochHistory');

// returns { users, rowsFilled, gaps: [{ guildId, userId, at, amount }],
//           mismatches: [{ guildId, userId, ledger, wallet }] }
async function backfill({ write = false, log = console.log } = {}) {
    const pairs = await SmoochLedger.aggregate([
        { $group: { _id: { guildId: '$guildId', userId: '$userId' } } },
        { $sort: { '_id.guildId': 1, '_id.userId': 1 } },
    ]);
    const summary = { users: 0, rowsFilled: 0, gaps: [], mismatches: [] };

    for (const { _id: { guildId, userId } } of pairs) {
        summary.users++;
        const rows = await SmoochLedger.find({ guildId, userId }, { delta: 1, balanceAfter: 1, timestamp: 1 })
            .sort({ timestamp: 1, _id: 1 })
            .lean();
        const { filled, gaps, end: ledger } = fillBalances(rows);

        if (filled.length) {
            summary.rowsFilled += filled.length;
            if (write) {
                await SmoochLedger.bulkWrite(filled.map(({ _id, balanceAfter }) => ({
                    updateOne: { filter: { _id, balanceAfter: null }, update: { $set: { balanceAfter } } },
                })));
            }
        }

        for (const { at, amount } of gaps) {
            summary.gaps.push({ guildId, userId, at, amount });
            log(`${guildId} ${userId}: ${amount > 0 ? '+' : ''}${amount} S missing before ${at.toISOString()}`);
        }
        const wallet = await Wallet.findOne({ guildId, userId }, { balance: 1 }).lean();
        if (wallet?.balance !== ledger) {
            summary.mismatches.push({ guildId, userId, ledger, wallet: wallet?.balance ?? null });
            log(`${guildId} ${userId}: ledger says ${ledger}, wallet says ${wallet?.balance ?? 'nothing (no wallet)'}`);
        }
    }
    return summary;
}

async function main() {
    const config = require('../config.json');
    const write = process.argv.includes('--write');
    await mongoose.connect(config.mongoURI);
    try {
        const { users, rowsFilled, gaps, mismatches } = await backfill({ write });
        console.log(`users: ${users}, rows ${write ? 'filled' : 'to fill'}: ${rowsFilled}, gaps: ${gaps.length}, mismatches: ${mismatches.length}`);
        if (!write && rowsFilled) console.log('Dry run: nothing was written. Run again with --write to fill them in.');
    } finally {
        await mongoose.disconnect();
    }
}

if (require.main === module) {
    main().catch(error => {
        console.error(error);
        process.exitCode = 1;
    });
}

module.exports = { backfill };
