// npm run test:local: runs the tests against a throwaway mongod, then removes it.
// It never touches the bot's ./db/ and refuses ports that are already in use.
//
// Settings, from the environment first, then tests/config.local.json (gitignored, see
// tests/config.example.json), then the defaults:
//   MONGOD           / "mongod"   path to the mongod binary              (default: "mongod" on PATH)
//   MONGO_TEST_PORT  / "port"     port for the throwaway server           (default: 27018)
//   MONGO_TEST_URI   / "uri"      use this running test server instead of starting one
// Anything after `--` is passed to `node --test`, e.g. npm run test:local -- --test-name-pattern=betting
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const TEST_GLOB = 'tests/**/*.test.js';

function loadSettings() {
    const file = path.join(__dirname, 'config.local.json');
    const local = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    return {
        mongod: process.env.MONGOD || local.mongod || 'mongod',
        port: Number(process.env.MONGO_TEST_PORT || local.port || 27018),
        uri: process.env.MONGO_TEST_URI || local.uri || null,
    };
}

function portInUse(port) {
    return new Promise(resolve => {
        const socket = net.connect(port, '127.0.0.1');
        socket.once('connect', () => { socket.destroy(); resolve(true); });
        socket.once('error', () => resolve(false));
    });
}

async function waitForPort(port, child, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (child.exitCode !== null) throw new Error(`mongod exited with code ${child.exitCode}`);
        if (await portInUse(port)) return;
        await new Promise(resolve => setTimeout(resolve, 200));
    }
    throw new Error(`mongod did not start listening on ${port} within ${timeoutMs / 1000}s`);
}

function runTests(uri, extraArgs) {
    return new Promise(resolve => {
        const child = spawn(process.execPath, ['--test', ...extraArgs, TEST_GLOB], {
            cwd: ROOT,
            stdio: 'inherit',
            env: { ...process.env, MONGO_TEST_URI: uri },
        });
        child.on('exit', code => resolve(code ?? 1));
    });
}

async function main() {
    const settings = loadSettings();
    const extraArgs = process.argv.slice(2);

    if (settings.uri) {
        console.log('Using the test server from MONGO_TEST_URI / config.local.json');
        return runTests(settings.uri, extraArgs);
    }

    if (await portInUse(settings.port)) {
        console.error(`Port ${settings.port} is already in use. Set MONGO_TEST_PORT (or "port" in tests/config.local.json) to a free port.`);
        return 1;
    }

    const dbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'ali-test-mongo-'));
    const mongod = spawn(settings.mongod, ['--dbpath', dbPath, '--port', String(settings.port), '--bind_ip', '127.0.0.1', '--quiet'], {
        stdio: ['ignore', 'ignore', 'inherit'],
    });
    const spawnFailed = new Promise((_, reject) => mongod.once('error', reject));

    const stopMongod = async () => {
        if (mongod.exitCode === null && mongod.pid) {
            const exited = new Promise(resolve => mongod.once('exit', resolve));
            mongod.kill();
            await exited;
        }
        fs.rmSync(dbPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    };
    process.once('SIGINT', () => stopMongod().then(() => process.exit(130)));

    try {
        await Promise.race([waitForPort(settings.port, mongod), spawnFailed]);
        console.log(`Throwaway mongod listening on ${settings.port}`);
        return await runTests(`mongodb://127.0.0.1:${settings.port}/ali_test`, extraArgs);
    } catch (error) {
        if (error.code === 'ENOENT') {
            console.error(`Could not run mongod ("${settings.mongod}"). Put it on PATH, or set MONGOD / "mongod" in tests/config.local.json.`);
        } else {
            console.error(error.message);
        }
        return 1;
    } finally {
        await stopMongod();
    }
}

main().then(code => process.exit(code));
