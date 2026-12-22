// Smooch balances over time, read from the ledger. Each ledger row stores the balance it left
// behind (balanceAfter), except rows from before smooch graphs, where the reader falls back to
// summing deltas. No Discord and no canvas in here.

// ---- pure helpers (no database) ----

// rows: one user's ledger rows, sorted by timestamp then _id. Returns [{ _id, balanceAfter }] for
// the rows missing balanceAfter, keeping a running balance from 0. A row that already has
// balanceAfter resets the running balance to it.
function fillBalances(rows) {
    const filled = [];
    let running = 0;
    for (const row of rows) {
        if (row.balanceAfter == null) {
            running += row.delta;
            filled.push({ _id: row._id, balanceAfter: running });
        } else {
            running = row.balanceAfter;
        }
    }
    return filled;
}

module.exports = {
    fillBalances,
};
