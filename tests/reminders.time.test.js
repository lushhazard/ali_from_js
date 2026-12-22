// Reminder time parsing: pure, never skipped
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const t = require('../lib/reminderTime');

const NOW = Date.UTC(2027, 0, 5, 12, 0); // Tuesday 2027-01-05 12:00 UTC
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const when = (input, timeZone = 'UTC', now = NOW) => t.parseWhen(input, { now, timeZone });
const dueMs = (input, timeZone, now) => {
    const result = when(input, timeZone, now);
    assert.ok(result.dueAt, `${input} -> ${JSON.stringify(result)}`);
    return result.dueAt.getTime();
};
const errorOf = (input, timeZone, now) => when(input, timeZone, now).error;

describe('reminders: durations', () => {
    const cases = {
        '10m': 10 * MIN,
        '2h30m': 150 * MIN,
        '2h 30m': 150 * MIN,
        'in 3 days': 3 * DAY,
        '1w2d': 9 * DAY,
        '90 minutes': 90 * MIN,
        '1 hour and 15 minutes': 75 * MIN,
        '1.5h': 90 * MIN,
        '2H': 2 * HOUR,
        '1h, 5m': 65 * MIN,
    };
    for (const [input, ms] of Object.entries(cases)) {
        test(input, () => {
            assert.equal(t.parseDuration(input), ms);
            const result = when(input);
            assert.equal(result.kind, 'relative');
            assert.equal(result.dueAt.getTime(), NOW + ms);
        });
    }

    test('refusals', () => {
        assert.equal(errorOf('10'), 'bare_number');
        assert.equal(errorOf('in 10'), 'bare_number');
        assert.equal(errorOf('3mo'), 'long_unit');
        assert.equal(errorOf('1y'), 'long_unit');
        assert.equal(errorOf('10m buy milk'), 'unrecognised');
        assert.equal(errorOf(''), 'empty');
        assert.equal(errorOf('   '), 'empty');
        assert.equal(errorOf('abc'), 'unrecognised');
        assert.equal(t.parseDuration('1h and'), null);
        assert.equal(t.parseDuration('5 parsecs'), null);
    });

    test('range', () => {
        assert.equal(errorOf('30s'), 'too_soon');
        assert.equal(errorOf('366d'), 'too_far');
        assert.equal(dueMs('365d'), NOW + 365 * DAY);
        assert.equal(dueMs('1m'), NOW + MIN);
    });
});

