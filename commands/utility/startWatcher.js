const { MessageFlags, SlashCommandBuilder, AttachmentBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { diffLines } = require('diff');
const Watcher = require('../../models/watcherSchema.js');
const PendingApproval = require('../../models/pendingApprovalSchema.js');
const { fetchPublicText, urlProblem } = require('../../lib/safeFetch.js');
const config = require('../../config.json');
const crypto = require('node:crypto');

const activeWatchers = new Map(); // memory cache: url+userId → interval handle

const WATCH_INTERVAL_DEFAULT = 24; // hours
const WATCH_INTERVAL_MIN = 1; // hours
// setInterval treats delays above 2^31-1 ms (about 596.5 hours) as 1 ms
const WATCH_INTERVAL_MAX = 596; // hours

module.exports = {
    data: new SlashCommandBuilder()
        .setName('watch')
        .setDescription('Watches a website and notifies you if it changes.')
        .addStringOption(option =>
            option
                .setName('url')
                .setDescription('The website URL to watch')
                .setRequired(true)
        )
        .addIntegerOption(option =>
            option
                .setName('interval')
                .setDescription('How often to check (in hours, 1-596, default every 24 hours)')
                .setMinValue(WATCH_INTERVAL_MIN)
                .setMaxValue(WATCH_INTERVAL_MAX)
                .setRequired(false)
        ),

    async execute(interaction) {

        const url = interaction.options.getString('url');
        const intervalHours = interaction.options.getInteger('interval') || WATCH_INTERVAL_DEFAULT;
        const userId = interaction.user.id;
        const requestId = crypto.randomUUID();
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        const problem = urlProblem(url);
        if (problem) {
            await interaction.editReply(`-# error:\nAli won't watch that link, my friend: ${problem}.`);
            return;
        }

        const existing = await Watcher.findOne({ userId, url });
        if (existing) {
            await interaction.editReply(`I'm already keeping an eye on that link (every ${existing.intervalHours} hours).`);
            return;
        }

        try {
            const owner = await interaction.client.users.fetch(config.ownerId);

            await PendingApproval.create({ requestId, userId, url, intervalHours });

            const approvalEmbed = new EmbedBuilder()
                .setTitle('New Watch Request')
                .setDescription(`**User**: <@${userId}>\n**URL:** ${url}\n**Interval:** ${intervalHours}h`)
                .setColor('Yellow')
                .setTimestamp();

            const row = new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId(`approve_${requestId}`)
                    .setLabel('◯')
                    .setStyle(ButtonStyle.Success),
                new ButtonBuilder()
                    .setCustomId(`deny_${requestId}`)
                    .setLabel('☓')
                    .setStyle(ButtonStyle.Danger)
            );

            await owner.send({ embeds: [approvalEmbed], components: [row] });

            await interaction.editReply(
                `I'll let the boss know about your request... Ali guarantees nothing.`
            );

        } catch (err) {
            // usually the owner has DMs closed; the request can't be approved, so drop it
            console.error('Failed to send the watch request to the owner:', err.message);
            await PendingApproval.deleteOne({ requestId }).catch(() => {});
            await interaction.editReply(`-# error:\nAli couldn't reach the boss about your request, my friend. Try again later.`);
        }
    }
};

// -----------------------
// Watcher helper functions
// -----------------------

async function getWebsite(targetUrl) {
    // only public http(s) addresses, also after redirects, and at most a few MB
    const page = await fetchPublicText(targetUrl, {
        'User-Agent': 'Mozilla/5.0 (compatible; alifromjs/1.0)',
        'Accept': 'text/html,application/xhtml+xml',
    });
    const content = sanitizeHTML(page);
    const hash = simpleHash(content);
    return { content, hash };
}

