// The record book's calculations and messages (no database)
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const r = require('../lib/records');

// a plain log like the ones loadLogs returns. Each one ends a day after the last, unless `at` says
// otherwise, so the busiest day stays at 1 game.
let nextId = 1;
const DAY0 = Date.parse('2025-01-01T12:00:00Z');
function log(gameName, minutes, winners, losers, { at, bots = [] } = {}) {
    const id = nextId++;
    const entry = playerId => ({ playerId, playerName: playerId, ...(bots.includes(playerId) ? { isBot: true } : {}) });
    return {
        _id: `log${id}`,
        gameName,
        gameDuration: Math.round(minutes * 60),
        winners: winners.map(entry),
        losers: losers.map(entry),
        timestamp: new Date(at ?? DAY0 + id * 24 * 3600 * 1000),
    };
}
// a log on its own day of December 2026, at 20:00 UTC
const onDay = day => ({ at: `2026-12-${String(day).padStart(2, '0')}T20:00:00Z` });
const get = (records, type, gameName) => records.get(r.recordKey(type, gameName));

describe('formatting', () => {
    test('formatDuration', () => {
        assert.equal(r.formatDuration(45), '45s');
        assert.equal(r.formatDuration(2520), '42m');
        assert.equal(r.formatDuration(11520), '3h 12m');
        assert.equal(r.formatDuration(93900), '26h 5m');
        assert.equal(r.formatDuration(7200), '2h');
    });

    test('formatCount, formatDay and joinNames', () => {
        assert.equal(r.formatCount(1, 'win'), '1 win');
        assert.equal(r.formatCount(5, 'win'), '5 wins');
        assert.equal(r.formatDay('2026-12-20'), '20 Dec 2026');
        assert.equal(r.joinNames(['a']), 'a');
        assert.equal(r.joinNames(['a', 'b']), 'a and b');
        assert.equal(r.joinNames(['a', 'b', 'c']), 'a, b and c');
    });
});

