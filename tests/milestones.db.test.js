// Milestone detection, announcements and admin edits, against a real mongod (see tests/helpers/db.js)
const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { dbSkip, connectTestDb, disconnectTestDb } = require('./helpers/db');
const s = require('../lib/smooches');
const m = require('../lib/milestones'); // registers the balance-change listener
const Wallet = require('../models/walletSchema');
const Ledger = require('../models/smoochLedgerSchema');
const GuildConfig = require('../models/guildConfigSchema');
const MilestoneReached = require('../models/milestoneReachedSchema');

const G = 'guild1';

// a channel that keeps what it was sent, or throws when told to
function fakeChannel(id, { fail = false } = {}) {
    const sent = [];
    return {
        id,
        sent,
        isTextBased: () => true,
        send: async payload => {
            if (fail) throw new Error(`no talking in ${id}`);
            sent.push(payload);
            return {};
        },
    };
}

// shaped like an interaction, as far as flushMilestones cares
function fakeSource({ channel = fakeChannel('c1'), channels = {} } = {}) {
    return {
        guildId: G,
        channelId: channel.id,
        channel,
        client: {
            channels: { fetch: async id => channels[id] ?? null },
            users: { fetch: async id => ({ displayName: `name_${id}` }) },
        },
    };
}

const records = (filter = {}) => MilestoneReached.find({ guildId: G, ...filter }).sort({ amount: 1 }).lean();
const amounts = list => list.map(record => record.amount);
// a purse that was already this full before milestones existed
const seedWallet = (userId, balance) => Wallet.create({ guildId: G, userId, balance });

