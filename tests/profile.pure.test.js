// /profile helpers and embed layout, no database
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { roundStatus, summarizeBets, summarizeGames, isEmptyProfile, isNotableRecord } = require('../lib/profile');
const e = require('../lib/profileEmbed');

const NO_BETS = { rounds: 0, won: 0, lost: 0, refunded: 0, open: 0, staked: 0, bestPayout: 0 };
const NO_GAMES = { played: 0, won: 0, distinct: 0, perGame: [] };

function fullProfile(overrides = {}) {
    return {
        wallet: { balance: 2710, totalAwarded: 1960, totalBetWon: 900, totalBetLost: 150, createdAt: new Date('2026-03-01') },
        rank: { position: 1, total: 8 },
        bets: { rounds: 9, won: 4, lost: 4, refunded: 1, open: 0, staked: 500, bestPayout: 300 },
        games: summarizeGames([
            { gameName: 'catan', played: 24, won: 15 },
            { gameName: 'twilight imperium', played: 11, won: 6 },
            { gameName: 'wingspan', played: 9, won: 4 },
        ]),
        global: { gamesPlayed: 112, gamesWon: 60, currentWinStreak: 2, longestGameName: 'twilight imperium', longestGameDuration: 15120 },
        extras: { totalSeconds: 147600, lastPlayedAt: new Date('2026-12-20'), lastGameName: 'catan' },
        records: [
            { emoji: '🏛️', label: 'Longest game in the bazaar', value: '4h 12m', gameName: 'twilight imperium' },
            { emoji: '🔥', label: 'Longest winning streak', value: '5 wins', gameName: 'catan' },
        ],
        milestones: {
            reached: [100, 500, 1000, 2500].map(amount => ({ amount, label: `${amount} S`, reachedAt: new Date() })),
            next: { amount: 5000, label: '5000 S', remaining: 2290, progress: 0.542 },
        },
        history: null,
        failed: [],
        isEmpty: false,
        ...overrides,
    };
}

function newcomer(overrides = {}) {
    return fullProfile({
        wallet: { balance: 50, totalAwarded: 0, totalBetWon: 0, totalBetLost: 0, createdAt: new Date() },
        rank: { position: 3, total: 3 },
        bets: { ...NO_BETS },
        games: { ...NO_GAMES, perGame: [] },
        global: null,
        extras: null,
        records: null,
        milestones: null,
        ...overrides,
    });
}

const OPTIONS = { name: 'Henriette', avatarURL: 'https://cdn.example/avatar.png', color: 0x123456, joinedAt: new Date('2024-03-03'), inGuild: true, self: true };
const build = (profile, options = {}) => e.buildProfileEmbed(profile, { ...OPTIONS, ...options }).embed.toJSON();
const field = (json, name) => json.fields.find(f => f.name === name);
const names = json => json.fields.map(f => f.name);

describe('profile: summarizeBets', () => {
    test('nothing placed: all zeros', () => {
        assert.deepEqual(summarizeBets([]), NO_BETS);
        assert.deepEqual(summarizeBets(undefined), NO_BETS);
    });

    test('counts rounds per status, and the best payout only from won rounds', () => {
        const summary = summarizeBets([
            { _id: 'r1', statuses: ['won'], staked: 50, payout: 150 },
            { _id: 'r2', statuses: ['won'], staked: 50, payout: 300 },
            { _id: 'r3', statuses: ['lost'], staked: 90, payout: 0 },
            { _id: 'r4', statuses: ['refunded'], staked: 20, payout: 999 },
            { _id: 'r5', statuses: ['open'], staked: 10, payout: 0 },
        ]);
        assert.deepEqual(summary, { rounds: 5, won: 2, lost: 1, refunded: 1, open: 1, staked: 220, bestPayout: 300 });
    });

    test('a round with mixed statuses counts once: won, then lost, refunded, open', () => {
        assert.equal(roundStatus(['open', 'won']), 'won');
        assert.equal(roundStatus(['open', 'refunded', 'lost']), 'lost');
        assert.equal(roundStatus(['open', 'refunded']), 'refunded');
        assert.equal(roundStatus(['open']), 'open');
        assert.equal(roundStatus(['bogus']), null);
        const summary = summarizeBets([
            { _id: 'r1', statuses: ['open', 'won'], staked: 30, payout: 60 },
            { _id: 'r2', statuses: ['refunded', 'open'], staked: 10, payout: 10 },
            { _id: 'r3', statuses: ['bogus'], staked: 5, payout: 0 },
        ]);
        assert.deepEqual(summary, { rounds: 2, won: 1, lost: 0, refunded: 1, open: 0, staked: 40, bestPayout: 60 });
    });
});