describe('reminders: absolute times', () => {
    test('timestamps', () => {
        const at = 1798740000 * 1000;
        const now = at - DAY;
        assert.equal(dueMs('<t:1798740000>', 'UTC', now), at);
        assert.equal(dueMs('<t:1798740000:F>', 'UTC', now), at);
        assert.equal(dueMs('1798740000', 'UTC', now), at);
        assert.equal(when('<t:1798740000:R>', 'UTC', now).kind, 'absolute');
    });

    test('ISO with an offset ignores the timezone', () => {
        assert.equal(dueMs('2027-01-05T18:30+01:00', 'America/New_York'), Date.UTC(2027, 0, 5, 17, 30));
        assert.equal(dueMs('2027-01-05 18:30Z', 'Asia/Tokyo'), Date.UTC(2027, 0, 5, 18, 30));
        assert.equal(dueMs('2027-01-05T18:30-0500'), Date.UTC(2027, 0, 5, 23, 30));
    });

    test('wall times in UTC', () => {
        assert.equal(dueMs('18:30'), Date.UTC(2027, 0, 5, 18, 30));
        assert.equal(dueMs('11:00'), Date.UTC(2027, 0, 6, 11, 0)); // already passed: tomorrow
        assert.equal(dueMs('6pm'), Date.UTC(2027, 0, 5, 18, 0));
        assert.equal(dueMs('6:30pm'), Date.UTC(2027, 0, 5, 18, 30));
        assert.equal(dueMs('12am'), Date.UTC(2027, 0, 6, 0, 0)); // midnight
        assert.equal(dueMs('12pm', 'UTC', NOW - HOUR), Date.UTC(2027, 0, 5, 12, 0)); // noon
        assert.equal(dueMs('tomorrow 9:00'), Date.UTC(2027, 0, 6, 9, 0));
        assert.equal(dueMs('tomorrow 6pm'), Date.UTC(2027, 0, 6, 18, 0));
        assert.equal(dueMs('at 18:30'), Date.UTC(2027, 0, 5, 18, 30));
        assert.equal(dueMs('2027-01-06 18:30'), Date.UTC(2027, 0, 6, 18, 30));
        assert.equal(dueMs('2027-01-06T18:30'), Date.UTC(2027, 0, 6, 18, 30));
        assert.equal(when('18:30').kind, 'absolute');
    });

    test('wall times in zones', () => {
        assert.equal(dueMs('18:30', 'Europe/London'), Date.UTC(2027, 0, 5, 18, 30));
        const july = Date.UTC(2027, 6, 5, 12, 0);
        assert.equal(dueMs('18:30', 'Europe/London', july), Date.UTC(2027, 6, 5, 17, 30));
        assert.equal(dueMs('18:30', 'America/New_York'), Date.UTC(2027, 0, 5, 23, 30));
        assert.equal(dueMs('18:30', '+05:30'), Date.UTC(2027, 0, 5, 13, 0));
        // 12:00 UTC is 17:30 in +05:30, so 08:00 there is tomorrow
        assert.equal(dueMs('08:00', '+05:30'), Date.UTC(2027, 0, 6, 2, 30));
        // 16:00 UTC is already 01:00 on the 6th in Tokyo, so "tomorrow" is the 7th there
        assert.equal(dueMs('tomorrow 9:00', 'Asia/Tokyo', NOW + 4 * HOUR), Date.UTC(2027, 0, 7, 0, 0));
    });

    test('"tomorrow" is by the calendar in the zone, around its midnight', () => {
        const beforeMidnight = Date.UTC(2027, 0, 6, 4, 50); // 23:50 on the 5th in New York
        const afterMidnight = Date.UTC(2027, 0, 6, 5, 10); // 00:10 on the 6th in New York
        assert.equal(dueMs('tomorrow 9am', 'America/New_York', beforeMidnight), Date.UTC(2027, 0, 6, 14, 0));
        assert.equal(dueMs('tomorrow 9am', 'America/New_York', afterMidnight), Date.UTC(2027, 0, 7, 14, 0));
        assert.equal(dueMs('00:10', 'America/New_York', beforeMidnight), Date.UTC(2027, 0, 6, 5, 10));
        // east of UTC: 23:50 on the 5th in Kolkata is 18:20Z
        const kolkata = Date.UTC(2027, 0, 5, 18, 20);
        assert.equal(dueMs('tomorrow 9am', 'Asia/Kolkata', kolkata), Date.UTC(2027, 0, 6, 3, 30));
        assert.equal(dueMs('tomorrow 9am', 'Asia/Kolkata', kolkata + 20 * MIN), Date.UTC(2027, 0, 7, 3, 30));
    });

    test('DST gaps move forward, ambiguous times take the first', () => {
        const ny = dueMs('2027-03-14 02:30', 'America/New_York');
        assert.equal(ny, Date.UTC(2027, 2, 14, 7, 30));
        assert.deepEqual(pick(t.wallClock(ny, 'America/New_York')), { hour: 3, minute: 30 });

        const london = dueMs('2027-03-28 01:30', 'Europe/London');
        assert.equal(london, Date.UTC(2027, 2, 28, 1, 30));
        assert.deepEqual(pick(t.wallClock(london, 'Europe/London')), { hour: 2, minute: 30 });

        const fallBack = dueMs('2027-11-07 01:30', 'America/New_York');
        assert.equal(fallBack, Date.UTC(2027, 10, 7, 5, 30));
        assert.deepEqual(pick(t.wallClock(fallBack, 'America/New_York')), { hour: 1, minute: 30 });
    });

    test('refusals', () => {
        assert.equal(errorOf('05/01'), 'ambiguous_date');
        assert.equal(errorOf('5.1.2027'), 'ambiguous_date');
        assert.equal(errorOf('2027-02-30 10:00'), 'bad_date');
        assert.equal(errorOf('25:00'), 'bad_date');
        assert.equal(errorOf('13pm'), 'bad_date');
        assert.equal(errorOf('10:75'), 'bad_date');
        assert.equal(errorOf('2026-01-01 10:00'), 'past');
        assert.equal(errorOf('<t:1000000000>'), 'past');
        assert.equal(errorOf('2027-01-05'), 'no_time');
        assert.equal(errorOf('2029-01-01 10:00'), 'too_far');
        assert.equal(errorOf('12:00:30'), 'unrecognised');
        assert.equal(errorOf('18:30', 'Narnia/Cair_Paravel'), 'bad_timezone');
        // a timestamp or duration doesn't need the zone
        assert.equal(when('10m', 'Narnia/Cair_Paravel').kind, 'relative');
    });

    test('a time of day less than a minute ahead is too soon', () => {
        assert.equal(errorOf('12:00', 'UTC', NOW - 30 * 1000), 'too_soon');
    });
});

