// Creating, claiming, cancelling, joining and leaving reminders against a real mongod
const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { dbSkip, connectTestDb, disconnectTestDb } = require('./helpers/db');
const r = require('../lib/reminders');
const Reminder = require('../models/reminderSchema');

const G = 'guild1';
const MIN = 60 * 1000;
const NOW = Date.UTC(2027, 0, 5, 12, 0);

const fields = (overrides = {}) => ({
    guildId: G,
    channelId: 'chan1',
    creatorId: 'A',
    targets: [],
    message: 'buy milk',
    whenInput: '10m',
    delivery: 'channel',
    dueAt: new Date(NOW + 10 * MIN),
    ...overrides,
});
const make = async overrides => {
    const { reminder, error } = await r.createReminder(fields(overrides));
    assert.ok(reminder, `create failed: ${error}`);
    return reminder;
};
// a reminder written straight to the collection, any status
const insert = overrides => Reminder.create({ ...fields(), targets: ['A'], ...overrides });
const statusOf = async id => (await Reminder.findById(id).lean()).status;

describe('reminders: database', { skip: dbSkip }, () => {
    before(() => connectTestDb('reminders'));
    after(() => disconnectTestDb());
    beforeEach(() => Reminder.deleteMany({}));

    describe('create', () => {
        test('the creator comes first in targets, without duplicates', async () => {
            const reminder = await make({ targets: ['B', 'A', 'C', 'B'] });
            assert.deepEqual(reminder.targets, ['A', 'B', 'C']);
            assert.equal(reminder.status, 'pending');
            assert.equal(reminder.expireAt, null);
        });

        test('the 26th pending reminder of one user is refused', async () => {
            for (let i = 0; i < r.MAX_PENDING_PER_USER; i++) await make({ guildId: `g${i}` });
            // finished ones don't count
            await insert({ creatorId: 'A', status: 'sent' });
            assert.equal((await r.createReminder(fields())).error, 'user_limit');
            assert.ok((await r.createReminder(fields({ creatorId: 'B' }))).reminder);
        });

        test('a full server is refused', async () => {
            for (const creatorId of ['A', 'B', 'C']) await make({ creatorId });
            const limits = { perGuild: 3 };
            assert.equal((await r.createReminder(fields({ creatorId: 'D' }), { limits })).error, 'guild_limit');
            assert.ok((await r.createReminder(fields({ creatorId: 'D', guildId: 'other' }), { limits })).reminder);
            // a DM reminder has no server to fill
            assert.ok((await r.createReminder(fields({ creatorId: 'D', guildId: null }), { limits })).reminder);
        });

        test('more than 25 targets is refused', async () => {
            const targets = Array.from({ length: 25 }, (_, i) => `U${i}`);
            assert.equal((await r.createReminder(fields({ targets }))).error, 'too_many_targets');
        });

        test('a message over 1000 characters is rejected by the model', async () => {
            await assert.rejects(r.createReminder(fields({ message: 'x'.repeat(1001) })));
        });
    });

    describe('claim', () => {
        test('five concurrent claims on one due reminder: exactly one wins', async () => {
            const reminder = await make({ dueAt: new Date(NOW - MIN) });
            const claims = await Promise.all(['i1', 'i2', 'i3', 'i4', 'i5'].map(id => r.claimNext(NOW, id)));
            const winners = claims.filter(Boolean);
            assert.equal(winners.length, 1);
            assert.equal(String(winners[0]._id), String(reminder._id));
            assert.equal(winners[0].status, 'sending');
            assert.equal(winners[0].attempts, 1);
        });

        test('a reminder that is not due yet is left alone', async () => {
            await make({ dueAt: new Date(NOW + MIN) });
            assert.equal(await r.claimNext(NOW, 'i1'), null);
        });

        test('a stale claim is taken over, a fresh one is not, an exhausted one is swept', async () => {
            const stale = await insert({ status: 'sending', claimedBy: 'dead', claimedAt: new Date(NOW - 6 * MIN), attempts: 1, dueAt: new Date(NOW - 10 * MIN) });
            await insert({ status: 'sending', claimedBy: 'busy', claimedAt: new Date(NOW - MIN), attempts: 1, dueAt: new Date(NOW - 20 * MIN) });
            const exhausted = await insert({ status: 'sending', claimedBy: 'dead', claimedAt: new Date(NOW - 6 * MIN), attempts: 3, dueAt: new Date(NOW - 30 * MIN) });

            const claimed = await r.claimNext(NOW, 'i1');
            assert.equal(String(claimed._id), String(stale._id));
            assert.equal(claimed.attempts, 2);
            assert.equal(claimed.claimedBy, 'i1');
            assert.equal(await r.claimNext(NOW, 'i1'), null);

            const swept = await r.sweepExhausted(NOW);
            assert.deepEqual(swept.map(doc => String(doc._id)), [String(exhausted._id)]);
            const failed = await Reminder.findById(exhausted._id).lean();
            assert.equal(failed.status, 'failed');
            assert.equal(failed.failReason, 'gave_up');
            assert.ok(failed.expireAt && failed.finishedAt);
        });

        test('oldest due first', async () => {
            const later = await make({ dueAt: new Date(NOW - MIN) });
            const sooner = await make({ creatorId: 'B', dueAt: new Date(NOW - 5 * MIN) });
            assert.equal(String((await r.claimNext(NOW, 'i1'))._id), String(sooner._id));
            assert.equal(String((await r.claimNext(NOW, 'i1'))._id), String(later._id));
        });

        test('status changes need the claim', async () => {
            await make({ dueAt: new Date(NOW - MIN) });
            const claimed = await r.claimNext(NOW, 'i1');
            assert.equal(await r.markSent(claimed, 'someone-else', { now: NOW }), false);
            assert.equal(await statusOf(claimed._id), 'sending');
            assert.equal(await r.markSent(claimed, 'i1', { now: NOW }), true);
            const sent = await Reminder.findById(claimed._id).lean();
            assert.equal(sent.status, 'sent');
            assert.equal(sent.sentAt.getTime(), NOW);
            assert.equal(sent.expireAt.getTime(), NOW + r.KEEP_FINISHED_MS);
        });

        test('retryLater puts it back with a backoff', async () => {
            await make({ dueAt: new Date(NOW - MIN) });
            const claimed = await r.claimNext(NOW, 'i1');
            assert.equal(await r.retryLater(claimed, 'i1', new Error('503'), NOW), true);
            const back = await Reminder.findById(claimed._id).lean();
            assert.equal(back.status, 'pending');
            assert.equal(back.dueAt.getTime(), NOW + r.BACKOFF_MS[0]);
            assert.equal(back.claimedBy, null);
            assert.equal(back.lastError, '503');
            // the second retry waits longer
            const again = await r.claimNext(NOW + r.BACKOFF_MS[0], 'i1');
            await r.retryLater(again, 'i1', new Error('503'), NOW + r.BACKOFF_MS[0]);
            assert.equal((await Reminder.findById(claimed._id).lean()).dueAt.getTime(), NOW + r.BACKOFF_MS[0] + r.BACKOFF_MS[1]);
        });

        test('earliestPendingDueAt ignores everything but pending', async () => {
            assert.equal(await r.earliestPendingDueAt(), null);
            await insert({ status: 'sent', dueAt: new Date(NOW - 50 * MIN) });
            await insert({ status: 'sending', dueAt: new Date(NOW - 40 * MIN) });
            await make({ dueAt: new Date(NOW + 30 * MIN) });
            await make({ creatorId: 'B', dueAt: new Date(NOW + 20 * MIN) });
            assert.equal((await r.earliestPendingDueAt()).getTime(), NOW + 20 * MIN);
        });
    });

    describe('cancel', () => {
        test('pending becomes cancelled, once', async () => {
            const reminder = await make();
            const cancelled = await r.cancelReminder(reminder._id, 'A', { now: NOW });
            assert.equal(cancelled.status, 'cancelled');
            assert.equal(cancelled.cancelledBy, 'A');
            assert.equal(cancelled.expireAt.getTime(), NOW + r.KEEP_FINISHED_MS);
            assert.equal(await r.cancelReminder(reminder._id, 'A'), null);
        });

        test('a claimed reminder can no longer be cancelled', async () => {
            const reminder = await make({ dueAt: new Date(NOW - MIN) });
            await r.claimNext(NOW, 'i1');
            assert.equal(await r.cancelReminder(reminder._id, 'A'), null);
            assert.equal(await statusOf(reminder._id), 'sending');
        });
    });

    describe('join', () => {
        test('joined, then already', async () => {
            const reminder = await make();
            const joined = await r.joinReminder(reminder._id, 'B');
            assert.equal(joined.status, 'joined');
            assert.deepEqual(joined.reminder.targets, ['A', 'B']);
            assert.equal((await r.joinReminder(reminder._id, 'B')).status, 'already');
            assert.equal((await r.joinReminder(reminder._id, 'A')).status, 'already');
        });

        test('full at 25, even with joins racing', async () => {
            const targets = Array.from({ length: 19 }, (_, i) => `U${i}`); // 20 with the creator
            const reminder = await make({ targets });
            const results = await Promise.all(Array.from({ length: 20 }, (_, i) => r.joinReminder(reminder._id, `J${i}`)));
            assert.equal(results.filter(result => result.status === 'joined').length, 5);
            assert.equal(results.filter(result => result.status === 'full').length, 15);
            assert.equal((await Reminder.findById(reminder._id).lean()).targets.length, 25);
        });

        test('private and finished reminders', async () => {
            const secret = await make({ delivery: 'dm' });
            assert.equal((await r.joinReminder(secret._id, 'B')).status, 'private');
            const sent = await insert({ status: 'sent' });
            assert.equal((await r.joinReminder(sent._id, 'B')).status, 'gone');
            assert.equal((await r.joinReminder('0123456789abcdef01234567', 'B')).status, 'gone');
        });
    });

    describe('leave', () => {
        test('left, then not on it', async () => {
            const reminder = await make({ targets: ['B'] });
            const left = await r.leaveReminder(reminder._id, 'B');
            assert.equal(left.status, 'left');
            assert.deepEqual(left.reminder.targets, ['A']);
            assert.equal((await r.leaveReminder(reminder._id, 'B')).status, 'not_on');
        });

        test('the creator can leave their own group reminder', async () => {
            const reminder = await make({ targets: ['B'] });
            assert.equal((await r.leaveReminder(reminder._id, 'A')).status, 'left');
            assert.equal(await statusOf(reminder._id), 'pending');
        });

        test('the last one out of a role-less reminder cancels it', async () => {
            const reminder = await make();
            const result = await r.leaveReminder(reminder._id, 'A', { now: NOW });
            assert.equal(result.status, 'left_and_cancelled');
            assert.equal(result.reminder.status, 'cancelled');
            assert.ok(result.reminder.expireAt);
        });

        test('with a role it keeps running', async () => {
            const reminder = await make({ roleId: 'R1' });
            assert.equal((await r.leaveReminder(reminder._id, 'A')).status, 'left');
            assert.equal(await statusOf(reminder._id), 'pending');
        });

        test('a finished reminder is gone', async () => {
            const sent = await insert({ status: 'sent' });
            assert.equal((await r.leaveReminder(sent._id, 'A')).status, 'gone');
        });
    });

    test('listForUser: created, on, and recent failures only', async () => {
        const mine = await make({ dueAt: new Date(NOW + 20 * MIN) });
        const mineSooner = await make({ guildId: 'other', dueAt: new Date(NOW + 10 * MIN) });
        const onIt = await make({ creatorId: 'B', targets: ['A'] });
        await make({ creatorId: 'B', guildId: 'other', targets: ['A'] }); // another server
        await make({ creatorId: 'B' }); // not on it
        const failed = await insert({ status: 'failed', finishedAt: new Date(NOW - 24 * 3600 * 1000) });
        await insert({ status: 'failed', finishedAt: new Date(NOW - 8 * 24 * 3600 * 1000) }); // too old
        await insert({ status: 'sent', finishedAt: new Date(NOW) });

        const list = await r.listForUser('A', G, { now: NOW });
        const ids = docs => docs.map(doc => String(doc._id));
        assert.deepEqual(ids(list.created), [String(mineSooner._id), String(mine._id)]);
        assert.deepEqual(ids(list.on), [String(onIt._id)]);
        assert.deepEqual(ids(list.failed), [String(failed._id)]);

        const inDM = await r.listForUser('A', null, { now: NOW });
        assert.equal(inDM.on.length, 0);
        assert.equal(inDM.created.length, 2);
    });

    test('the TTL index deletes finished reminders', async () => {
        const indexes = await Reminder.collection.indexes();
        const ttl = indexes.find(index => index.key.expireAt === 1);
        assert.ok(ttl, 'no expireAt index');
        assert.equal(ttl.expireAfterSeconds, 0);
    });
});
