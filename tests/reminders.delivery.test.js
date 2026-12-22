// Delivering reminders through a fake Discord, against a real mongod
const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { dbSkip, connectTestDb, disconnectTestDb } = require('./helpers/db');
const r = require('../lib/reminders');
const { runTickOnce, BATCH } = require('../lib/reminderScheduler');
const Reminder = require('../models/reminderSchema');

const MIN = 60 * 1000;
const NOW = Date.UTC(2027, 0, 5, 12, 0);
const I = 'instance-1';

// records every send; fail.channels / fail.users map an ID to the Discord error code to throw
function fakeAdapter() {
    const adapter = {
        sends: [],
        removed: [],
        fail: { channels: {}, users: {} },
        async sendToChannel(channelId, payload) {
            const code = adapter.fail.channels[channelId];
            if (code) throw Object.assign(new Error(`channel error ${code}`), { code });
            adapter.sends.push({ kind: 'channel', id: channelId, ...payload });
        },
        async sendDM(userId, payload) {
            const code = adapter.fail.users[userId];
            if (code) throw Object.assign(new Error(`dm error ${code}`), { code });
            adapter.sends.push({ kind: 'dm', id: userId, ...payload });
        },
        async removeButtons(channelId, messageId) {
            adapter.removed.push({ channelId, messageId });
        },
    };
    return adapter;
}

const make = overrides => Reminder.create({
    guildId: 'g1',
    channelId: 'chan1',
    creatorId: 'A',
    targets: ['A'],
    message: 'buy milk',
    delivery: 'channel',
    dueAt: new Date(NOW - 1000),
    createdAt: new Date(NOW - 30 * MIN),
    ...overrides,
});
// claim it like the scheduler would, then deliver it
async function claimAndDeliver(adapter, now = NOW) {
    const claimed = await r.claimNext(now, I);
    assert.ok(claimed, 'nothing to claim');
    const result = await r.deliver(claimed, adapter, { now, instanceId: I });
    return { result, doc: await Reminder.findById(claimed._id).lean() };
}

