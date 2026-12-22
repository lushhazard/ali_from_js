// The scheduler's timer: start, stop, wake and re-arming, with the database calls stubbed out
const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const reminders = require('../lib/reminders');
const scheduler = require('../lib/reminderScheduler');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const original = {
    claimNext: reminders.claimNext,
    deliver: reminders.deliver,
    sweepExhausted: reminders.sweepExhausted,
    earliestPendingDueAt: reminders.earliestPendingDueAt,
};

describe('reminders: scheduler timer', () => {
    let claims;
    beforeEach(() => {
        claims = [];
        reminders.claimNext = async () => { claims.push(Date.now()); return null; };
        reminders.deliver = async () => 'sent';
        reminders.sweepExhausted = async () => [];
        reminders.earliestPendingDueAt = async () => null;
    });
    afterEach(async () => {
        await scheduler.stopReminders();
        Object.assign(reminders, original);
    });

    test('wake before start does nothing', () => {
        scheduler.wake(new Date());
        assert.deepEqual(scheduler.schedulerState(), { started: false, running: false, armedAt: null });
    });

    test('start runs a tick, then sleeps at most a minute', async () => {
        const before = Date.now();
        await scheduler.startReminders({}, { adapter: {} });
        assert.equal(claims.length, 1);
        const { started, running, armedAt } = scheduler.schedulerState();
        assert.deepEqual([started, running], [true, false]);
        assert.ok(armedAt >= before + scheduler.MAX_SLEEP_MS - 50 && armedAt <= Date.now() + scheduler.MAX_SLEEP_MS, `${armedAt - before}`);
    });

    test('wake while idle brings the next tick forward, and a later wake changes nothing', async () => {
        await scheduler.startReminders({}, { adapter: {} });
        const armed = scheduler.schedulerState().armedAt;
        scheduler.wake(new Date(Date.now() + 10 * 60 * 1000));
        assert.equal(scheduler.schedulerState().armedAt, armed);
        scheduler.wake(new Date(Date.now() + 20));
        await sleep(80);
        assert.equal(claims.length, 2);
    });

    test('a wake during a tick re-arms for after it', async () => {
        let release;
        reminders.claimNext = async () => {
            claims.push(Date.now());
            if (claims.length === 1) await new Promise(resolve => { release = resolve; });
            return null;
        };
        const first = scheduler.startReminders({}, { adapter: {} });
        await sleep(10);
        assert.equal(scheduler.schedulerState().running, true);
        scheduler.wake(new Date(Date.now() + 20));
        release();
        await first;
        // without the wake the next tick would be a minute away
        assert.ok(scheduler.schedulerState().armedAt <= Date.now() + 25);
        await sleep(80);
        assert.equal(claims.length, 2);
    });

    test('a failed tick logs and re-arms for a minute', async () => {
        reminders.earliestPendingDueAt = async () => { throw new Error('mongo is down'); };
        const errors = [];
        const log = console.error;
        console.error = (...args) => errors.push(args.join(' '));
        try {
            await scheduler.startReminders({}, { adapter: {} });
        } finally {
            console.error = log;
        }
        assert.match(errors[0], /Reminder tick failed/);
        const { armedAt } = scheduler.schedulerState();
        assert.ok(armedAt > Date.now() + scheduler.MAX_SLEEP_MS - 100, `${armedAt - Date.now()}`);
    });

    test('stop waits for the delivery in flight, then claims nothing more and stays unarmed', async () => {
        // an endless supply of due reminders, each slow to deliver
        reminders.claimNext = async () => { claims.push(Date.now()); return { _id: `r${claims.length}`, attempts: 1 }; };
        let delivered = 0;
        reminders.deliver = async () => { await sleep(60); delivered++; return 'sent'; };
        reminders.earliestPendingDueAt = async () => new Date(); // would re-arm at once if allowed
        scheduler.startReminders({}, { adapter: {} });
        await sleep(20);
        await scheduler.stopReminders();
        const claimed = claims.length;
        assert.equal(claimed, 1);
        assert.equal(delivered, 1, 'the delivery in flight finished');
        await sleep(150);
        assert.equal(claims.length, claimed, 'claimed after stopReminders returned');
        assert.deepEqual(scheduler.schedulerState(), { started: false, running: false, armedAt: null });
    });
});
