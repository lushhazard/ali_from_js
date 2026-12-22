// The record book: longest game, biggest table, best winning streak and so on.
// Nothing about records is stored. They're worked out from GameLog every time, so voiding
// or fixing a game is reflected at once. The top half is pure; the database part is below.
const { fillTemplate, validateTemplate } = require('./template');

// tuning knobs
const MIN_HISTORY = 5; // no announcements until a scope has this many eligible games before the new one
const MIN_RECORD_SECONDS = 60; // shorter is a timer started by mistake
const MAX_RECORD_SECONDS = 24 * 3600; // longer is a timer left running overnight
const MIN_HUMANS = 2; // solo games aren't records
const MAX_ANNOUNCEMENTS = 3;
const MAX_TEMPLATE_LENGTH = 300;
const MAX_MESSAGE_LENGTH = 2000;
const PRIORITY = ['longestOverall', 'busiestDay', 'winStreak', 'longest', 'mostPlayers', 'shortest'];
const PLACEHOLDERS = ['user', 'game', 'new', 'old', 'diff', 'oldHolder', 'oldGame', 'server'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// ---- formatting ----

// 45s, 42m, 3h 12m, 26h 5m. No days: "26h" reads better at a game table.
function formatDuration(seconds) {
    const total = Math.max(0, Math.round(seconds));
    if (total < 60) return `${total}s`;
    const minutes = Math.floor(total / 60);
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

// 1 win, 5 wins
function formatCount(n, unit) {
    return `${n} ${unit}${n === 1 ? '' : 's'}`;
}

// '2026-12-20' -> '20 Dec 2026'
function formatDay(day) {
    const [year, month, date] = String(day).split('-').map(Number);
    if (!year || !month || !date) return String(day);
    return `${date} ${MONTHS[month - 1]} ${year}`;
}

// a, b and c
function joinNames(names) {
    if (names.length <= 1) return names.join('');
    return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

const mentions = ids => joinNames(ids.map(id => `<@${id}>`));

// ---- record types ----

const durationType = {
    format: formatDuration,
    diff: (a, b) => formatDuration(Math.abs(a - b)),
};
const countType = unit => ({
    format: n => formatCount(n, unit),
    diff: (a, b) => formatCount(Math.abs(a - b), unit),
});

// scope: 'game' (one book per game) or 'guild' (one for the whole server).
// announceExtensions: whether the holder beating their own record is news (see findBrokenRecords).
const RECORD_TYPES = {
    longest: {
        scope: 'game', label: 'Longest game', choice: 'Longest game', phrase: 'the longest game',
        emoji: '🕰️', better: 'higher', announceExtensions: true, ...durationType,
        defaults: [
            '🕰️ My pocket watch is smoking! That `{game}` game took **{new}**, the longest in my notebook. The old record was {old}, held by {oldHolder}. {user}, my friends, do you not have homes to go to?',
            '📜 A new page in the record book! {user} sat through **{new}** of `{game}`, beating the old {old} by {diff}. Ali had to brew more tea.',
        ],
    },
    shortest: {
        scope: 'game', label: 'Quickest game', choice: 'Quickest game', phrase: 'the quickest game',
        emoji: '⚡', better: 'lower', announceExtensions: true, ...durationType,
        defaults: [
            '⚡ Blink and you miss it! {user} finished `{game}` in just **{new}**, {diff} quicker than the old record. Ali barely had time to sharpen his quill.',
            '🐇 **{new}** for a whole game of `{game}`? A new record, my friends. The old one was {old}. Did anyone actually read the rules?',
        ],
    },
    mostPlayers: {
        scope: 'game', label: 'Biggest table', choice: 'Biggest table', phrase: 'the biggest table',
        emoji: '🎪', better: 'higher', announceExtensions: true, ...countType('player'),
        defaults: [
            '🎪 The bazaar is packed! **{new}** around one `{game}` table, more than the old record of {old}. Ali is fetching extra cushions.',
            '🪑 **{new}**! The biggest `{game}` table Ali has ever seen. Welcome, {user}. Mind the carpets.',
        ],
    },
    winStreak: {
        scope: 'game', label: 'Longest winning streak', choice: 'Winning streak', phrase: 'the longest winning streak',
        emoji: '🔥', better: 'higher', announceExtensions: true, ...countType('win'),
        defaults: [
            '🔥 {user} has **{new}** in a row at `{game}`! The old record was {old}, held by {oldHolder}. Someone stop them, my friend.',
            '👑 **{new}** in a row at `{game}` for {user}. Ali is starting to suspect a lucky charm. Is it for sale?',
        ],
    },
    longestOverall: {
        scope: 'guild', label: 'Longest game in the bazaar', choice: 'Longest game in the bazaar', phrase: 'the longest game in the bazaar',
        emoji: '🏛️', better: 'higher', announceExtensions: true, ...durationType,
        defaults: [
            '🏛️ The longest game this bazaar has ever seen! **{new}** of `{game}`, beating the old {old} of `{oldGame}`. Ali\'s candle burned all the way down. Well played, {user}.',
        ],
    },
    busiestDay: {
        scope: 'guild', label: 'Busiest day', choice: 'Busiest day', phrase: 'the busiest day',
        emoji: '🎲', better: 'higher', announceExtensions: false, ...countType('game'),
        defaults: [
            '🎲 **{new}** today! That\'s the busiest day in my notebook, my friends. The old record was {old}, on {oldHolder}. Ali is running out of pages.',
        ],
    },
};

const GAME_TYPES = Object.keys(RECORD_TYPES).filter(type => RECORD_TYPES[type].scope === 'game');
const GUILD_TYPES = Object.keys(RECORD_TYPES).filter(type => RECORD_TYPES[type].scope === 'guild');

const recordKey = (type, gameName) =>
    RECORD_TYPES[type].scope === 'game' ? `game:${gameName}:${type}` : `guild::${type}`;

const isBetter = (type, value, than) =>
    RECORD_TYPES[type].better === 'higher' ? value > than : value < than;

// ---- the record book ----

// a log's human players: winners, then losers, without bots or repeats.
// Old logs have no isBot; Ali was already removed from them and other bots are rare, so they count.
function humanSides(log) {
    const seen = new Set();
    const pick = entries => (entries ?? [])
        .filter(entry => entry.isBot !== true && !seen.has(entry.playerId) && seen.add(entry.playerId))
        .map(entry => String(entry.playerId));
    const winners = pick(log.winners);
    const losers = pick(log.losers);
    return { winners, losers };
}

function humanPlayers(log) {
    const { winners, losers } = humanSides(log);
    return [...winners, ...losers];
}

// winning streaks, fed one log at a time, oldest first. A win adds 1, a loss resets to 0,
// a game the player wasn't in changes nothing. Every winner of a shared win gets the win.
// Shared with lib/gameStats.js, so profiles and the record book count streaks the same way.
function streakTracker() {
    const streaks = new Map();
    return {
        // returns the log's human winners with their streak after this game
        add(log) {
            const { winners, losers } = humanSides(log);
            for (const playerId of losers) streaks.set(playerId, 0);
            return winners.map(playerId => {
                const streak = (streaks.get(playerId) ?? 0) + 1;
                streaks.set(playerId, streak);
                return { playerId, streak };
            });
        },
        get: playerId => streaks.get(playerId) ?? 0,
    };
}

// a date's YYYY-MM-DD in timezone. Pass a formatter from dayFormatter to reuse it.
function dayFormatter(timezone = 'UTC') {
    const options = { year: 'numeric', month: '2-digit', day: '2-digit' };
    try {
        return new Intl.DateTimeFormat('en-CA', { ...options, timeZone: timezone });
    } catch {
        // only a bad stored value gets here: /recordadmin timezone validates before saving
        return new Intl.DateTimeFormat('en-CA', { ...options, timeZone: 'UTC' });
    }
}

function dayKey(date, timezone = 'UTC') {
    return dayFormatter(timezone).format(new Date(date));
}

const eligibleDuration = (log, humans) =>
    humans.length >= MIN_HUMANS
    && log.gameDuration >= MIN_RECORD_SECONDS
    && log.gameDuration <= MAX_RECORD_SECONDS;

// logs: plain GameLog objects, oldest first, already without voided ones. No database access.
// Returns Map<key, Record>, key 'game:<gameName>:<type>' or 'guild::<type>', and
// Record = { type, scope, gameName, value, holders, players, day, logId, at, sampleSize }:
//   holders: user ids holding it ([] for busiestDay); players: the human players of the record's game
//   day: YYYY-MM-DD for busiestDay, else null; logId, at: the game that set it and when it ended
//   sampleSize: how many eligible games its scope has
// Only a strictly better value takes a record, so on a tie the earliest holder keeps it.
function computeRecords(logs, { timezone = 'UTC' } = {}) {
    const records = new Map();
    const samples = new Map();
    const streaks = new Map(); // gameName -> streakTracker
    const days = new Map(); // YYYY-MM-DD -> games finished
    const formatter = dayFormatter(timezone);

    const count = key => samples.set(key, (samples.get(key) ?? 0) + 1);
    const offer = (type, log, value, holders, players, day = null) => {
        const key = recordKey(type, log.gameName);
        const current = records.get(key);
        if (current && !isBetter(type, value, current.value)) return;
        records.set(key, {
            type,
            scope: RECORD_TYPES[type].scope,
            gameName: log.gameName,
            value,
            holders,
            players,
            day,
            logId: log._id,
            at: log.timestamp,
            sampleSize: 0,
        });
    };

    for (const log of logs) {
        const gameName = log.gameName;
        const humans = humanPlayers(log);

        if (eligibleDuration(log, humans)) {
            for (const type of ['longest', 'shortest', 'longestOverall']) {
                count(recordKey(type, gameName));
                offer(type, log, log.gameDuration, humans, humans);
            }
        }
        if (humans.length >= MIN_HUMANS) {
            count(recordKey('mostPlayers', gameName));
            offer('mostPlayers', log, humans.length, humans, humans);
        }

        count(recordKey('winStreak', gameName));
        if (!streaks.has(gameName)) streaks.set(gameName, streakTracker());
        for (const { playerId, streak } of streaks.get(gameName).add(log)) {
            offer('winStreak', log, streak, [playerId], humans);
        }

        count(recordKey('busiestDay'));
        const day = formatter.format(new Date(log.timestamp));
        const games = (days.get(day) ?? 0) + 1;
        days.set(day, games);
        offer('busiestDay', log, games, [], humans, day);
    }

    for (const [key, record] of records) record.sampleSize = samples.get(key) ?? 0;
    return records;
}

// the records the new log broke, most newsworthy first, at most MAX_ANNOUNCEMENTS:
// [{ type, key, before, after, extension }]. before/after: computeRecords without and with the new log.
// A record is broken when the new log set it, there was one before, the scope is warmed up and
// the value is strictly better. An extension is the same holder (winStreak) or day (busiestDay) again.
function findBrokenRecords(before, after, newLogId) {
    let broken = [];
    for (const [key, record] of after) {
        if (String(record.logId) !== String(newLogId)) continue;
        const previous = before.get(key);
        if (!previous || previous.sampleSize < MIN_HISTORY) continue;
        if (!isBetter(record.type, record.value, previous.value)) continue;

        let extension = false;
        if (record.type === 'winStreak') extension = previous.holders[0] === record.holders[0];
        if (record.type === 'busiestDay') extension = previous.day === record.day;
        if (extension && !RECORD_TYPES[record.type].announceExtensions) continue;

        broken.push({ type: record.type, key, before: previous, after: record, extension });
    }
    // the server record is the bigger news, and both would say the same thing
    if (broken.some(entry => entry.type === 'longestOverall')) {
        broken = broken.filter(entry => entry.type !== 'longest');
    }
    broken.sort((a, b) => PRIORITY.indexOf(a.type) - PRIORITY.indexOf(b.type));
    return broken.slice(0, MAX_ANNOUNCEMENTS);
}

// ---- messages ----

// a custom template from /recordadmin: { ok: true, text } or { ok: false, reason, detail }
function validateRecordTemplate(text) {
    return validateTemplate(text, PLACEHOLDERS, { maxLength: MAX_TEMPLATE_LENGTH });
}

// fills the known placeholders and leaves the rest as they are
function renderTemplate(template, vars) {
    return fillTemplate(template, vars);
}

// the placeholder values for one broken record from findBrokenRecords
function messageVars({ type, before, after }, { serverName = 'the bazaar' } = {}) {
    const recordType = RECORD_TYPES[type];
    const isDay = type === 'busiestDay';
    return {
        user: mentions(isDay ? after.players : after.holders),
        game: after.gameName,
        new: recordType.format(after.value),
        old: recordType.format(before.value),
        diff: recordType.diff(after.value, before.value),
        oldHolder: isDay ? formatDay(before.day) : mentions(before.holders),
        oldGame: before.gameName,
        server: serverName,
    };
}

// the server's own template, or one of Ali's at random
function pickTemplate(type, custom, random = Math.random) {
    if (custom) return custom;
    const defaults = RECORD_TYPES[type].defaults;
    return defaults[Math.min(defaults.length - 1, Math.floor(random() * defaults.length))];
}

// example values for previews in /recordadmin
const SAMPLE_VALUES = {
    longest: [3 * 3600 + 12 * 60, 4 * 3600 + 5 * 60],
    shortest: [25 * 60, 18 * 60],
    mostPlayers: [5, 6],
    winStreak: [3, 4],
    longestOverall: [5 * 3600 + 40 * 60, 6 * 3600 + 2 * 60],
    busiestDay: [7, 9],
};

function sampleVars(type, adminId, serverName = 'the bazaar') {
    const [old, value] = SAMPLE_VALUES[type];
    const recordType = RECORD_TYPES[type];
    return {
        user: `<@${adminId}>`,
        game: 'catan',
        new: recordType.format(value),
        old: recordType.format(old),
        diff: recordType.diff(value, old),
        oldHolder: type === 'busiestDay' ? '20 Dec 2026' : '@Jun',
        oldGame: type === 'longestOverall' ? 'twilight imperium' : 'catan',
        server: serverName,
    };
}

// one announcement for every broken record, cut to Discord's limit. customs: GuildConfig.records.messages.
function renderAnnouncement(broken, { customs = {}, serverName, random = Math.random } = {}) {
    const lines = broken.map(entry =>
        renderTemplate(pickTemplate(entry.type, customs?.[entry.type], random), messageVars(entry, { serverName })));
    const text = lines.join('\n');
    return text.length > MAX_MESSAGE_LENGTH ? `${text.slice(0, MAX_MESSAGE_LENGTH - 1)}…` : text;
}

module.exports = {
    MIN_HISTORY,
    MIN_RECORD_SECONDS,
    MAX_RECORD_SECONDS,
    MAX_ANNOUNCEMENTS,
    MAX_TEMPLATE_LENGTH,
    PRIORITY,
    PLACEHOLDERS,
    RECORD_TYPES,
    GAME_TYPES,
    GUILD_TYPES,
    recordKey,
    formatDuration,
    formatCount,
    formatDay,
    joinNames,
    humanSides,
    humanPlayers,
    streakTracker,
    dayKey,
    computeRecords,
    findBrokenRecords,
    validateRecordTemplate,
    renderTemplate,
    messageVars,
    pickTemplate,
    sampleVars,
    renderAnnouncement,
};
