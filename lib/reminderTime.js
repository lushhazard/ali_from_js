// Reading reminder times: durations ("2h30m"), wall-clock times in a timezone ("18:30",
// "2027-01-05 18:30") and timestamps ("<t:1798740000>"). Pure functions with an injectable
// `now`: no database, no discord.js. Timezone maths uses Node's built-in Intl (full ICU).

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const MIN_LEAD_MS = MINUTE_MS;
const MAX_LEAD_MS = 365 * DAY_MS;

const UNITS = {};
const addUnit = (ms, ...names) => names.forEach(name => { UNITS[name] = ms; });
addUnit(1000, 's', 'sec', 'secs', 'second', 'seconds');
addUnit(MINUTE_MS, 'm', 'min', 'mins', 'minute', 'minutes');
addUnit(HOUR_MS, 'h', 'hr', 'hrs', 'hour', 'hours');
addUnit(DAY_MS, 'd', 'day', 'days');
addUnit(7 * DAY_MS, 'w', 'wk', 'wks', 'week', 'weeks');

// months and years vary in length, so they're refused with a hint instead of guessed
const LONG_UNIT = /\d\s*(mo|mos|mon|month|months|y|yr|yrs|year|years)\b/i;

// ---- durations ----

// "10m", "2h 30m", "in 3 days", "1 hour and 15 minutes", "1.5h" -> milliseconds, or null
function parseDuration(text) {
    let rest = String(text ?? '').trim().toLowerCase().replace(/^in\s+/, '');
    if (!rest) return null;
    const part = /^(\d+(?:\.\d+)?|\.\d+)\s*([a-z]+)/;
    const separator = /^(?:\s*,\s*|\s+and\s+|\s*)/;
    let total = 0;
    while (rest) {
        const match = part.exec(rest);
        if (!match || !(match[2] in UNITS)) return null;
        total += parseFloat(match[1]) * UNITS[match[2]];
        rest = rest.slice(match[0].length);
        const sep = separator.exec(rest)[0];
        rest = rest.slice(sep.length);
        // a separator with nothing after it ("1h and") is leftover text
        if (sep.trim() && !rest) return null;
    }
    return Math.round(total);
}

function formatDuration(ms) {
    const minutes = Math.round(ms / MINUTE_MS);
    if (minutes < 1) return '< 1 min';
    const parts = [
        [Math.floor(minutes / 1440), 'd'],
        [Math.floor(minutes / 60) % 24, 'h'],
        [minutes % 60, 'min'],
    ];
    const first = parts.findIndex(([value]) => value > 0);
    const shown = [parts[first]];
    if (parts[first + 1]?.[0] > 0) shown.push(parts[first + 1]);
    return shown.map(([value, unit]) => `${value} ${unit}`).join(' ');
}

// ---- timezones ----

// "UTC+2", "GMT-5", "+05:30", "-0800", "Z", "UTC" -> minutes east of UTC, or null
function parseOffset(text) {
    const value = String(text ?? '').trim().toLowerCase();
    if (value === 'z' || value === 'utc' || value === 'gmt') return 0;
    const match = /^(?:utc|gmt)?\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?$/.exec(value);
    if (!match) return null;
    const hours = Number(match[2]);
    const minutes = Number(match[3] ?? 0);
    if (hours > 14 || minutes > 59 || (hours === 14 && minutes > 0)) return null;
    return (match[1] === '-' ? -1 : 1) * (hours * 60 + minutes);
}