describe('milestones', { skip: dbSkip }, () => {
    before(() => connectTestDb('milestones'));
    after(async () => {
        m._unsubscribe();
        await disconnectTestDb();
    });
    beforeEach(() => Promise.all([Wallet, Ledger, GuildConfig, MilestoneReached].map(model => model.deleteMany({}))));

    describe('detection and flushing', () => {
        test('a crossing is owed, then announced once', async () => {
            await s.getWallet(G, 'u1');
            await s.credit(G, 'u1', 60, 'admin');
            const [record, ...rest] = await records();
            assert.equal(rest.length, 0);
            assert.equal(record.amount, 100);
            assert.equal(record.userId, 'u1');
            assert.equal(record.silent, false);
            assert.equal(record.announcedAt, null);
            assert.equal(record.balanceThen, 110);
            assert.equal(record.reason, 'admin');
            assert.equal(record.label, 'A Jingling Pouch');

            const source = fakeSource();
            await m.flushMilestones(source);
            const sent = source.channel.sent;
            assert.equal(sent.length, 1);
            assert.match(sent[0].content, /<@u1>/);
            assert.match(sent[0].content, /100 S/);
            assert.deepEqual(sent[0].allowedMentions, { users: ['u1'] });
            assert.ok((await records())[0].announcedAt instanceof Date);

            await m.flushMilestones(source);
            assert.equal(sent.length, 1);
        });

        test('a big jump: three records in one batch, one block', async () => {
            await s.getWallet(G, 'u2');
            await s.credit(G, 'u2', 550, 'award');
            const reached = await records();
            assert.deepEqual(amounts(reached), [100, 250, 500]);
            assert.equal(new Set(reached.map(record => record.batch)).size, 1);
            assert.ok(reached[0].batch);

            const source = fakeSource();
            await m.flushMilestones(source);
            assert.equal(source.channel.sent.length, 1);
            const { content } = source.channel.sent[0];
            assert.match(content, /Silk Trader/);
            assert.match(content, /-# On the way there you also passed 100 S and 250 S\./);
        });

        test('{name} and {balance} are filled in', async () => {
            await m.addMilestone(G, { amount: 60, label: 'Sixty', message: '{name}|{balance}|{label}|{amount}' });
            await s.getWallet(G, 'u_n');
            await s.credit(G, 'u_n', 15, 'award');
            const source = fakeSource();
            await m.flushMilestones(source);
            assert.equal(source.channel.sent[0].content, 'name\\_u\\_n|65 S|Sixty|60 S');
        });

        test('dropping below and climbing back is not celebrated again', async () => {
            await s.getWallet(G, 'u3');
            await s.credit(G, 'u3', 550, 'award');
            await m.flushMilestones(fakeSource());
            await s.debit(G, 'u3', 200, 'bet_place');
            await s.credit(G, 'u3', 200, 'bet_payout');
            assert.equal((await records()).length, 3);
            const source = fakeSource();
            await m.flushMilestones(source);
            assert.equal(source.channel.sent.length, 0);
        });

        test('a bet and its refund: the debit records quietly, the refund owes nothing', async () => {
            await seedWallet('u4', 520);
            await s.debit(G, 'u4', 100, 'bet_place');
            const quiet = await records();
            assert.deepEqual(amounts(quiet), [100, 250, 500]);
            assert.ok(quiet.every(record => record.silent && record.reason === 'sync' && record.batch === null));
            await s.credit(G, 'u4', 100, 'bet_refund');
            assert.equal((await records({ silent: false })).length, 0);
            const source = fakeSource();
            await m.flushMilestones(source);
            assert.equal(source.channel.sent.length, 0);
        });

        test('10 concurrent credits across 500 S make exactly one record', async () => {
            await seedWallet('u5', 480);
            await Promise.all(Array.from({ length: 10 }, () => s.credit(G, 'u5', 50, 'award')));
            assert.equal((await records({ amount: 500 })).length, 1);
            assert.equal((await Wallet.findOne({ guildId: G, userId: 'u5' }).lean()).balance, 980);
        });

        test('two flushes at once send one message in total', async () => {
            await s.getWallet(G, 'u6');
            await s.credit(G, 'u6', 60, 'award');
            const source = fakeSource();
            await Promise.all([m.flushMilestones(source), m.flushMilestones(source)]);
            assert.equal(source.channel.sent.length, 1);
        });

        test('a claim that fails leaves only its own record owed; the rest go out', async t => {
            t.mock.method(console, 'error', () => {});
            for (const userId of ['f1', 'f2', 'f3']) await s.credit(G, userId, 60, 'award');
            const original = MilestoneReached.findOneAndUpdate;
            let calls = 0;
            t.mock.method(MilestoneReached, 'findOneAndUpdate', function (...args) {
                calls++;
                if (calls === 2) return { lean: () => Promise.reject(new Error('boom')) };
                return original.apply(this, args);
            });
            const source = fakeSource();
            await m.flushMilestones(source);
            MilestoneReached.findOneAndUpdate.mock.restore();

            assert.equal(source.channel.sent.length, 1);
            const announced = (await records()).filter(record => record.announcedAt);
            assert.equal(announced.length, 2);
            for (const record of announced) assert.match(source.channel.sent[0].content, new RegExp(`<@${record.userId}>`));
            // the one that failed is still owed, and the next flush delivers it
            const again = fakeSource();
            await m.flushMilestones(again);
            assert.equal(again.channel.sent.length, 1);
            assert.equal((await records({ announcedAt: null })).length, 0);
        });

        test('a batch that can only be partly claimed is handed back whole', async t => {
            t.mock.method(console, 'error', () => {});
            await s.getWallet(G, 'pb');
            await s.credit(G, 'pb', 550, 'award');
            const original = MilestoneReached.findOneAndUpdate;
            let calls = 0;
            t.mock.method(MilestoneReached, 'findOneAndUpdate', function (...args) {
                calls++;
                if (calls === 2) return { lean: () => Promise.reject(new Error('boom')) };
                return original.apply(this, args);
            });
            const source = fakeSource();
            await m.flushMilestones(source);
            MilestoneReached.findOneAndUpdate.mock.restore();
            assert.equal(source.channel.sent.length, 0);
            assert.equal((await records({ announcedAt: null })).length, 3);

            const again = fakeSource();
            await m.flushMilestones(again);
            assert.equal(again.channel.sent.length, 1);
            assert.match(again.channel.sent[0].content, /also passed 100 S and 250 S/);
        });

        test('a claim that was written but still failed is undone with the rest of its batch', async t => {
            t.mock.method(console, 'error', () => {});
            // call 1 claims the lead, calls 2-3 the others: break the lead once, then another
            for (const failingCall of [1, 2]) {
                await MilestoneReached.deleteMany({});
                await Wallet.deleteMany({});
                await s.getWallet(G, 'wf');
                await s.credit(G, 'wf', 550, 'award');
                const original = MilestoneReached.findOneAndUpdate;
                let calls = 0;
                const mock = t.mock.method(MilestoneReached, 'findOneAndUpdate', function (...args) {
                    calls++;
                    const query = original.apply(this, args);
                    if (calls !== failingCall) return query;
                    // Mongo applies it, but the answer never arrives
                    return { lean: () => query.lean().then(() => { throw new Error('timed out'); }) };
                });
                const source = fakeSource();
                await m.flushMilestones(source);
                mock.mock.restore();
                assert.equal(source.channel.sent.length, 0, `call ${failingCall}`);
                assert.equal((await records({ announcedAt: null })).length, 3, `call ${failingCall}`);

                const again = fakeSource();
                await m.flushMilestones(again);
                assert.equal(again.channel.sent.length, 1);
                assert.match(again.channel.sent[0].content, /also passed 100 S and 250 S/);
            }
        });

        test('a batch whose lead another flush took is left to that flush', async () => {
            await s.getWallet(G, 'lead');
            await s.credit(G, 'lead', 550, 'award');
            await MilestoneReached.updateOne({ guildId: G, userId: 'lead', amount: 500 }, { $set: { announcedAt: new Date() } });
            const source = fakeSource();
            await m.flushMilestones(source);
            assert.equal(source.channel.sent.length, 0);
        });

        test('two flushes at once never split a batch', async () => {
            for (let round = 0; round < 5; round++) {
                await MilestoneReached.deleteMany({});
                await Wallet.deleteMany({});
                await s.getWallet(G, 'split');
                await s.credit(G, 'split', 550, 'award');
                const one = fakeSource();
                const two = fakeSource();
                await Promise.all([m.flushMilestones(one), m.flushMilestones(two)]);
                const sent = [...one.channel.sent, ...two.channel.sent];
                assert.equal(sent.length, 1, `round ${round}`);
                assert.match(sent[0].content, /also passed 100 S and 250 S/);
            }
        });

        test('the welcome purse can cross a milestone', async () => {
            await m.addMilestone(G, { amount: 50 });
            await s.getWallet(G, 'new');
            const [record] = await records({ userId: 'new' });
            assert.equal(record.amount, 50);
            assert.equal(record.reason, 'welcome');
            assert.equal(record.silent, false);
            assert.equal(record.label, '50 S');
        });

        test('switched off: nothing is recorded; switched back on: only quiet records', async () => {
            await m.setMilestonesEnabled(G, false);
            await s.getWallet(G, 'u7');
            await s.credit(G, 'u7', 60, 'award');
            assert.equal((await records()).length, 0);

            await m.setMilestonesEnabled(G, true);
            await s.credit(G, 'u7', 1, 'award');
            const quiet = await records();
            assert.deepEqual(amounts(quiet), [100]);
            assert.equal(quiet[0].silent, true);
        });

        test('switched off: owed celebrations are not flushed', async () => {
            await s.getWallet(G, 'u7b');
            await s.credit(G, 'u7b', 60, 'award');
            await m.setMilestonesEnabled(G, false);
            const source = fakeSource();
            await m.flushMilestones(source);
            assert.equal(source.channel.sent.length, 0);
            assert.equal((await records())[0].announcedAt, null);
        });

        test('with pings off the member is mentioned but not pinged', async () => {
            await m.setMilestonePings(G, 'u8', false);
            await s.credit(G, 'u8', 60, 'award');
            const source = fakeSource();
            await m.flushMilestones(source);
            assert.match(source.channel.sent[0].content, /<@u8>/);
            assert.deepEqual(source.channel.sent[0].allowedMentions, { users: [] });
        });

        test('several members in one flush: one message, each pinged unless they opted out', async () => {
            await m.setMilestonePings(G, 'quiet', false);
            for (const userId of ['a', 'quiet', 'b']) await s.credit(G, userId, 60, 'award');
            const source = fakeSource();
            await m.flushMilestones(source);
            assert.equal(source.channel.sent.length, 1);
            const [message] = source.channel.sent;
            assert.equal(message.content.split('\n\n').length, 3);
            assert.deepEqual(message.allowedMentions.users.sort(), ['a', 'b']);
        });

        test('a removed milestone is not announced', async () => {
            await s.getWallet(G, 'u9');
            await s.credit(G, 'u9', 60, 'award');
            await m.removeMilestone(G, 100);
            const source = fakeSource();
            await m.flushMilestones(source);
            assert.equal(source.channel.sent.length, 0);
        });
    });

    describe('a flush for one member', () => {
        test("takes that member's own celebrations", async () => {
            await s.getWallet(G, 'me');
            await s.credit(G, 'me', 60, 'award');
            const source = fakeSource();
            await m.flushMilestones(source, { userId: 'me' });
            assert.equal(source.channel.sent.length, 1);
        });

        test("leaves someone else's fresh celebration to its own command", async () => {
            await s.getWallet(G, 'other');
            await s.credit(G, 'other', 60, 'award');
            const mine = fakeSource();
            await m.flushMilestones(mine, { userId: 'me' });
            assert.equal(mine.channel.sent.length, 0);
            const theirs = fakeSource();
            await m.flushMilestones(theirs);
            assert.match(theirs.channel.sent[0].content, /<@other>/);
        });

        test('takes anyone\'s celebration left over for more than 30 seconds', async () => {
            await MilestoneReached.create({
                guildId: G, userId: 'other', amount: 100, label: 'A Jingling Pouch',
                reachedAt: new Date(Date.now() - 31 * 1000), balanceThen: 110, reason: 'award', batch: 'stray',
            });
            const source = fakeSource();
            await m.flushMilestones(source, { userId: 'me' });
            assert.equal(source.channel.sent.length, 1);
            assert.match(source.channel.sent[0].content, /<@other>/);
        });
    });

    describe('where announcements go', () => {
        const owe = async userId => {
            await s.getWallet(G, userId);
            await s.credit(G, userId, 60, 'award');
        };

        test('the configured channel', async () => {
            await m.setMilestoneChannel(G, 'c2');
            await owe('t1');
            const c2 = fakeChannel('c2');
            const source = fakeSource({ channels: { c2 } });
            await m.flushMilestones(source);
            assert.equal(c2.sent.length, 1);
            assert.equal(source.channel.sent.length, 0);
        });

        test('a configured channel that is gone falls back to the command channel', async t => {
            t.mock.method(console, 'error', () => {});
            await m.setMilestoneChannel(G, 'c2');
            await owe('t2');
            const source = fakeSource();
            await m.flushMilestones(source);
            assert.equal(source.channel.sent.length, 1);
        });

        test('a configured channel that refuses falls back to the command channel', async t => {
            t.mock.method(console, 'error', () => {});
            await m.setMilestoneChannel(G, 'c2');
            await owe('t3');
            const source = fakeSource({ channels: { c2: fakeChannel('c2', { fail: true }) } });
            await m.flushMilestones(source);
            assert.equal(source.channel.sent.length, 1);
        });

        test('no channel takes it: the celebration stays owed', async t => {
            t.mock.method(console, 'error', () => {});
            await owe('t4');
            await m.flushMilestones(fakeSource({ channel: fakeChannel('c1', { fail: true }) }));
            const [record] = await records();
            assert.equal(record.announcedAt, null);
            // and the next flush that can send delivers it
            const source = fakeSource();
            await m.flushMilestones(source);
            assert.equal(source.channel.sent.length, 1);
        });

        test('the channel is fetched when the source has only its id', async () => {
            await owe('t5');
            const c1 = fakeChannel('c1');
            const source = { ...fakeSource({ channels: { c1 } }), channel: null };
            await m.flushMilestones(source);
            assert.equal(c1.sent.length, 1);
        });

        test('a flush never throws', async t => {
            t.mock.method(console, 'error', () => {});
            await owe('t6');
            const broken = { guildId: G, channelId: 'c1', channel: null, client: null };
            await m.flushMilestones(broken);
            await m.flushMilestones(null);
            assert.equal((await records())[0].announcedAt, null);
        });
    });

    describe('owed celebrations', () => {
        test('an old owed record is not flushed, but takeOwedFor hands it over once', async () => {
            await MilestoneReached.create({
                guildId: G, userId: 'old', amount: 500, label: 'Silk Trader',
                reachedAt: new Date(Date.now() - 11 * 60 * 1000), balanceThen: 510, reason: 'award', batch: 'b1',
            });
            const source = fakeSource();
            await m.flushMilestones(source);
            assert.equal(source.channel.sent.length, 0);

            const owed = await m.takeOwedFor(G, 'old');
            assert.deepEqual(amounts(owed), [500]);
            assert.equal(owed[0].label, 'Silk Trader');
            assert.deepEqual(await m.takeOwedFor(G, 'old'), []);
        });

        test('takeOwedFor leaves fresh crossings to the flush', async () => {
            await s.getWallet(G, 'fresh');
            await s.credit(G, 'fresh', 60, 'award');
            assert.deepEqual(await m.takeOwedFor(G, 'fresh'), []);
            const source = fakeSource();
            await m.flushMilestones(source);
            assert.equal(source.channel.sent.length, 1);
        });

        test('takeOwedFor skips removed milestones and uses current labels', async () => {
            const reachedAt = new Date(Date.now() - 60 * 60 * 1000);
            for (const amount of [100, 250]) {
                await MilestoneReached.create({ guildId: G, userId: 'v', amount, label: 'old', reachedAt, balanceThen: 300, batch: `b${amount}` });
            }
            await m.removeMilestone(G, 250);
            const owed = await m.takeOwedFor(G, 'v');
            assert.deepEqual(owed.map(record => [record.amount, record.label]), [[100, 'A Jingling Pouch']]);
        });
    });

    describe('admin edits', () => {
        test('add: duplicate, then full at 26', async () => {
            assert.deepEqual(await m.addMilestone(G, { amount: 500 }), { error: 'duplicate' });
            for (let i = 1; i <= 18; i++) {
                const result = await m.addMilestone(G, { amount: 20000 + i });
                assert.equal(result.ok, true, `milestone ${i}`);
            }
            assert.deepEqual(await m.addMilestone(G, { amount: 99999 }), { error: 'full' });
            assert.equal((await m.getMilestoneConfig(G)).entries.length, 25);
        });

        test('two adds at once on a fresh server both land, next to the defaults', async () => {
            const results = await Promise.all([m.addMilestone(G, { amount: 300 }), m.addMilestone(G, { amount: 700 })]);
            assert.ok(results.every(result => result.ok));
            const config = await m.getMilestoneConfig(G);
            assert.equal(config.isDefault, false);
            assert.deepEqual(config.entries.map(entry => entry.amount), [100, 250, 300, 500, 700, 1000, 2500, 5000, 10000]);
        });

        test('add below existing balances backfills them quietly', async () => {
            await seedWallet('rich1', 800);
            await seedWallet('rich2', 750);
            await seedWallet('poor', 100);
            const result = await m.addMilestone(G, { amount: 750, label: '  Velvet Merchant ', message: '{user} hit {amount}!\\nWow' });
            assert.deepEqual(result, {
                ok: true,
                entry: { amount: 750, label: 'Velvet Merchant', message: '{user} hit {amount}!\nWow', metric: 'balance' },
                backfilled: 2,
            });
            const backfilled = await records({ amount: 750 });
            assert.deepEqual(backfilled.map(record => record.userId).sort(), ['rich1', 'rich2']);
            assert.ok(backfilled.every(record => record.silent && record.reason === 'backfill' && record.batch === null));
            assert.deepEqual((await m.countReached(G)).get(750), 2);
            const source = fakeSource();
            await m.flushMilestones(source);
            assert.equal(source.channel.sent.length, 0);
        });

        test('remove keeps the records, and adding back leaves them alone', async () => {
            await seedWallet('keeper', 800);
            await m.addMilestone(G, { amount: 750 });
            const [first] = await records({ amount: 750 });
            assert.deepEqual(await m.removeMilestone(G, 750), { ok: true });
            assert.equal((await records({ amount: 750 })).length, 1);
            assert.deepEqual(await m.removeMilestone(G, 750), { error: 'unknown' });
            await m.addMilestone(G, { amount: 750 });
            const [again] = await records({ amount: 750 });
            assert.deepEqual(again, first);
        });

        test('edit changes the label and message, or goes back to the generic one', async () => {
            const edited = await m.editMilestone(G, 500, { label: 'Silk Queen', message: '{user}!' });
            assert.deepEqual(edited, { ok: true, entry: { amount: 500, label: 'Silk Queen', message: '{user}!' } });
            const reset = await m.editMilestone(G, 500, { message: '' });
            assert.deepEqual(reset.entry, { amount: 500, label: 'Silk Queen', message: '' });
        });

        test('edit refusals', async () => {
            assert.deepEqual(await m.editMilestone(G, 750, { label: 'x' }), { error: 'unknown' });
            assert.deepEqual(await m.editMilestone(G, 500, {}), { error: 'nothing' });
            assert.deepEqual(await m.editMilestone(G, 500, { label: '   ' }), { error: 'label', detail: 40 });
            // nothing was refused into existence
            assert.equal(await GuildConfig.countDocuments({ guildId: G }), 0);
        });

        test('templates are checked before anything is saved', async () => {
            assert.deepEqual(await m.addMilestone(G, { amount: 300, message: '{user} beat {winner}' }), { error: 'placeholder', detail: 'winner' });
            assert.deepEqual(await m.addMilestone(G, { amount: 300, message: 'hey @everyone' }), { error: 'mention', detail: '@everyone' });
            assert.deepEqual(await m.addMilestone(G, { amount: 300, message: 'x'.repeat(301) }), { error: 'length', detail: 300 });
            assert.deepEqual(await m.addMilestone(G, { amount: 300, label: 'x'.repeat(41) }), { error: 'label', detail: 40 });
            assert.deepEqual(await m.addMilestone(G, { amount: 0 }), { error: 'amount', detail: 1000000 });
            assert.deepEqual(await m.addMilestone(G, { amount: 1000001 }), { error: 'amount', detail: 1000000 });
            assert.deepEqual(await m.editMilestone(G, 500, { message: '@here' }), { error: 'mention', detail: '@here' });
            assert.equal(await GuildConfig.countDocuments({ guildId: G }), 0);
        });

        test('reset brings the defaults back and keeps the channel and the switch', async () => {
            await m.setMilestoneChannel(G, 'c9');
            await m.setMilestonesEnabled(G, false);
            await m.removeMilestone(G, 100);
            await m.resetMilestones(G);
            const config = await m.getMilestoneConfig(G);
            assert.equal(config.isDefault, true);
            assert.equal(config.entries.length, 7);
            assert.equal(config.channelId, 'c9');
            assert.equal(config.enabled, false);
            const doc = await GuildConfig.findOne({ guildId: G }).lean();
            assert.equal(doc.milestones.entries, undefined);
        });

        test('clearing the channel', async () => {
            await m.setMilestoneChannel(G, 'c9');
            await m.setMilestoneChannel(G, null);
            assert.equal((await m.getMilestoneConfig(G)).channelId, null);
        });
    });

    describe('progress', () => {
        test('getMilestoneProgress is null while switched off', async () => {
            await m.setMilestonesEnabled(G, false);
            assert.equal(await m.getMilestoneProgress(G, 'p1'), null);
        });

        test('no wallet: balance 0, next is 100 S, and no wallet is made', async () => {
            assert.deepEqual(await m.getMilestoneProgress(G, 'ghost'), {
                reached: [],
                next: { amount: 100, label: 'A Jingling Pouch', remaining: 100 },
            });
            assert.equal(await Wallet.countDocuments({ guildId: G, userId: 'ghost' }), 0);
        });

        test('a purse above milestones it has no record of shows them reached, with current labels', async () => {
            await seedWallet('p2', 300);
            await m.editMilestone(G, 100, { label: 'Tiny Pouch' });
            const progress = await m.getMilestoneProgress(G, 'p2');
            assert.deepEqual(progress.reached.map(({ amount, label }) => [amount, label]), [[100, 'Tiny Pouch'], [250, 'Market Regular']]);
            assert.ok(progress.reached.every(entry => entry.reachedAt instanceof Date));
            assert.deepEqual(progress.next, { amount: 500, label: 'Silk Trader', remaining: 200 });
            // synced quietly, so nothing is owed
            assert.equal((await records({ silent: false })).length, 0);
        });

        test('sync: false writes nothing, and still shows what the purse holds as reached', async () => {
            await seedWallet('p4', 300);
            const progress = await m.getMilestoneProgress(G, 'p4', { sync: false });
            assert.deepEqual(progress.reached, [
                { amount: 100, label: 'A Jingling Pouch', reachedAt: null },
                { amount: 250, label: 'Market Regular', reachedAt: null },
            ]);
            assert.deepEqual(progress.next, { amount: 500, label: 'Silk Trader', remaining: 200 });
            assert.equal((await records({ userId: 'p4' })).length, 0);
        });

        test('switched off: what the purse already holds shows as reached, with no date', async () => {
            await m.setMilestonesEnabled(G, false);
            await s.getWallet(G, 'off');
            await s.credit(G, 'off', 550, 'award'); // 600, nothing recorded
            const summary = await m.getMilestoneSummary(G, 'off', 600);
            assert.deepEqual(summary.entries.slice(0, 4).map(entry => [entry.amount, entry.reached, entry.reachedAt]), [
                [100, true, null], [250, true, null], [500, true, null], [1000, false, null],
            ]);
            assert.deepEqual(summary.next, { amount: 1000, label: 'Spice Baron', remaining: 400 });
            assert.equal(summary.progress, 0.6);
            assert.equal((await records()).length, 0);
        });

        test('getMilestoneSummary lists every milestone with its progress', async () => {
            await s.getWallet(G, 'p3');
            await s.credit(G, 'p3', 330, 'award'); // 380
            const summary = await m.getMilestoneSummary(G, 'p3', 380);
            assert.equal(summary.enabled, true);
            assert.equal(summary.channelId, null);
            assert.deepEqual(summary.entries.map(entry => entry.reached), [true, true, false, false, false, false, false]);
            assert.deepEqual(summary.next, { amount: 500, label: 'Silk Trader', remaining: 120 });
            assert.equal(summary.progress, 0.76);
        });
    });
});
