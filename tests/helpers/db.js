// Connects a test file to its own throwaway database.
// MONGO_TEST_URI points at a test server (npm run test:local starts one). Each test file
// gets `<db>_<name>`, so files can run in parallel, and the database is dropped first.
const mongoose = require('mongoose');

const BASE_URI = process.env.MONGO_TEST_URI;

// describe(..., { skip: dbSkip }) leaves database tests out when there is no test server,
// except on CI, where a missing server must fail the run
const dbSkip = !BASE_URI && !process.env.CI
    ? 'MONGO_TEST_URI is not set: run `npm run test:local` to start a test database'
    : false;

function testDbUri(name) {
    if (!BASE_URI) throw new Error('MONGO_TEST_URI is not set');
    const url = new URL(BASE_URI);
    const base = url.pathname.replace(/^\//, '') || 'ali_test';
    const dbName = `${base}_${name}`;
    // a guard against pointing the tests at the bot's real data
    if (!/test/i.test(dbName)) {
        throw new Error(`Refusing to use database "${dbName}": test database names must contain "test"`);
    }
    url.pathname = `/${dbName}`;
    return url.toString();
}

async function connectTestDb(name) {
    await mongoose.connect(testDbUri(name), { serverSelectionTimeoutMS: 5000 });
    await mongoose.connection.dropDatabase();
    // build the indexes (the unique wallet index matters for the race tests)
    await Promise.all(Object.values(mongoose.models).map(model => model.init()));
}

async function disconnectTestDb() {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
}

module.exports = { dbSkip, connectTestDb, disconnectTestDb };