function startWatcher(client, doc) {
    const key = `${doc.userId}:${doc.url}`;
    if (activeWatchers.has(key)) return;

    const intervalMs = clampIntervalHours(doc) * 60 * 60 * 1000;

    const handle = setInterval(async () => {
        try {
            const { content: newContent, hash: newHash } = await getWebsite(doc.url);

            const dbDoc = await Watcher.findOne({ userId: doc.userId, url: doc.url });
            if (!dbDoc) {
                clearInterval(handle);
                activeWatchers.delete(key);
                return;
            }

            if (newHash !== dbDoc.contentHash) {
                // diff against the page we saved, not one fetched at startup
                const changes = diffLines(dbDoc.lastContent ?? '', newContent);
                let diffOutput = '';

                for (const part of changes) {
                    if (!part.added && !part.removed) continue;
                    const prefix = part.added ? '+' : '-';
                    const lines = part.value.split('\n').filter(l => l.trim() !== '');
                    for (const line of lines) {
                        diffOutput += `${prefix}${line}\n`;
                    }
                }

                const safeUrl = doc.url
                    .replace(/^https?:\/\//i, '')
                    .replace(/[^a-zA-Z0-9._-]/g, '_')
                    .slice(0, 100);

                const filename = `diff-${safeUrl}-${Date.now()}.txt`;

                let preview = diffOutput.length > 1800
                    ? diffOutput.slice(0, 1800) + '\n... (see attached file for full diff)'
                    : diffOutput;

                dbDoc.contentHash = newHash;
                dbDoc.lastContent = newContent;
                dbDoc.lastChecked = new Date();
                await dbDoc.save();

                const user = await client.users.fetch(dbDoc.userId);
                if (diffOutput.trim() === '') {
                    // e.g. a watcher saved before we kept lastContent, or a whitespace-only change
                    await user.send(`Psst, Ali sees **${dbDoc.url}** has changed, but I can't put my finger on what. Take a look yourself, my friend.`);
                    return;
                }
                // attach straight from memory, so no diff files pile up in ./tmp
                const attachment = new AttachmentBuilder(Buffer.from(diffOutput, 'utf8'), { name: filename });

                await user.send({
                    content: `Psst, Ali sees **${dbDoc.url}** has changed!\nHere's the tea:\n` +
                        '```diff\n' + preview + '```',
                    files: [attachment]
                });
            } else {
                // nothing changed, but /listwatchers shows when we last looked
                dbDoc.lastChecked = new Date();
                await dbDoc.save();
            }
        } catch (err) {
            console.error(`Watcher error (${doc.url}):`, err.message);
        }
    }, intervalMs);

    activeWatchers.set(key, handle);
}

// watchers saved before the 1-596 hour limit may still hold an out-of-range interval
function clampIntervalHours(doc) {
    const hours = doc.intervalHours == null ? NaN : Number(doc.intervalHours);
    if (!Number.isFinite(hours)) {
        console.warn(`Watcher ${doc.url} for ${doc.userId} has no valid interval, using ${WATCH_INTERVAL_DEFAULT}h.`);
        return WATCH_INTERVAL_DEFAULT;
    }
    const clamped = Math.min(Math.max(hours, WATCH_INTERVAL_MIN), WATCH_INTERVAL_MAX);
    if (clamped !== hours) {
        console.warn(`Watcher ${doc.url} for ${doc.userId} has interval ${hours}h, using ${clamped}h.`);
    }
    return clamped;
}

function simpleHash(str) {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        const chr = str.charCodeAt(i);
        hash = ((hash << 5) - hash) + chr;
        hash |= 0;
    }
    return hash.toString();
}

function sanitizeHTML(html) {
    return html
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<[^>]+>/g, '')                  // remove all other tags
        .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/g, '')
        .replace(/\b\d{10,13}\b/g, '')
        .replace(/[ \t]+/g, ' ')
        .trim();
}

// -----------------------
// Rebuild watchers on startup
// -----------------------
module.exports.initWatchers = async (client) => {
    const docs = await Watcher.find({});
    console.log(`Restoring ${docs.length} website watchers...`);

    for (const doc of docs) {
        try {
            if (doc.lastContent == null) {
                // saved before lastContent existed: keep the current page as the baseline,
                // but leave contentHash alone so a change made while we were down is still reported
                const { content } = await getWebsite(doc.url);
                doc.lastContent = content;
                await doc.save();
            }
            startWatcher(client, doc);
        } catch (err) {
            console.error(`Failed to restore watcher for ${doc.url}:`, err.message);
        }
    }
};

// stop every running watcher timer, e.g. on shutdown
function stopWatchers() {
    for (const handle of activeWatchers.values()) clearInterval(handle);
    activeWatchers.clear();
}

module.exports.activeWatchers = activeWatchers;
module.exports.stopWatchers = stopWatchers;
module.exports.getWebsite = getWebsite;
module.exports.startWatcher = startWatcher;