function formatOffset(minutes) {
    const sign = minutes < 0 ? '-' : '+';
    const abs = Math.abs(minutes);
    const pad = n => String(n).padStart(2, '0');
    return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

const isOffsetZone = zone => /^[+-]\d{2}:\d{2}$/.test(zone);

let zoneLookup = null;
function zonesByLowerName() {
    if (!zoneLookup) {
        zoneLookup = new Map(Intl.supportedValuesOf('timeZone').map(zone => [zone.toLowerCase(), zone]));
        zoneLookup.set('utc', 'UTC');
    }
    return zoneLookup;
}

// every zone name the autocomplete offers
function allTimeZones() {
    return ['UTC', ...Intl.supportedValuesOf('timeZone').filter(zone => zone !== 'UTC')];
}

// user input -> { zone } (an IANA name as Intl spells it, 'UTC', or '+HH:MM'), or null
function normaliseTimeZone(text) {
    const value = String(text ?? '').trim();
    if (!value) return null;
    const offset = parseOffset(value);
    if (offset !== null) return { zone: offset === 0 ? 'UTC' : formatOffset(offset) };
    const known = zonesByLowerName().get(value.toLowerCase());
    if (known) return { zone: known };
    // aliases Intl accepts but doesn't list (e.g. "US/Eastern"). Intl also takes offsets
    // beyond ±14:00 ("+20:00"), which the rest of this file rejects, so check what comes back.
    try {
        const zone = new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone;
        return isValidZone(zone) ? { zone } : null;
    } catch {
        return null;
    }
}

function isValidZone(zone) {
    if (typeof zone !== 'string' || !zone) return false;
    if (isOffsetZone(zone)) return parseOffset(zone) !== null;
    try {
        new Intl.DateTimeFormat('en', { timeZone: zone });
        return true;
    } catch {
        return false;
    }
}

const formatters = new Map();
function formatterFor(zone) {
    if (!formatters.has(zone)) {
        formatters.set(zone, new Intl.DateTimeFormat('en-US', {
            timeZone: zone,
            hourCycle: 'h23',
            year: 'numeric', month: 'numeric', day: 'numeric',
            hour: 'numeric', minute: 'numeric', second: 'numeric',
        }));
    }
    return formatters.get(zone);
}

// an instant -> the wall-clock time in a zone: { year, month, day, hour, minute, second }
function wallClock(ms, zone) {
    if (isOffsetZone(zone)) {
        const shifted = new Date(ms + parseOffset(zone) * MINUTE_MS);
        return {
            year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate(),
            hour: shifted.getUTCHours(), minute: shifted.getUTCMinutes(), second: shifted.getUTCSeconds(),
        };
    }
    const parts = {};
    for (const { type, value } of formatterFor(zone).formatToParts(new Date(ms))) {
        if (type !== 'literal') parts[type] = Number(value);
    }
    return {
        year: parts.year, month: parts.month, day: parts.day,
        hour: parts.hour === 24 ? 0 : parts.hour, minute: parts.minute, second: parts.second,
    };
}

// the zone's offset from UTC at an instant, in ms (wall time read as UTC, minus the instant)
function offsetAt(ms, zone) {
    const wall = wallClock(ms, zone);
    const wallAsUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
    return wallAsUtc - Math.floor(ms / 1000) * 1000;
}

// a wall-clock time in a zone -> epoch ms. An ambiguous time (DST fall-back) gives the
// earlier instant; a time in a spring-forward gap is moved forward by the gap.
function zonedTimeToUtc({ year, month, day, hour, minute }, zone) {
    const guess = Date.UTC(year, month - 1, day, hour, minute);
    if (isOffsetZone(zone)) return guess - parseOffset(zone) * MINUTE_MS;

    // DST changes are always more than 2 days apart, so these are the offsets either side
    const offsets = [...new Set([offsetAt(guess - DAY_MS, zone), offsetAt(guess + DAY_MS, zone)])];
    const candidates = offsets
        .map(offset => guess - offset)
        .filter(ms => {
            const wall = wallClock(ms, zone);
            return wall.year === year && wall.month === month && wall.day === day
                && wall.hour === hour && wall.minute === minute;
        });
    if (candidates.length) return Math.min(...candidates);
    return guess - Math.min(...offsets);
}

// ---- parsing a "when" ----

function validDate(year, month, day) {
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function addDays({ year, month, day }, days) {
    const date = new Date(Date.UTC(year, month - 1, day + days));
    return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

// "18:30", "6:30pm", "6pm", "12am" -> { hour, minute }, { error: 'bad_date' }, or null
function parseTimeOfDay(text) {
    const match = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/.exec(text);
    if (!match) return null;
    const [, h, m, meridiem] = match;
    if (m === undefined && !meridiem) return null; // a bare number isn't a time
    let hour = Number(h);
    const minute = Number(m ?? 0);
    if (minute > 59) return { error: 'bad_date' };
    if (meridiem) {
        if (hour < 1 || hour > 12) return { error: 'bad_date' };
        hour = (hour % 12) + (meridiem === 'pm' ? 12 : 0);
    } else if (hour > 23) {
        return { error: 'bad_date' };
    }
    return { hour, minute };
}

function rangeCheck(dueMs, now, kind) {
    if (kind === 'absolute' && dueMs <= now) return { error: 'past' };
    if (dueMs - now < MIN_LEAD_MS) return { error: 'too_soon' };
    if (dueMs - now > MAX_LEAD_MS) return { error: 'too_far' };
    return { dueAt: new Date(dueMs), kind };
}

// -> { dueAt: Date, kind: 'relative' | 'absolute' } or { error }
function parseWhen(input, { now = Date.now(), timeZone = 'UTC' } = {}) {
    const text = String(input ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (!text) return { error: 'empty' };
    const absolute = ms => rangeCheck(ms, now, 'absolute');
    const zoned = wall => {
        if (!isValidZone(timeZone)) return { error: 'bad_timezone' };
        return absolute(zonedTimeToUtc(wall, timeZone));
    };

    // Discord timestamp, <t:1798740000> or <t:1798740000:F>
    let match = /^<t:(-?\d{1,13})(?::[a-z])?>$/.exec(text);
    if (match) return absolute(Number(match[1]) * 1000);

    // unix seconds
    if (/^\d{10}$/.test(text)) return absolute(Number(text) * 1000);

    // date and time, with or without an offset
    match = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:t| )(.+)$/.exec(text);
    if (match) {
        const [year, month, day] = match.slice(1, 4).map(Number);
        let timePart = match[4].trim();
        let offset = null;
        const withOffset = /^(\d{1,2}:\d{2})(?::(\d{2}))?\s*(z|[+-]\d{2}(?::?\d{2})?)$/.exec(timePart);
        if (withOffset) {
            timePart = withOffset[1];
            offset = parseOffset(withOffset[3]);
            if (offset === null) return { error: 'bad_date' };
        }
        const time = parseTimeOfDay(timePart);
        if (!time) return { error: 'unrecognised' };
        if (time.error || !validDate(year, month, day)) return { error: 'bad_date' };
        const wall = { year, month, day, ...time };
        if (offset !== null) return absolute(zonedTimeToUtc(wall, formatOffset(offset)));
        return zoned(wall);
    }

    // tomorrow at a time, or the next time of day
    match = /^(?:(tomorrow|tmrw|tmr) )?(?:at )?(.+)$/.exec(text);
    const time = parseTimeOfDay(match[2]);
    if (time?.error) return time;
    if (time) {
        if (!isValidZone(timeZone)) return { error: 'bad_timezone' };
        const today = wallClock(now, timeZone);
        if (match[1]) return zoned({ ...addDays(today, 1), ...time });
        let due = zonedTimeToUtc({ ...today, ...time }, timeZone);
        if (due <= now) due = zonedTimeToUtc({ ...addDays(today, 1), ...time }, timeZone);
        return absolute(due);
    }

    if (/^\d{1,2}[/.-]\d{1,2}(?:[/.-]\d{2,4})?$/.test(text)) return { error: 'ambiguous_date' };
    if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(text)) return { error: 'no_time' };
    if (/^(?:in )?\d+(?:\.\d+)?$/.test(text)) return { error: 'bare_number' };
    if (LONG_UNIT.test(text)) return { error: 'long_unit' };

    const ms = parseDuration(text);
    if (ms !== null) return rangeCheck(now + ms, now, 'relative');

    return { error: 'unrecognised' };
}

module.exports = {
    MIN_LEAD_MS,
    MAX_LEAD_MS,
    parseDuration,
    formatDuration,
    parseOffset,
    formatOffset,
    isOffsetZone,
    isValidZone,
    normaliseTimeZone,
    allTimeZones,
    wallClock,
    zonedTimeToUtc,
    parseWhen,
};
