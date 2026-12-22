// Loads every command the way index.js and the deploy scripts do, and checks its slash command data
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const commandsRoot = path.join(__dirname, '..', 'commands');
const files = fs.readdirSync(commandsRoot).flatMap(folder =>
    fs.readdirSync(path.join(commandsRoot, folder))
        .filter(file => file.endsWith('.js'))
        .map(file => path.join(folder, file)));

// off CI, a checkout may have no config.json, or a canvas that was never built
function localSkip(error) {
    if (process.env.CI || error.code !== 'MODULE_NOT_FOUND') return null;
    if (/config\.json/.test(error.message)) return 'needs config.json';
    if (/canvas/.test(error.message)) return 'canvas is not built (npm rebuild canvas)';
    return null;
}

// every option of a command, including those inside subcommands and groups
function allOptions(options = []) {
    return options.flatMap(option => [option, ...allOptions(option.options)]);
}

describe('commands', () => {
    const names = new Map();

    for (const file of files) {
        test(file, t => {
            let command;
            try {
                command = require(path.join(commandsRoot, file));
            } catch (error) {
                const reason = localSkip(error);
                if (reason) return t.skip(reason);
                throw error;
            }
            assert.ok(command.data && typeof command.execute === 'function', 'exports data and execute');

            const json = command.data.toJSON();
            assert.match(json.name, /^[a-z0-9_-]{1,32}$/);
            assert.ok(!names.has(json.name), `/${json.name} is also defined in ${names.get(json.name)}`);
            names.set(json.name, file);

            const autocompletes = allOptions(json.options).filter(option => option.autocomplete);
            if (autocompletes.length) {
                assert.equal(typeof command.autocomplete, 'function', 'has autocomplete options but no autocomplete()');
            }
        });
    }
});