describe('computeRecords', () => {
    test('longest and quickest per game, and the longest across the server', () => {
        const logs = [
            log('catan', 90, ['a'], ['b']),
            log('catan', 30, ['a'], ['b', 'c']),
            log('chess', 120, ['c'], ['d']),
            log('catan', 60, ['b'], ['a']),
        ];
        const records = r.computeRecords(logs);
        const longest = get(records, 'longest', 'catan');
        assert.deepEqual([longest.value, longest.logId, longest.holders, longest.sampleSize], [5400, logs[0]._id, ['a', 'b'], 3]);
        assert.equal(longest.at, logs[0].timestamp);
        const shortest = get(records, 'shortest', 'catan');
        assert.deepEqual([shortest.value, shortest.holders], [1800, ['a', 'b', 'c']]);
        const overall = get(records, 'longestOverall');
        assert.deepEqual([overall.value, overall.gameName, overall.sampleSize, overall.scope], [7200, 'chess', 4, 'guild']);
        assert.equal(get(records, 'mostPlayers', 'catan').value, 3);
    });

    test('a tie keeps the earliest game', () => {
        const logs = [log('catan', 60, ['a'], ['b']), log('catan', 60, ['c'], ['d'])];
        const records = r.computeRecords(logs);
        for (const type of ['longest', 'shortest', 'mostPlayers']) {
            assert.equal(get(records, type, 'catan').logId, logs[0]._id, type);
        }
    });

    test('bogus durations and solo games are left out of the duration records', () => {
        const logs = [
            log('catan', 0.5, ['a'], ['b']), // under 60 s
            log('catan', 25 * 60, ['a'], ['b']), // over 24 h
            log('catan', 300, ['a'], []), // only one human
            log('catan', 400, ['a'], ['bot'], { bots: ['bot'] }), // a bot leaves one human
            log('catan', 45, ['a'], ['b']),
        ];
        const records = r.computeRecords(logs);
        assert.equal(get(records, 'longest', 'catan').value, 2700);
        assert.equal(get(records, 'shortest', 'catan').value, 2700);
        assert.equal(get(records, 'longest', 'catan').sampleSize, 1);
        assert.equal(get(records, 'longestOverall').value, 2700);
        // exactly 60 s and exactly 24 h still count
        const edges = r.computeRecords([log('go', 1, ['a'], ['b']), log('go', 24 * 60, ['a'], ['b'])]);
        assert.equal(get(edges, 'shortest', 'go').value, 60);
        assert.equal(get(edges, 'longest', 'go').value, 86400);
    });

    test('bots are left out of player counts and holders; old logs without isBot count fully', () => {
        const logs = [
            log('catan', 30, ['a', 'bot'], ['b', 'c'], { bots: ['bot'] }),
            log('chess', 30, ['a'], ['b', 'c', 'd']), // no isBot field at all
        ];
        const records = r.computeRecords(logs);
        assert.equal(get(records, 'mostPlayers', 'catan').value, 3);
        assert.deepEqual(get(records, 'longest', 'catan').holders, ['a', 'b', 'c']);
        assert.equal(get(records, 'mostPlayers', 'chess').value, 4);
    });

    test('a bot never holds a winning streak', () => {
        const logs = [1, 2, 3].map(() => log('catan', 30, ['bot'], ['a'], { bots: ['bot'] }));
        assert.equal(get(r.computeRecords(logs), 'winStreak', 'catan'), undefined);
    });

    describe('winning streaks', () => {
        test('a loss resets the streak, a missed game does not', () => {
            const logs = [
                log('catan', 30, ['a'], ['b']),
                log('catan', 30, ['c'], ['b']), // a not playing
                log('catan', 30, ['a'], ['b']),
                log('catan', 30, ['b'], ['a']), // a loses
                log('catan', 30, ['a'], ['b']),
            ];
            const record = get(r.computeRecords(logs), 'winStreak', 'catan');
            assert.deepEqual([record.value, record.holders, record.logId, record.sampleSize], [2, ['a'], logs[2]._id, 5]);
        });

        test('a shared win counts for every winner, and the first to reach it holds it', () => {
            const logs = [log('catan', 30, ['a', 'b'], ['c']), log('catan', 30, ['b', 'a'], ['c'])];
            const record = get(r.computeRecords(logs), 'winStreak', 'catan');
            // a was listed first in the first game, so a holds it, whatever the order in the second
            assert.deepEqual([record.value, record.holders], [2, ['a']]);
            const more = get(r.computeRecords([...logs, log('catan', 30, ['b'], ['c'])]), 'winStreak', 'catan');
            assert.deepEqual([more.value, more.holders], [3, ['b']]);
        });

        test('menu order in a shared win never takes the record from its holder', () => {
            const logs = [
                log('catan', 30, ['a'], ['c']), log('catan', 30, ['a'], ['c']), log('catan', 30, ['a'], ['c']), // a holds 3
                log('catan', 30, ['b'], ['c']), log('catan', 30, ['b'], ['c']), log('catan', 30, ['b'], ['c']), // b ties at 3
                log('catan', 30, ['b', 'a'], ['c']), // both reach 4, b listed first
            ];
            const record = get(r.computeRecords(logs), 'winStreak', 'catan');
            assert.deepEqual([record.value, record.holders, record.logId], [4, ['a'], logs[6]._id]);
            // so it's an extension for a, not a new holder
            const broken = r.findBrokenRecords(r.computeRecords(logs.slice(0, 6)), r.computeRecords(logs), logs[6]._id);
            const streak = broken.find(entry => entry.type === 'winStreak');
            assert.equal(streak.extension, true);
            assert.deepEqual(streak.before.holders, ['a']);
        });

        test('a "nobody won" game is a loss for everyone listed', () => {
            const logs = [
                log('catan', 30, ['a'], ['b']),
                log('catan', 30, ['a'], ['b']),
                log('catan', 30, [], ['a', 'b']),
                log('catan', 30, ['a'], ['b']),
                log('catan', 30, ['b'], ['a']),
                log('catan', 30, ['b'], ['a']),
            ];
            const record = get(r.computeRecords(logs), 'winStreak', 'catan');
            assert.deepEqual([record.value, record.holders, record.logId], [2, ['a'], logs[1]._id]);
        });

        test('streaks are per game', () => {
            const logs = [log('catan', 30, ['a'], ['b']), log('chess', 30, ['b'], ['a']), log('catan', 30, ['a'], ['b'])];
            assert.equal(get(r.computeRecords(logs), 'winStreak', 'catan').value, 2);
        });
    });

    test('busiest day follows the server timezone', () => {
        const logs = [
            log('catan', 30, ['a'], ['b'], { at: '2026-12-20T23:30:00Z' }),
            log('chess', 30, ['a'], ['b'], { at: '2026-12-21T00:30:00Z' }),
        ];
        const utc = get(r.computeRecords(logs, { timezone: 'UTC' }), 'busiestDay');
        assert.deepEqual([utc.value, utc.day, utc.logId, utc.holders], [1, '2026-12-20', logs[0]._id, []]);

        const newYork = get(r.computeRecords(logs, { timezone: 'America/New_York' }), 'busiestDay');
        assert.deepEqual([newYork.value, newYork.day, newYork.logId, newYork.gameName], [2, '2026-12-20', logs[1]._id, 'chess']);
        assert.deepEqual([newYork.players, newYork.sampleSize], [['a', 'b'], 2]);
    });

    test('dayKey, and a bad stored timezone falls back to UTC', () => {
        assert.equal(r.dayKey('2026-12-21T00:30:00Z', 'America/New_York'), '2026-12-20');
        const logs = [log('catan', 30, ['a'], ['b'], { at: '2026-12-21T00:30:00Z' })];
        assert.equal(get(r.computeRecords(logs, { timezone: 'Mars/Olympus' }), 'busiestDay').day, '2026-12-21');
    });

    test('no logs, no records', () => {
        assert.equal(r.computeRecords([]).size, 0);
    });
});

