// lib/milestones.js helpers that need no database
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const m = require('../lib/milestones');
const { validateTemplate } = require('../lib/template');

const entry = (amount, label = `L${amount}`, message = '') => ({ amount, label, message });
const LADDER = [entry(100), entry(250), entry(500), entry(1000)];
const amounts = list => list.map(e => e.amount);
const plan = (before, after, reached = []) => {
    const { crossings, quiet } = m.planMilestones(LADDER, reached, before, after);
    return { crossings: amounts(crossings), quiet: amounts(quiet) };
};

describe('default ladder', () => {
    test('seven steps from 100 S to 10000 S, each with a label and a valid message', () => {
        assert.deepEqual(amounts(m.DEFAULT_MILESTONES), [100, 250, 500, 1000, 2500, 5000, 10000]);
        for (const { label, message } of [...m.DEFAULT_MILESTONES, { label: 'generic', message: m.GENERIC_MESSAGE }]) {
            assert.ok(label.length <= m.MAX_LABEL, label);
            assert.equal(validateTemplate(message, m.PLACEHOLDERS).ok, true, message);
        }
    });
});

describe('normalizeConfig', () => {
    test('no document gives the defaults', () => {
        const config = m.normalizeConfig(null);
        assert.deepEqual(config, {
            enabled: true,
            channelId: null,
            entries: m.DEFAULT_MILESTONES.map(e => ({ ...e })),
            isDefault: true,
        });
    });

    test('a document without milestones gives the defaults too', () => {
        assert.equal(m.normalizeConfig({ guildId: 'g' }).isDefault, true);
        assert.equal(m.normalizeConfig({ guildId: 'g', milestones: { enabled: true } }).isDefault, true);
    });

    test('custom entries come back sorted, and a blank label becomes the amount', () => {
        const config = m.normalizeConfig({
            milestones: { enabled: false, channelId: 'c1', entries: [entry(500, 'b'), entry(750, '  '), { amount: 20, label: 'a' }] },
        });
        assert.equal(config.enabled, false);
        assert.equal(config.channelId, 'c1');
        assert.equal(config.isDefault, false);
        assert.deepEqual(config.entries, [entry(20, 'a'), entry(500, 'b'), entry(750, '750 S')]);
    });

    test('an empty list means no milestones, not the defaults', () => {
        assert.deepEqual(m.normalizeConfig({ milestones: { entries: [] } }).entries, []);
        assert.equal(m.normalizeConfig({ milestones: { entries: [] } }).isDefault, false);
    });
});

describe('planMilestones', () => {
    test('crossing one', () => {
        assert.deepEqual(plan(90, 120), { crossings: [100], quiet: [] });
    });

    test('exact boundaries', () => {
        assert.deepEqual(plan(99, 100), { crossings: [100], quiet: [] });
        assert.deepEqual(plan(100, 150), { crossings: [], quiet: [100] });
    });

    test('a big jump crosses several, highest first', () => {
        assert.deepEqual(plan(40, 600), { crossings: [500, 250, 100], quiet: [] });
    });

    test('a drop and a rise with everything reached do nothing', () => {
        assert.deepEqual(plan(600, 400, [100, 250, 500]), { crossings: [], quiet: [] });
        assert.deepEqual(plan(400, 600, [100, 250, 500]), { crossings: [], quiet: [] });
    });

    test('a debit records what it started above quietly', () => {
        assert.deepEqual(plan(520, 420), { crossings: [], quiet: [500, 250, 100] });
    });

    test('a credit records milestones below the old balance quietly', () => {
        assert.deepEqual(plan(600, 610), { crossings: [], quiet: [500, 250, 100] });
    });

    test('no change, no plan', () => {
        assert.deepEqual(plan(500, 500), { crossings: [], quiet: [] });
    });

    test('already-reached milestones are skipped, from an array or a Set', () => {
        assert.deepEqual(plan(40, 600, [250]), { crossings: [500, 100], quiet: [] });
        assert.deepEqual(plan(40, 600, new Set([100, 500])), { crossings: [250], quiet: [] });
    });
});