function pick({ hour, minute }) {
    return { hour, minute };
}

describe('reminders: timezones', () => {
    test('normaliseTimeZone', () => {
        assert.deepEqual(t.normaliseTimeZone('europe/london'), { zone: 'Europe/London' });
        assert.deepEqual(t.normaliseTimeZone('Europe/London'), { zone: 'Europe/London' });
        assert.deepEqual(t.normaliseTimeZone('UTC+2'), { zone: '+02:00' });
        assert.deepEqual(t.normaliseTimeZone('GMT-5'), { zone: '-05:00' });
        assert.deepEqual(t.normaliseTimeZone('+05:30'), { zone: '+05:30' });
        assert.deepEqual(t.normaliseTimeZone('-0800'), { zone: '-08:00' });
        assert.deepEqual(t.normaliseTimeZone('utc'), { zone: 'UTC' });
        assert.deepEqual(t.normaliseTimeZone('UTC+0'), { zone: 'UTC' });
        assert.equal(t.normaliseTimeZone('Narnia/Cair_Paravel'), null);
        assert.equal(t.normaliseTimeZone('UTC+15'), null);
        // Intl itself would take these
        for (const zone of ['+20:00', '-23:59', '+14:30', '+20', '-2359']) {
            assert.equal(t.normaliseTimeZone(zone), null, zone);
        }
        assert.deepEqual(t.normaliseTimeZone('+14:00'), { zone: '+14:00' });
        assert.deepEqual(t.normaliseTimeZone('-12:00'), { zone: '-12:00' });
        assert.deepEqual(t.normaliseTimeZone('US/Eastern'), { zone: 'America/New_York' });
        // whatever normaliseTimeZone gives back is a zone the parser accepts
        for (const input of ['europe/london', 'US/Eastern', 'Etc/GMT+12', 'UTC-12', 'utc+14', 'EST']) {
            const result = t.normaliseTimeZone(input);
            assert.ok(result && t.isValidZone(result.zone), input);
        }
        assert.equal(t.normaliseTimeZone(''), null);
    });

    test('parseOffset', () => {
        assert.equal(t.parseOffset('Z'), 0);
        assert.equal(t.parseOffset('UTC'), 0);
        assert.equal(t.parseOffset('UTC+2'), 120);
        assert.equal(t.parseOffset('GMT-5'), -300);
        assert.equal(t.parseOffset('+05:30'), 330);
        assert.equal(t.parseOffset('-0800'), -480);
        assert.equal(t.parseOffset('Europe/London'), null);
    });

    test('wallClock', () => {
        assert.deepEqual(t.wallClock(NOW, 'UTC'), { year: 2027, month: 1, day: 5, hour: 12, minute: 0, second: 0 });
        assert.deepEqual(t.wallClock(NOW, '-08:00'), { year: 2027, month: 1, day: 5, hour: 4, minute: 0, second: 0 });
        assert.equal(t.wallClock(Date.UTC(2027, 0, 5, 0, 30), 'America/New_York').day, 4);
    });

    test('allTimeZones starts with UTC and lists it once', () => {
        const zones = t.allTimeZones();
        assert.equal(zones[0], 'UTC');
        assert.equal(zones.filter(zone => zone === 'UTC').length, 1);
        assert.ok(zones.includes('Europe/London'));
    });
});

test('reminders: formatDuration', () => {
    assert.equal(t.formatDuration(150 * MIN), '2 h 30 min');
    assert.equal(t.formatDuration(3 * DAY), '3 d');
    assert.equal(t.formatDuration(MIN), '1 min');
    assert.equal(t.formatDuration(3 * DAY + 4 * HOUR + 5 * MIN), '3 d 4 h');
    assert.equal(t.formatDuration(3 * DAY + 5 * MIN), '3 d');
    assert.equal(t.formatDuration(20 * 1000), '< 1 min');
    assert.equal(t.formatDuration(-5 * MIN), '< 1 min');
});
