// /finishgame end to end with a fake interaction and collector, against a real mongod:
// what reaches the saved GameLog, and that records are announced after the summary
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { dbSkip, connectTestDb, disconnectTestDb } = require('./helpers/db');
const GameLog = require('../models/gameLogSchema');
const GameDetails = require('../models/gameDetailsSchema');
const records = require('../lib/records');

// finishGame takes announceRecords when it loads, so wrap it before requiring the command
const events = [];
const realAnnounce = records.announceRecords;
records.announceRecords = async (...args) => {
    events.push('announceRecords');
    return realAnnounce(...args);
};
const finishGame = require('../commands/general/finishGame');

const G = 'finishguild';

// a select menu or button press on the finish message
function component(customId, { values = [], users = [] } = {}) {
    const pressed = {
        customId,
        values,
        users: new Map(users.map(user => [user.id, user])),
        user: { id: 'runner' },
        createdTimestamp: Date.now(),
        deferred: false,
        client: { user: { id: 'ali' }, channels: { fetch: async () => { throw new Error('no channels'); } } },
        guild: { id: G, name: 'Finish Bazaar' },
        update: async () => {},
        reply: async () => {},
        deferUpdate: async () => { pressed.deferred = true; },
        editReply: async message => { events.push('editReply'); pressed.edited = message; },
        followUp: async message => { events.push('followUp'); pressed.followedUp = message; },
    };
    return pressed;
}

// runs /finishgame up to the menu, then hands back the collector's handlers
async function openMenu(gameName, time = null) {
    const handlers = {};
    const collector = {
        ended: false,
        on: (event, handler) => { handlers[event] = handler; },
        stop: () => { collector.ended = true; events.push('collector.stop'); },
    };
    const interaction = {
        guild: { id: G, name: 'Finish Bazaar' },
        user: { id: 'runner' },
        channelId: 'chan-1',
        client: { user: { id: 'ali' }, users: { fetch: async id => ({ id, displayName: id }) } },
        options: {
            getString: name => (name === 'game' ? gameName : null),
            getNumber: name => (name === 'time' ? time : null),
        },
        reply: async () => {},
        followUp: async () => {},
        fetchReply: async () => ({ createMessageComponentCollector: () => collector }),
    };
    await finishGame.execute(interaction);
    return handlers;
}

// picks the winners and losers, presses Done, and returns the Done press
async function finish(handlers, winners, losers) {
    const user = id => ({ id, displayName: `name-${id}`, bot: id.startsWith('robo') });
    await handlers.collect(component('winners', { values: winners, users: winners.map(user) }));
    await handlers.collect(component('losers', { values: losers, users: losers.map(user) }));
    const done = component('done');
    await handlers.collect(done);
    return done;
}

describe('/finishgame wiring', { skip: dbSkip }, () => {
    before(() => connectTestDb('finishgame'));
    after(() => disconnectTestDb());

    test('a timed game: the log gets the timer, who started and finished it, the channel and the bots', async () => {
        const gameTime = Date.now() - 50 * 60 * 1000;
        await GameDetails.create({ guildId: G, gameName: 'catan', currentlyActive: true, gameTime, startedBy: 'starter' });
        events.length = 0;

        const done = await finish(await openMenu('catan'), ['runner'], ['p2', 'robo1']);
        assert.match(done.edited.content, /I've written down the results!/);

        const log = await GameLog.findOne({ guildId: G, gameName: 'catan' }).lean();
        assert.equal(log.durationSource, 'timer');
        assert.equal(log.startedAt.getTime(), gameTime);
        assert.equal(log.startedBy, 'starter');
        assert.equal(log.finishedBy, 'runner');
        assert.equal(log.channelId, 'chan-1');
        assert.ok(Math.abs(log.gameDuration - 50 * 60) <= 2);
        assert.deepEqual(log.winners.map(p => [p.playerId, p.playerName, p.isBot]), [['runner', 'name-runner', false]]);
        assert.deepEqual(log.losers.map(p => [p.playerId, p.isBot]), [['p2', false], ['robo1', true]]);
        // the bot played but wasn't paid
        assert.ok(!log.awards.some(award => award.playerId === 'robo1'));
        assert.equal((await GameDetails.findOne({ guildId: G, gameName: 'catan' }).lean()).currentlyActive, false);

        // records come after the summary and the collector stopping; nothing to announce yet
        assert.deepEqual(events, ['editReply', 'collector.stop', 'announceRecords']);
    });

    test('a typed time with no timer: manual, with no start', async () => {
        await GameDetails.create({ guildId: G, gameName: 'chess', startedBy: 'old-starter' });
        const done = await finish(await openMenu('chess', 30), ['p2'], ['runner']);
        assert.ok(done.edited);
        const log = await GameLog.findOne({ guildId: G, gameName: 'chess' }).lean();
        assert.deepEqual([log.durationSource, log.startedAt, log.startedBy, log.gameDuration], ['manual', null, null, 1800]);
    });

    test('a typed time while the timer runs: manual, but the start is kept', async () => {
        const gameTime = Date.now() - 10 * 60 * 1000;
        await GameDetails.create({ guildId: G, gameName: 'go', currentlyActive: true, gameTime, startedBy: 'starter' });
        await finish(await openMenu('go', 45), ['p2'], ['runner']);
        const log = await GameLog.findOne({ guildId: G, gameName: 'go' }).lean();
        assert.deepEqual([log.durationSource, log.startedAt.getTime(), log.startedBy, log.gameDuration], ['manual', gameTime, 'starter', 2700]);
    });

    test('a broken record is announced as its own follow-up after the summary', async () => {
        for (let i = 0; i < 5; i++) {
            await finish(await openMenu('chess', 30), i % 2 ? ['runner'] : ['p2'], i % 2 ? ['p2'] : ['runner']);
        }
        events.length = 0;
        // the runner's 50 minutes beat chess's 30, and the 50-minute timed catan game stands as the server record
        const done = await finish(await openMenu('chess', 45), ['runner'], ['p2']);
        assert.deepEqual(events, ['editReply', 'collector.stop', 'announceRecords', 'followUp']);
        assert.deepEqual(done.followedUp.allowedMentions, { parse: [] });
        assert.match(done.followedUp.content, /\*\*45m\*\*/);
        assert.match(done.followedUp.content, /`chess`/);
    });
});