describe('renderBlock', () => {
    const values = { user: '<@u1>', name: 'Matt', balance: '120 S' };

    test('a single crossing fills its own message', () => {
        const text = m.renderBlock([entry(100, 'Pouch', '{user} ({name}) hit {amount} as {label}, now {balance}')], values);
        assert.equal(text, '<@u1> (Matt) hit 100 S as Pouch, now 120 S');
    });

    test('several crossings: the highest text, plus the others in ascending order', () => {
        const crossings = [entry(250, 'b', 'mid'), entry(500, 'c', 'top {amount}'), entry(100, 'a', 'low')];
        assert.equal(m.renderBlock(crossings, values), 'top 500 S\n-# On the way there you also passed 100 S and 250 S.');
        assert.equal(
            m.renderBlock([entry(1000, 'd', 'x'), ...crossings], values),
            'x\n-# On the way there you also passed 100 S, 250 S and 500 S.',
        );
    });

    test('an empty message falls back to the generic one', () => {
        assert.equal(
            m.renderBlock([entry(750, 'Velvet')], values),
            `💋 <@u1>'s purse just passed **750 S**! The bazaar takes note, my friend.`,
        );
    });
});

describe('packMessages', () => {
    test('30 blocks of 200 characters: every message fits, and no block is split', () => {
        const blocks = Array.from({ length: 30 }, (_, i) => String(i % 10).repeat(200));
        const messages = m.packMessages(blocks);
        assert.ok(messages.length > 1);
        for (const message of messages) {
            assert.ok(message.length <= 2000, `${message.length}`);
            for (const part of message.split('\n\n')) assert.equal(part.length, 200);
        }
        assert.equal(messages.join('\n\n'), blocks.join('\n\n'));
    });

    test('blocks that fit go together, and an oversized one is cut to the limit', () => {
        assert.deepEqual(m.packMessages(['a', 'b']), ['a\n\nb']);
        assert.deepEqual(m.packMessages(['a', 'xxxxxxxx', 'b'], 5), ['a', 'xxxxx', 'b']);
        assert.deepEqual(m.packMessages([]), []);
    });
});

describe('progress', () => {
    test('progressBar fills to the nearest segment and is clamped', () => {
        assert.equal(m.progressBar(0), '▱'.repeat(10));
        assert.equal(m.progressBar(0.76), '▰'.repeat(8) + '▱'.repeat(2));
        assert.equal(m.progressBar(1.5), '▰'.repeat(10));
        assert.equal(m.progressBar(-1), '▱'.repeat(10));
        assert.equal(m.progressBar(NaN), '▱'.repeat(10));
        assert.equal(m.progressBar(0.5, 4), '▰▰▱▱');
    });

    test('describeProgress points at the lowest unreached milestone', () => {
        assert.deepEqual(m.describeProgress(LADDER, [100, 250], 380), {
            next: { amount: 500, label: 'L500', remaining: 120 },
            progress: 0.76,
        });
        // a lower milestone added after a richer past still comes first
        assert.equal(m.describeProgress(LADDER, [100, 500], 200).next.amount, 250);
    });

    test('milestones at or below the purse count as reached, even with no record', () => {
        assert.deepEqual(m.describeProgress(LADDER, [], 600), {
            next: { amount: 1000, label: 'L1000', remaining: 400 },
            progress: 0.6,
        });
        assert.deepEqual(m.describeProgress(LADDER, [], 1000), { next: null, progress: 1 });
    });

    test('everything reached, or nothing to reach', () => {
        assert.deepEqual(m.describeProgress(LADDER, amounts(LADDER), 5000), { next: null, progress: 1 });
        assert.deepEqual(m.describeProgress([], [], 5000), { next: null, progress: 0 });
    });
});

