// The reminder scheduler: one wake-up timer per process, never longer than a minute.
// Each tick claims due reminders from the database one at a time (an atomic findOneAndUpdate,
// see lib/reminders.js), so it survives restarts, catches up on overdue reminders, and two
// bot instances never both deliver the same one. Requiring this file starts nothing.
const { randomUUID } = require('crypto');
const reminders = require('./reminders');

const MAX_SLEEP_MS = 60 * 1000;
const BATCH = 20; // reminders per tick; more than that and the next tick runs a second later
const FULL_BATCH_DELAY_MS = 1000;
const STOP_WAIT_MS = 3000;
const INSTANCE_ID = randomUUID();

let started = false;
let adapter = null;
let timer = null;
let armedAt = null; // when the timer fires, epoch ms
let running = null; // the in-flight tick
let wakeDuringTick = null; // the earliest wake() that arrived while a tick was running

// how long to sleep after a tick. Never more than MAX_SLEEP_MS, so setTimeout's 24.8-day
// limit can't come up, and reminders made through another instance are found within a minute.
function nextDelay(now, earliestDueAt, batchWasFull) {
    if (batchWasFull) return FULL_BATCH_DELAY_MS;
    if (earliestDueAt === null || earliestDueAt === undefined) return MAX_SLEEP_MS;
    const wait = new Date(earliestDueAt).getTime() - now;
    return Math.min(MAX_SLEEP_MS, Math.max(0, wait));
}

// one pass: deliver up to BATCH due reminders -> { handled, delay }.
// `now` is for tests; the bot reads the clock afresh for each reminder. `shouldContinue` is
// checked before each claim, so a stop only waits for the delivery in flight.
async function runTickOnce(tickAdapter, { now = null, instanceId = INSTANCE_ID, shouldContinue = () => true } = {}) {
    const clock = () => now ?? Date.now();
    let handled = 0;
    while (handled < BATCH) {
        if (!shouldContinue()) return { handled, delay: MAX_SLEEP_MS, stopped: true };
        const reminder = await reminders.claimNext(clock(), instanceId);
        if (!reminder) break;
        handled++;
        // one at a time: discord.js queues around rate limits itself
        await reminders.deliver(reminder, tickAdapter, { now: clock(), instanceId });
    }
    if (!shouldContinue()) return { handled, delay: MAX_SLEEP_MS, stopped: true };
    for (const reminder of await reminders.sweepExhausted(clock())) {
        if (reminder.messageId) await tickAdapter.removeButtons?.(reminder.channelId, reminder.messageId);
    }
    const earliest = await reminders.earliestPendingDueAt();
    return { handled, delay: nextDelay(clock(), earliest, handled >= BATCH) };
}

function arm(at) {
    clearTimeout(timer);
    const delay = Math.min(MAX_SLEEP_MS, Math.max(0, at - Date.now()));
    armedAt = Date.now() + delay;
    timer = setTimeout(() => {
        timer = null;
        armedAt = null;
        tick();
    }, delay);
}

// run one tick unless one is already running, then arm the timer for the next
function tick() {
    if (!started || running) return running;
    running = (async () => {
        let delay = MAX_SLEEP_MS;
        try {
            ({ delay } = await runTickOnce(adapter, { shouldContinue: () => started }));
        } catch (err) {
            // most likely Mongo is down: nothing is lost, due reminders are just late
            console.error('Reminder tick failed, trying again in a minute:', err);
        }
        running = null;
        if (!started) return;
        let at = Date.now() + delay;
        if (wakeDuringTick !== null) at = Math.min(at, wakeDuringTick);
        wakeDuringTick = null;
        arm(at);
    })();
    return running;
}

// a reminder was just saved: make sure the timer fires by its due time
function wake(dueAt) {
    if (!started) return;
    const at = new Date(dueAt).getTime();
    if (Number.isNaN(at)) return;
    if (running) {
        wakeDuringTick = wakeDuringTick === null ? at : Math.min(wakeDuringTick, at);
        return;
    }
    if (armedAt === null || at < armedAt) arm(at);
}

// call from ClientReady. `options.adapter` replaces the Discord sends (tests). Never throws:
// a failing tick logs and tries again a minute later.
function startReminders(client, options = {}) {
    if (started) return running;
    started = true;
    adapter = options.adapter ?? reminders.discordAdapter(client);
    console.log('Reminders scheduler started.');
    return tick();
}

// call on shutdown, before client.destroy(): no new claims after this, and it waits up to 3 s
// for the delivery in flight
async function stopReminders() {
    started = false;
    clearTimeout(timer);
    timer = null;
    armedAt = null;
    wakeDuringTick = null;
    if (!running) return;
    let giveUp;
    const timeout = new Promise(resolve => { giveUp = setTimeout(resolve, STOP_WAIT_MS); });
    await Promise.race([running, timeout]);
    clearTimeout(giveUp);
}

// for tests: what the timer is doing
function schedulerState() {
    return { started, running: Boolean(running), armedAt };
}

module.exports = {
    INSTANCE_ID,
    schedulerState,
    MAX_SLEEP_MS,
    BATCH,
    nextDelay,
    runTickOnce,
    startReminders,
    stopReminders,
    wake,
};
