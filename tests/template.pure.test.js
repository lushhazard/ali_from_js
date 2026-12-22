// lib/template.js: filling and checking admin-written message templates (no database)
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { fillTemplate, validateTemplate } = require('../lib/template');

const KEYS = ['user', 'name', 'amount'];

describe('fillTemplate', () => {
    test('fills every known placeholder, each time it appears', () => {
        assert.equal(
            fillTemplate('{name} reached {amount}! Well done, {name}.', { name: 'henriette', amount: '500 S' }),
            'henriette reached 500 S! Well done, henriette.',
        );
    });

    test('leaves unknown placeholders and stray braces as they are', () => {
        assert.equal(fillTemplate('{user} beat {winner} {} { name } {', { user: '<@1>' }), '<@1> beat {winner} {} { name } {');
    });

    test('turns values into strings, falsy ones included', () => {
        assert.equal(fillTemplate('{a}|{b}|{c}|{d}|{e}', { a: 0, b: '', c: null, d: undefined, e: 12.5 }), '0||null|undefined|12.5');
    });

    test('a value containing a placeholder is not filled again', () => {
        assert.equal(fillTemplate('{name} has {amount}', { name: '{amount}', amount: '10 S' }), '{amount} has 10 S');
    });

    test('ignores keys that only come from the prototype', () => {
        assert.equal(fillTemplate('{constructor} {toString} {name}', { name: 'x' }), '{constructor} {toString} x');
    });

    test('no values, or null: the text comes back unchanged', () => {
        assert.equal(fillTemplate('hello {user}'), 'hello {user}');
        assert.equal(fillTemplate('hello {user}', null), 'hello {user}');
        assert.equal(fillTemplate('hello {user}', undefined), 'hello {user}');
    });
});

describe('validateTemplate', () => {
    test('a valid template with every placeholder is trimmed and returned', () => {
        assert.deepEqual(validateTemplate('  {user} ({name}) has {amount}!  ', KEYS), {
            ok: true,
            text: '{user} ({name}) has {amount}!',
        });
    });

    test('a typed \\n becomes a line break', () => {
        assert.deepEqual(validateTemplate('first\\nsecond\\n', KEYS), { ok: true, text: 'first\nsecond' });
    });

    test('empty, blank and too-long templates are refused', () => {
        for (const text of ['', '   ', '\\n', null, undefined]) {
            assert.deepEqual(validateTemplate(text, KEYS), { ok: false, reason: 'length', detail: 300 }, String(text));
        }
        assert.equal(validateTemplate('x'.repeat(300), KEYS).ok, true);
        assert.deepEqual(validateTemplate('x'.repeat(301), KEYS), { ok: false, reason: 'length', detail: 300 });
    });

    test('maxLength is configurable, and counts the cleaned-up text', () => {
        assert.deepEqual(validateTemplate('x'.repeat(11), KEYS, { maxLength: 10 }), { ok: false, reason: 'length', detail: 10 });
        assert.equal(validateTemplate(`  ${'x'.repeat(10)}  `, KEYS, { maxLength: 10 }).ok, true);
        assert.equal(validateTemplate('a\\nb', KEYS, { maxLength: 3 }).ok, true);
    });

    test('an unknown placeholder is refused, naming the first one', () => {
        assert.deepEqual(validateTemplate('{user} beat {winner} and {loser}', KEYS), {
            ok: false,
            reason: 'placeholder',
            detail: 'winner',
        });
    });

    test('allowed keys can be any iterable, and an empty list allows no placeholders', () => {
        assert.equal(validateTemplate('{user}', new Set(['user'])).ok, true);
        assert.deepEqual(validateTemplate('{user}', []), { ok: false, reason: 'placeholder', detail: 'user' });
        assert.equal(validateTemplate('no placeholders here', []).ok, true);
    });

    test('@everyone and @here are refused', () => {
        assert.deepEqual(validateTemplate('hey @everyone, {user} is rich', KEYS), {
            ok: false,
            reason: 'mention',
            detail: '@everyone',
        });
        assert.deepEqual(validateTemplate('@here look', KEYS), { ok: false, reason: 'mention', detail: '@here' });
        assert.equal(validateTemplate('@Everyone', KEYS).reason, 'mention');
    });

    test('ordinary mentions and lone @ signs are fine', () => {
        assert.equal(validateTemplate('{user} @ the bazaar <@123>', KEYS).ok, true);
    });

    test('a validated template fills in cleanly', () => {
        const { text } = validateTemplate('{name} crossed {amount}\\n-# my notebook remembers', KEYS);
        assert.equal(fillTemplate(text, { name: 'Ali', amount: '1000 S' }), 'Ali crossed 1000 S\n-# my notebook remembers');
    });
});