describe('the /milestones embed', () => {
    const { buildMilestonesEmbed, owedLines } = require('../commands/general/milestones');
    const at = new Date('2026-12-03T12:00:00Z');
    const unix = Math.floor(at.getTime() / 1000);
    const summary = (entries, extra = {}) => ({
        enabled: true,
        channelId: null,
        entries,
        ...m.describeProgress(entries, entries.filter(e => e.reached).map(e => e.amount), extra.balance ?? 0),
        ...extra,
    });
    const row = (amount, label, reached) => ({ amount, label, reached, reachedAt: reached ? at : null });
    const build = (s, options = {}) => buildMilestonesEmbed(s, { displayName: 'Matt', self: true, pings: true, balance: 380, ...options }).toJSON();

    test('some reached: ticks with dates, the next one with a bar, and the pings footer', () => {
        const embed = build(summary([row(100, 'Pouch', true), row(250, 'Regular', true), row(500, 'Silk_Trader', false)], { balance: 380 }));
        assert.equal(embed.color, 0xC9A227);
        assert.equal(embed.title, '💋 Smooch milestones for Matt');
        assert.equal(embed.description, [
            `✅ **100 S** · Pouch · <t:${unix}:d>`,
            `✅ **250 S** · Regular · <t:${unix}:d>`,
            '▫️ **500 S** · Silk\\_Trader',
        ].join('\n'));
        assert.deepEqual(embed.fields, [{ name: 'Next up: Silk\\_Trader', value: '▰▰▰▰▰▰▰▰▱▱  380 / 500 S · 120 S to go' }]);
        assert.equal(embed.footer.text, 'Pings are on · /milestones pings to change');
    });

    test('none reached', () => {
        const embed = build(summary([row(100, 'Pouch', false)], { balance: 50 }), { balance: 50, pings: false });
        assert.equal(embed.description, '▫️ **100 S** · Pouch');
        assert.equal(embed.fields[0].value, '▰▰▰▰▰▱▱▱▱▱  50 / 100 S · 50 S to go');
        assert.equal(embed.footer.text, 'Pings are off · /milestones pings to change');
    });

    test('all reached', () => {
        const embed = build(summary([row(100, 'Pouch', true)], { balance: 200 }));
        assert.deepEqual(embed.fields, [{ name: 'Next up', value: 'Every milestone reached. Ali is impressed.' }]);
    });

    test('no milestones', () => {
        const embed = build(summary([]));
        assert.match(embed.description, /^This bazaar has no milestones yet, my friend\./);
        assert.equal(embed.fields, undefined);
    });

    test('switched off: the list plus a note', () => {
        const embed = build(summary([row(100, 'Pouch', false)], { enabled: false, balance: 0 }));
        assert.equal(embed.description, '▫️ **100 S** · Pouch\n-# Milestone celebrations are switched off in this bazaar.');
    });

    test("someone else's: their name, and no footer", () => {
        const embed = build(summary([row(100, 'Pouch', false)]), { displayName: 'Someone*Else', self: false });
        assert.equal(embed.title, '💋 Smooch milestones for Someone\\*Else');
        assert.equal(embed.footer, undefined);
    });

    test('owed celebrations, one line each', () => {
        assert.deepEqual(owedLines([]), { content: '', shown: [], rest: [] });
        const one = [{ amount: 500, label: 'Silk Trader' }];
        assert.deepEqual(owedLines(one), {
            content: '🎉 You passed **500 S** while Ali was looking the other way. Consider yourself celebrated, *Silk Trader*!',
            shown: one,
            rest: [],
        });
    });

    test('a long owed list is cut short, and the rest is handed back', () => {
        const owed = Array.from({ length: 25 }, (_, i) => ({ amount: 1000 + i, label: 'L'.repeat(40) }));
        const { content, shown, rest } = owedLines(owed);
        assert.ok(content.length <= 2000, `${content.length}`);
        assert.ok(shown.length > 0 && rest.length > 0);
        assert.deepEqual([...shown, ...rest], owed);
        const lines = content.split('\n');
        assert.equal(lines.length, shown.length + 1);
        assert.equal(lines.at(-1), `-# ...and ${rest.length} more. Ali will cheer for those next time you look, my friend.`);
    });
});