describe('reminders: delivery', { skip: dbSkip }, () => {
    let adapter;
    before(() => connectTestDb('reminder_delivery'));
    after(() => disconnectTestDb());
    beforeEach(async () => {
        await Reminder.deleteMany({});
        adapter = fakeAdapter();
    });

    test('a channel reminder: one send that pings exactly its people', async () => {
        await make({ targets: ['A', 'B'], roleId: 'R1', messageId: 'm1' });
        const { result, doc } = await claimAndDeliver(adapter);
        assert.equal(result, 'sent');
        assert.equal(adapter.sends.length, 1);
        assert.deepEqual([adapter.sends[0].kind, adapter.sends[0].id], ['channel', 'chan1']);
        assert.deepEqual(adapter.sends[0].allowedMentions, { parse: [], users: ['A', 'B'], roles: ['R1'] });
        assert.equal(doc.status, 'sent');
        assert.ok(doc.expireAt && doc.sentAt);
        assert.deepEqual(adapter.removed, [{ channelId: 'chan1', messageId: 'm1' }]);
    });

    test('channel gone: every user gets it by DM', async () => {
        adapter.fail.channels.chan1 = 10003;
        await make({ targets: ['A', 'B'] });
        const { result, doc } = await claimAndDeliver(adapter);
        assert.equal(result, 'sent');
        assert.deepEqual(adapter.sends.map(send => `${send.kind}:${send.id}`), ['dm:A', 'dm:B']);
        assert.ok(adapter.sends[0].content.startsWith("Ali couldn't reach the channel"));
        assert.match(doc.lastError, /sent by DM/);
    });

    test('channel gone, only a role left: the creator is DMed', async () => {
        adapter.fail.channels.chan1 = 50001;
        await make({ targets: [], roleId: 'R1' });
        await claimAndDeliver(adapter);
        assert.deepEqual(adapter.sends.map(send => `${send.kind}:${send.id}`), ['dm:A']);
    });

    test('channel gone and every DM shut: failed', async () => {
        adapter.fail.channels.chan1 = 10003;
        adapter.fail.users.A = 50007;
        adapter.fail.users.B = 50007;
        await make({ targets: ['A', 'B'], messageId: 'm1' });
        const { result, doc } = await claimAndDeliver(adapter);
        assert.equal(result, 'failed');
        assert.equal(doc.status, 'failed');
        assert.equal(doc.failReason, 'unreachable');
        assert.ok(doc.finishedAt && doc.expireAt);
        assert.equal(adapter.removed.length, 1);
    });

    test('one DM shut in the fallback still counts as sent', async () => {
        adapter.fail.channels.chan1 = 10003;
        adapter.fail.users.A = 50007;
        await make({ targets: ['A', 'B'] });
        assert.equal((await claimAndDeliver(adapter)).result, 'sent');
    });

    test('private, DMs shut, set in a server: a notice without the text, then failed', async () => {
        adapter.fail.users.A = 50007;
        await make({ delivery: 'dm', message: 'secret dentist' });
        const { result, doc } = await claimAndDeliver(adapter);
        assert.equal(result, 'failed');
        assert.equal(doc.status, 'failed');
        assert.equal(adapter.sends.length, 1);
        assert.deepEqual([adapter.sends[0].kind, adapter.sends[0].id], ['channel', 'chan1']);
        assert.ok(!adapter.sends[0].content.includes('secret'));
        assert.match(adapter.sends[0].content, /your DMs are shut/);
        assert.equal(doc.failReason, 'dms_closed');
    });

    test('private, DM failing transiently three times: failed, without blaming shut DMs', async () => {
        adapter.fail.users.A = 500;
        await make({ delivery: 'dm' });
        await claimAndDeliver(adapter);
        await claimAndDeliver(adapter, NOW + MIN);
        const { result, doc } = await claimAndDeliver(adapter, NOW + 6 * MIN);
        assert.equal(result, 'failed');
        assert.equal(doc.failReason, 'unreachable');
        assert.equal(adapter.sends.length, 1);
        assert.doesNotMatch(adapter.sends[0].content, /DMs are shut/);
        assert.match(adapter.sends[0].content, /couldn't get it to you by post/);
    });

    test('private, set in a DM: DMed, and nothing else if that fails', async () => {
        await make({ delivery: 'dm', guildId: null });
        assert.equal((await claimAndDeliver(adapter)).result, 'sent');
        assert.equal(adapter.sends[0].kind, 'dm');

        adapter = fakeAdapter();
        adapter.fail.users.A = 50007;
        await make({ delivery: 'dm', guildId: null });
        assert.equal((await claimAndDeliver(adapter)).result, 'failed');
        assert.equal(adapter.sends.length, 0);
    });

    test('a transient error retries with a backoff, then falls back on the third attempt', async () => {
        adapter.fail.channels.chan1 = 500;
        const reminder = await make();

        let { result, doc } = await claimAndDeliver(adapter);
        assert.equal(result, 'retry');
        assert.deepEqual([doc.status, doc.attempts, doc.dueAt.getTime()], ['pending', 1, NOW + MIN]);

        ({ result, doc } = await claimAndDeliver(adapter, NOW + MIN));
        assert.equal(result, 'retry');
        assert.deepEqual([doc.attempts, doc.dueAt.getTime()], [2, NOW + 6 * MIN]);

        ({ result, doc } = await claimAndDeliver(adapter, NOW + 6 * MIN));
        assert.equal(result, 'sent');
        assert.equal(doc.attempts, 3);
        assert.deepEqual(adapter.sends.map(send => `${send.kind}:${send.id}`), ['dm:A']);
        assert.equal(String(doc._id), String(reminder._id));
    });

    test('ten minutes late: the apology is in', async () => {
        await make({ dueAt: new Date(NOW - 10 * MIN) });
        await claimAndDeliver(adapter);
        assert.match(adapter.sends[0].content, /dozed off behind the stall/);
    });

    test('a claim taken over by another instance is not overwritten', async () => {
        await make();
        const claimed = await r.claimNext(NOW, I);
        await Reminder.updateOne({ _id: claimed._id }, { $set: { claimedBy: 'other' } });
        assert.equal(await r.deliver(claimed, adapter, { now: NOW, instanceId: I }), 'sent');
        assert.equal((await Reminder.findById(claimed._id).lean()).status, 'sending');
    });

    describe('tick', () => {
        test('delivers what is due and leaves the rest', async () => {
            await make({ creatorId: 'A', targets: ['A'] });
            await make({ creatorId: 'B', targets: ['B'], dueAt: new Date(NOW - 5 * MIN) });
            await make({ creatorId: 'C', targets: ['C'], dueAt: new Date(NOW - 2 * MIN) });
            const future = await make({ creatorId: 'D', targets: ['D'], dueAt: new Date(NOW + 30 * 1000) });

            const { handled, delay } = await runTickOnce(adapter, { now: NOW, instanceId: I });
            assert.equal(handled, 3);
            assert.equal(delay, 30 * 1000);
            // oldest first
            assert.deepEqual(adapter.sends.map(send => send.allowedMentions.users[0]), ['B', 'C', 'A']);
            assert.equal((await Reminder.findById(future._id).lean()).status, 'pending');
        });

        test('a full batch comes back a second later', async () => {
            await Reminder.insertMany(Array.from({ length: BATCH + 2 }, (_, i) => ({
                channelId: 'chan1', creatorId: `U${i}`, targets: [`U${i}`], message: 'hi', dueAt: new Date(NOW - MIN),
            })));
            let tick = await runTickOnce(adapter, { now: NOW, instanceId: I });
            assert.deepEqual([tick.handled, tick.delay], [BATCH, 1000]);
            tick = await runTickOnce(adapter, { now: NOW, instanceId: I });
            assert.deepEqual([tick.handled, tick.delay], [2, 60 * 1000]);
        });

        test('sweeps exhausted claims and takes their buttons off', async () => {
            await make({ status: 'sending', claimedAt: new Date(NOW - 10 * MIN), attempts: 3, messageId: 'm9' });
            await runTickOnce(adapter, { now: NOW, instanceId: I });
            assert.deepEqual(adapter.removed, [{ channelId: 'chan1', messageId: 'm9' }]);
            assert.equal((await Reminder.findOne({ messageId: 'm9' }).lean()).status, 'failed');
        });
    });
});