describe('findBrokenRecords', () => {
    // n 30-minute games of catan, a and b taking turns to win, b first
    const history = n => Array.from({ length: n }, (_, i) => log('catan', 30, i % 2 ? ['a'] : ['b'], i % 2 ? ['b'] : ['a']));
    // a 10-hour game elsewhere, so the server record doesn't hide catan's own
    const epic = () => log('epic', 600, ['x'], ['y']);
    const check = (logs, newLog, options) =>
        r.findBrokenRecords(r.computeRecords(logs, options), r.computeRecords([...logs, newLog], options), newLog._id);
    const types = broken => broken.map(entry => entry.type);

    test('a longer game after 5 breaks the server record, which hides the game\'s own', () => {
        const broken = check(history(5), log('catan', 45, ['a'], ['b']));
        assert.deepEqual(types(broken), ['longestOverall']);
        assert.deepEqual([broken[0].before.value, broken[0].after.value, broken[0].extension], [1800, 2700, false]);
    });

    test('the game\'s longest is announced when the server record stands', () => {
        assert.deepEqual(types(check([epic(), ...history(5)], log('catan', 45, ['a'], ['b']))), ['longest']);
    });

    test('a quicker game breaks the quickest', () => {
        assert.deepEqual(types(check([epic(), ...history(5)], log('catan', 20, ['a'], ['b']))), ['shortest']);
    });

    test('nothing during the warm-up', () => {
        assert.deepEqual(check(history(4), log('catan', 45, ['a'], ['b'])), []);
    });

    test('nothing without a previous record', () => {
        assert.deepEqual(check([epic(), ...history(5)], log('chess', 30, ['a'], ['b'])), []);
    });

    test('a tie breaks nothing', () => {
        // a's streak goes 0 -> 1, level with the record of 1
        assert.deepEqual(check([epic(), ...history(5)], log('catan', 30, ['a'], ['b'])), []);
    });

    test('a streak extension is announced', () => {
        // history(5) ends on a win for b; b wins two more: b holds 3
        const logs = [epic(), ...history(5), log('catan', 30, ['b'], ['a']), log('catan', 30, ['b'], ['a'])];
        const broken = check(logs, log('catan', 30, ['b'], ['a']));
        assert.deepEqual(types(broken), ['winStreak']);
        assert.equal(broken[0].extension, true);
        assert.deepEqual([broken[0].before.value, broken[0].after.value], [3, 4]);
    });

    test('a new streak holder is not an extension', () => {
        const logs = [
            epic(),
            log('catan', 30, ['b'], ['a']), log('catan', 30, ['b'], ['a']), // b holds 2
            log('catan', 30, ['a'], ['b']), log('catan', 30, ['c'], ['a']), log('catan', 30, ['c'], ['a']),
        ];
        const broken = check(logs, log('catan', 30, ['c'], ['a']));
        assert.deepEqual(types(broken), ['winStreak']);
        assert.equal(broken[0].extension, false);
        assert.deepEqual([broken[0].before.holders, broken[0].after.holders], [['b'], ['c']]);
    });

    test('busiest day: a new day is announced, the same day again is not', () => {
        // the 10th has 2 games, the 11th to 14th one each
        const logs = [
            log('epic', 600, ['x'], ['y'], onDay(10)), log('catan', 30, ['a'], ['b'], onDay(10)),
            ...[11, 12, 13, 14].map(day => log('catan', 30, ['a'], ['b'], onDay(day))),
            log('catan', 30, ['b'], ['a'], onDay(15)), log('catan', 30, ['b'], ['a'], onDay(15)),
        ];
        const broken = check(logs, log('catan', 30, ['a'], ['b'], onDay(15)));
        assert.deepEqual(types(broken), ['busiestDay']);
        assert.equal(broken[0].before.day, '2026-12-10');
        assert.equal(broken[0].after.day, '2026-12-15');

        const again = [...logs, log('catan', 30, ['a'], ['b'], onDay(15))];
        assert.deepEqual(check(again, log('catan', 30, ['b'], ['a'], onDay(15))), []);
    });

    test('priority order and the cap of 3', () => {
        // b ends on 4 wins in a row; the record day has 2 games
        const logs = [
            log('catan', 30, ['a'], ['b'], onDay(10)), log('catan', 30, ['a'], ['b'], onDay(11)),
            log('catan', 30, ['b'], ['a'], onDay(12)), log('catan', 30, ['b'], ['a'], onDay(13)),
            log('catan', 30, ['a'], ['b'], onDay(14)),
            log('catan', 30, ['b'], ['a'], onDay(15)), log('catan', 30, ['b'], ['a'], onDay(15)),
            log('catan', 30, ['b'], ['a'], onDay(16)), log('catan', 30, ['b'], ['a'], onDay(16)),
        ];
        // a third game on the 16th, longer, with a bigger table and b's 5th win in a row:
        // longestOverall (hiding longest), busiestDay, winStreak and mostPlayers all break
        const broken = check(logs, log('catan', 60, ['b'], ['a', 'c'], onDay(16)));
        assert.deepEqual(types(broken), ['longestOverall', 'busiestDay', 'winStreak']);

        // without the busy day, mostPlayers makes the cut
        const quiet = check(logs, log('catan', 60, ['b'], ['a', 'c'], onDay(17)));
        assert.deepEqual(types(quiet), ['longestOverall', 'winStreak', 'mostPlayers']);
    });
});