describe('profile: summarizeGames', () => {
    test('drops games never played and sorts by played, won, then name', () => {
        const summary = summarizeGames([
            { gameName: 'b', played: 3, won: 1 },
            { gameName: 'a', played: 3, won: 1 },
            { gameName: 'c', played: 0, won: 0 },
            null,
            { gameName: 'd', played: 3, won: 2 },
            { gameName: 'e', played: 5, won: 0 },
        ]);
        assert.deepEqual(summary.perGame.map(g => g.gameName), ['e', 'd', 'a', 'b']);
        assert.deepEqual([summary.played, summary.won, summary.distinct], [14, 4, 4]);
    });

    test('no rows: zeros', () => {
        assert.deepEqual(summarizeGames([]), NO_GAMES);
    });
});

describe('profile: isNotableRecord', () => {
    test('only records past the warm-up, and streaks of at least 2', () => {
        assert.equal(isNotableRecord({ type: 'longest', value: 3600, sampleSize: 5 }), true);
        assert.equal(isNotableRecord({ type: 'longest', value: 3600, sampleSize: 4 }), false);
        assert.equal(isNotableRecord({ type: 'longest', value: 3600 }), false);
        assert.equal(isNotableRecord({ type: 'winStreak', value: 1, sampleSize: 20 }), false);
        assert.equal(isNotableRecord({ type: 'winStreak', value: 2, sampleSize: 20 }), true);
        assert.equal(isNotableRecord(null), false);
    });
});

describe('profile: isEmptyProfile', () => {
    const empty = { wallet: null, bets: { ...NO_BETS }, games: { ...NO_GAMES }, global: null, failed: [] };

    test('true only when every section is empty', () => {
        assert.equal(isEmptyProfile(empty), true);
        assert.equal(isEmptyProfile({ ...empty, wallet: { balance: 0 } }), false);
        assert.equal(isEmptyProfile({ ...empty, bets: { ...NO_BETS, rounds: 1 } }), false);
        assert.equal(isEmptyProfile({ ...empty, games: { ...NO_GAMES, played: 1 } }), false);
        assert.equal(isEmptyProfile({ ...empty, global: { gamesPlayed: 0 } }), false);
    });

    test('a failed section is never "nothing on file"', () => {
        assert.equal(isEmptyProfile({ ...empty, failed: ['wallet'] }), false);
    });
});

describe('profile: formatting helpers', () => {
    test('winRate never says NaN', () => {
        assert.equal(e.winRate(0, 0), '0%');
        assert.equal(e.winRate(3, 2), '67%');
        assert.equal(e.winRate(4, 4), '100%');
    });

    test('formatDuration', () => {
        assert.equal(e.formatDuration(45), '45s');
        assert.equal(e.formatDuration(600), '10m');
        assert.equal(e.formatDuration(15120), '4h 12m');
        assert.equal(e.formatDuration(3600), '1h 0m');
        assert.equal(e.formatDuration(0), '0s');
    });

    test('titleCase capitalizes and escapes', () => {
        assert.equal(e.titleCase('catan'), 'Catan');
        assert.equal(e.titleCase('my_game'), 'My\\_game');
    });

    test('flavour by tier', () => {
        assert.equal(e.flavour(0), 'A fresh face in the bazaar.');
        assert.equal(e.flavour(9), 'Still learning where the good stalls are.');
        assert.equal(e.flavour(10), 'A familiar face at my tables.');
        assert.equal(e.flavour(50), 'A legend of the bazaar. Ali bows.');
    });

    test('fitField cuts long text at a line break', () => {
        assert.equal(e.fitField('short'), 'short');
        const long = Array.from({ length: 100 }, (_, i) => `line number ${i}`).join('\n');
        const cut = e.fitField(long);
        assert.ok(cut.length <= 1024, `${cut.length} characters`);
        assert.ok(cut.endsWith('\n…'));
        assert.ok(long.startsWith(cut.slice(0, -2)));
        assert.ok(e.fitField('x'.repeat(2000)).length <= 1024);
    });
});

