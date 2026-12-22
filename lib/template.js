// Message templates that server admins write, with {placeholders} Ali fills in.
// Shared by record announcements and milestone messages. Pure: no database, no Discord.

const PLACEHOLDER = /\{(\w+)\}/g;
const MASS_MENTION = /@(everyone|here)/i;

const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

// replaces each {key} that values has with String(values[key]) and leaves the rest as they are.
// One pass, so a value that contains {x} is never filled in again.
function fillTemplate(text, values) {
    const known = values ?? {};
    return String(text).replace(PLACEHOLDER, (match, key) => (has(known, key) ? String(known[key]) : match));
}

// checks a template before it's saved. Trims it and turns a typed \n into a line break.
// Returns { ok: true, text } or { ok: false, reason, detail }:
//   'length'      empty, or longer than maxLength once cleaned up (detail: maxLength)
//   'placeholder' a {key} not in allowedKeys (detail: the first such key)
//   'mention'     @everyone or @here (detail: the text that matched)
function validateTemplate(text, allowedKeys, { maxLength = 300 } = {}) {
    const cleaned = String(text ?? '').replace(/\\n/g, '\n').trim();
    if (!cleaned.length || cleaned.length > maxLength) {
        return { ok: false, reason: 'length', detail: maxLength };
    }
    const allowed = new Set(allowedKeys);
    for (const [, key] of cleaned.matchAll(PLACEHOLDER)) {
        if (!allowed.has(key)) return { ok: false, reason: 'placeholder', detail: key };
    }
    const mention = cleaned.match(MASS_MENTION);
    if (mention) return { ok: false, reason: 'mention', detail: mention[0] };
    return { ok: true, text: cleaned };
}

module.exports = { fillTemplate, validateTemplate };