describe('templates', () => {
    test('a custom template accepts every placeholder', () => {
        const text = r.PLACEHOLDERS.map(key => `{${key}}`).join(' ');
        assert.deepEqual(r.validateRecordTemplate(text), { ok: true, text });
    });

    test('refuses unknown placeholders, long text and mass mentions', () => {
        assert.deepEqual(r.validateRecordTemplate('hi {winner}'), { ok: false, reason: 'placeholder', detail: 'winner' });
        assert.equal(r.validateRecordTemplate('x'.repeat(301)).reason, 'length');
        assert.equal(r.validateRecordTemplate('x'.repeat(300)).ok, true);
        assert.equal(r.validateRecordTemplate('hey @everyone').reason, 'mention');
        assert.equal(r.validateRecordTemplate('hey @here').reason, 'mention');
    });

    test('a typed \\n becomes a line break', () => {
        assert.deepEqual(r.validateRecordTemplate('one\\ntwo'), { ok: true, text: 'one\ntwo' });
    });

    test('renderTemplate fills every placeholder and leaves unknown ones', () => {
        const vars = r.sampleVars('longest', 'admin');
        const text = r.renderTemplate(r.PLACEHOLDERS.map(key => `{${key}}`).join('|') + '|{nope}', vars);
        assert.equal(text, '<@admin>|catan|4h 5m|3h 12m|53m|@Jun|catan|the bazaar|{nope}');
    });

    test('every built-in template is valid and fully filled', () => {
        for (const [type, info] of Object.entries(r.RECORD_TYPES)) {
            assert.ok(info.defaults.length, type);
            for (const template of info.defaults) {
                assert.equal(r.validateRecordTemplate(template).ok, true, template);
                assert.doesNotMatch(r.renderTemplate(template, r.sampleVars(type, 'a')), /\{\w+\}/, template);
            }
        }
    });

    test('pickTemplate: the custom one, or a built-in one at random', () => {
        assert.equal(r.pickTemplate('longest', 'mine'), 'mine');
        assert.equal(r.pickTemplate('longest', null, () => 0), r.RECORD_TYPES.longest.defaults[0]);
        assert.equal(r.pickTemplate('longest', null, () => 0.999), r.RECORD_TYPES.longest.defaults[1]);
    });

    test('messageVars for a duration, a streak and a busy day', () => {
        const before = { gameName: 'catan', value: 13800, holders: ['j'], players: ['j'], day: null };
        const after = { gameName: 'catan', value: 15120, holders: ['m', 't', 'j'], players: ['m', 't', 'j'], day: null };
        assert.deepEqual(r.messageVars({ type: 'longest', before, after }, { serverName: 'Bazaar' }), {
            user: '<@m>, <@t> and <@j>', game: 'catan', new: '4h 12m', old: '3h 50m', diff: '22m',
            oldHolder: '<@j>', oldGame: 'catan', server: 'Bazaar',
        });
        const streak = r.messageVars({
            type: 'winStreak',
            before: { gameName: 'catan', value: 3, holders: ['j'] },
            after: { gameName: 'catan', value: 4, holders: ['m'] },
        });
        assert.deepEqual([streak.new, streak.old, streak.diff, streak.oldHolder], ['4 wins', '3 wins', '1 win', '<@j>']);
        const day = r.messageVars({
            type: 'busiestDay',
            before: { gameName: 'chess', value: 7, holders: [], day: '2026-12-20' },
            after: { gameName: 'catan', value: 9, holders: [], players: ['m', 't'], day: '2026-12-22' },
        });
        assert.deepEqual([day.user, day.new, day.diff, day.oldHolder, day.oldGame], ['<@m> and <@t>', '9 games', '2 games', '20 Dec 2026', 'chess']);
    });

    test('renderAnnouncement joins the records and stays within 2000 characters', () => {
        const entry = {
            type: 'longest',
            before: { gameName: 'catan', value: 3600, holders: ['a'] },
            after: { gameName: 'catan', value: 4000, holders: ['b'] },
        };
        assert.equal(r.renderAnnouncement([entry, entry], { customs: { longest: '{user} {new}' } }), '<@b> 1h 6m\n<@b> 1h 6m');
        const crowd = { ...entry, after: { ...entry.after, holders: Array.from({ length: 400 }, (_, i) => `1234567890123456${i}`) } };
        assert.ok(r.renderAnnouncement([crowd], { customs: { longest: '{user}' } }).length <= 2000);
    });
});