describe('profile: the embed', () => {
    test('a full own page: every field in order, inline as designed', () => {
        const json = build(fullProfile());
        assert.deepEqual(names(json), [
            '💰 Purse', '📜 Lifetime', '💋 Betting', '🎲 Games here', '❤️ Favourite', '🕰️ In the bazaar',
            '📊 Top games', '🏆 Records in this server', '🏅 Milestones', '🌍 Across all bazaars',
        ]);
        assert.deepEqual(json.fields.map(f => f.inline), [true, true, true, true, true, true, false, false, false, false]);
        assert.equal(json.title, 'Ali\'s notebook: Henriette');
        assert.equal(json.description, 'Ah, my friend! A familiar face at my tables. Let me find your page...');
        assert.equal(json.color, 0x123456);
        assert.equal(json.thumbnail.url, OPTIONS.avatarURL);
        assert.equal(json.footer.text, 'Ali\'s notebook');
        assert.equal(json.image, undefined);

        assert.equal(field(json, '💰 Purse').value, '**2710 S**\nRank #1 of 8');
        assert.match(field(json, '📜 Lifetime').value, /Won on bets: \+900 S/);
        assert.match(field(json, '💋 Betting').value, /Best haul: 300 S/);
        assert.match(field(json, '🎲 Games here').value, /41h 0m at the tables/);
        assert.match(field(json, '🎲 Games here').value, /Last: Catan, <t:\d+:R>/);
        assert.equal(field(json, '❤️ Favourite').value, 'Catan\n24 played · 15 won');
        assert.match(field(json, '🕰️ In the bazaar').value, /^Joined <t:\d+:D>\nPurse opened <t:\d+:R>$/);
        assert.equal(field(json, '🏆 Records in this server').value, '🏛️ Longest game in the bazaar: 4h 12m (Twilight imperium)\n🔥 Longest winning streak: 5 wins (Catan)');
        assert.equal(field(json, '🏅 Milestones').value, '100 S · 500 S · 1000 S · 2500 S\nNext: 5000 S (2290 S to go)\n▰▰▰▰▰▱▱▱▱▱');
        assert.equal(field(json, '🌍 Across all bazaars').value, '112 played · 60 won (54%) · win streak 2\nLongest game: 4h 12m (Twilight imperium)');
    });

    test('the image only when one is attached', () => {
        assert.equal(build(fullProfile(), { hasImage: true }).image.url, `attachment://${e.PROFILE_IMAGE}`);
    });

    test('no role colour: the lipstick pink /smooches uses', () => {
        assert.equal(build(fullProfile(), { color: 0 }).color, require('../lib/smoochChart').EMBED_COLOUR);
        assert.equal(e.FALLBACK_COLOUR, 0xE0457B);
    });

    test('records: no emoji or game, and a game name with markdown in it', () => {
        const json = build(fullProfile({ records: [{ label: 'Odd one', value: '3', gameName: null }, { label: 'Quickest game', value: '2m', gameName: 'snap_*fast*' }] }));
        assert.equal(field(json, '🏆 Records in this server').value, 'Odd one: 3\nQuickest game: 2m (Snap\\_\\*fast\\*)');
    });

    test('milestones: no bar without a progress number', () => {
        const json = build(fullProfile({ milestones: { reached: [], next: { amount: 100, label: '100 S', remaining: 40 } } }));
        assert.equal(field(json, '🏅 Milestones').value, 'None yet. Next: 100 S (40 S to go)');
    });

    test('a newcomer: the "nothing yet" lines, nothing empty, no NaN', () => {
        const json = build(newcomer());
        assert.deepEqual(names(json), ['💰 Purse', '📜 Lifetime', '💋 Betting', '🎲 Games here', '🕰️ In the bazaar']);
        assert.equal(field(json, '📜 Lifetime').value, 'Earned from games: 0 S');
        assert.equal(field(json, '💋 Betting').value, 'Hasn\'t wagered a single Smooch. Wise... or cowardly?');
        assert.equal(field(json, '🎲 Games here').value, 'Hasn\'t sat at a table yet. The dice are waiting.');
        assert.match(json.description, /A fresh face in the bazaar\./);
        for (const f of json.fields) {
            assert.ok(f.value.length > 0, `${f.name} has a value`);
            assert.doesNotMatch(f.value, /NaN|undefined|null/, f.name);
        }
    });

    test('someone else without a purse', () => {
        const json = build(newcomer({ wallet: null, rank: null }), { self: false });
        assert.equal(field(json, '💰 Purse').value, 'No purse yet.');
        assert.equal(field(json, '📜 Lifetime'), undefined);
        assert.equal(json.description, '*Henriette*? Ali keeps notes on everyone. A fresh face in the bazaar.');
    });

    test('siblings absent: no records or milestones', () => {
        const json = build(fullProfile({ records: null, milestones: null, extras: null }));
        assert.equal(field(json, '🏆 Records in this server'), undefined);
        assert.equal(field(json, '🏅 Milestones'), undefined);
        assert.doesNotMatch(field(json, '🎲 Games here').value, /at the tables|Last:/);
    });

    test('siblings present but nothing earned: their "none yet" lines', () => {
        const json = build(fullProfile({ records: [], milestones: { reached: [], next: { amount: 100, label: '100 S', remaining: 40, progress: 0.6 } } }));
        assert.equal(field(json, '🏆 Records in this server').value, 'None yet. Go break something, my friend.');
        assert.equal(field(json, '🏅 Milestones').value, 'None yet. Next: 100 S (40 S to go)\n▰▰▰▰▰▰▱▱▱▱');
    });

    test('milestones: every one reached, and only the last six shown', () => {
        const reached = [1, 2, 3, 4, 5, 6, 7, 8].map(n => ({ amount: n * 100, label: `${n * 100} S`, reachedAt: new Date() }));
        const value = field(build(fullProfile({ milestones: { reached, next: null } })), '🏅 Milestones').value;
        assert.equal(value, '8 reached: 300 S · 400 S · 500 S · 600 S · 700 S · 800 S\nEvery milestone reached. Ali is impressed.');
    });

    test('a section that failed is left out, not shown as "nothing yet"', () => {
        const json = build(fullProfile({
            bets: { ...NO_BETS, failed: true },
            games: { ...NO_GAMES, perGame: [], failed: true },
            wallet: null,
            rank: null,
            failed: ['wallet', 'bets', 'games'],
        }));
        assert.deepEqual(names(json), ['🕰️ In the bazaar', '🏆 Records in this server', '🏅 Milestones', '🌍 Across all bazaars']);
        assert.equal(json.description, 'Ah, my friend! Let me find your page...');
    });

    test('40 games: the top five and a count of the rest', () => {
        const games = summarizeGames(Array.from({ length: 40 }, (_, i) => ({ gameName: `game ${i}`, played: 100 - i, won: 1 })));
        const value = field(build(fullProfile({ games })), '📊 Top games').value;
        const rows = value.split('\n');
        assert.equal(rows.length, 6);
        assert.equal(rows[0], 'Game 0: 100 played, 1 won (1%)');
        assert.equal(rows[5], '-# ...and 35 more');
    });

    test('one game: no top games field, the favourite says it', () => {
        const json = build(fullProfile({ games: summarizeGames([{ gameName: 'catan', played: 2, won: 1 }]) }));
        assert.equal(field(json, '📊 Top games'), undefined);
        assert.ok(field(json, '❤️ Favourite'));
    });

    test('left the server', () => {
        const json = build(fullProfile(), { inGuild: false, joinedAt: null, self: false });
        assert.match(field(json, '🕰️ In the bazaar').value, /^No longer in this bazaar\nPurse opened/);
    });

    test('markdown in a name is escaped in the title and description', () => {
        const json = build(fullProfile(), { name: '*sneaky*_name_', self: false });
        assert.equal(json.title, 'Ali\'s notebook: \\*sneaky\\*\\_name\\_');
        assert.ok(json.description.startsWith('*\\*sneaky\\*\\_name\\_*?'));
        assert.equal(json.author.name, '*sneaky*_name_');
    });

    test('an oversized profile still fits Discord\'s limits', () => {
        const records = Array.from({ length: 30 }, (_, i) => ({ label: `Record ${i} ${'x'.repeat(400)}`, value: 'y'.repeat(300), gameName: 'z'.repeat(200) }));
        const reached = Array.from({ length: 30 }, (_, i) => ({ amount: i, label: 'm'.repeat(300), reachedAt: new Date() }));
        const games = summarizeGames(Array.from({ length: 40 }, (_, i) => ({ gameName: `${'g'.repeat(250)}${i}`, played: 50 - i, won: 1 })));
        const json = build(fullProfile({ records, games, milestones: { reached, next: { amount: 1, label: 'n'.repeat(300), remaining: 1, progress: 0 } } }));
        assert.ok(json.fields.length <= 25);
        for (const f of json.fields) assert.ok(f.value.length <= 1024, `${f.name}: ${f.value.length} characters`);
        assert.ok(e.embedLength(json) <= 6000, `${e.embedLength(json)} characters`);
    });
});
