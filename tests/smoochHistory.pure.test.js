// lib/smoochHistory.js helpers that need no database
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../lib/smoochHistory');

const row = (id, delta, balanceAfter = null) => ({ _id: id, delta, balanceAfter });

describe('fillBalances', () => {
    test('an empty list fills nothing', () => {
        assert.deepEqual(h.fillBalances([]), []);
    });

    test('runs the deltas from 0 when no row has a balance', () => {
        assert.deepEqual(h.fillBalances([row('a', 50), row('b', -10), row('c', 30)]), [
            { _id: 'a', balanceAfter: 50 },
            { _id: 'b', balanceAfter: 40 },
            { _id: 'c', balanceAfter: 70 },
        ]);
    });

    test('a known balance resets the running total', () => {
        // the known 100 says a row was lost before it; the rows after it follow the 100
        assert.deepEqual(h.fillBalances([row('a', 50), row('b', 10, 100), row('c', -20), row('d', 5)]), [
            { _id: 'a', balanceAfter: 50 },
            { _id: 'c', balanceAfter: 80 },
            { _id: 'd', balanceAfter: 85 },
        ]);
    });

    test('rows that are all filled already give nothing to do', () => {
        assert.deepEqual(h.fillBalances([row('a', 50, 50), row('b', 10, 60)]), []);
    });
});
