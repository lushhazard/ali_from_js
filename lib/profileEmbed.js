// /profile: turns what lib/profile.js gathered into the embed. Pure: no database, no replies.
const { EmbedBuilder, escapeMarkdown, time } = require('discord.js');
const { formatSmooches } = require('./smooches');
const { TOP_GAMES } = require('./profile');
const { progressBar } = require('./milestones');
const { EMBED_COLOUR } = require('./smoochChart'); // loads without canvas

const FALLBACK_COLOUR = EMBED_COLOUR; // lipstick pink, as /smooches uses, for members without a role colour
const RECORDS_FIELD = '🏆 Records in this server';
const PROFILE_IMAGE = 'purse.png';
const TOP_RECORDS = 5;
const RECENT_MILESTONES = 6;
const FIELD_LIMIT = 1024;
const EMBED_LIMIT = 6000;
// dropped in this order if the embed is ever too long
const DROPPABLE = ['📊 Top games', RECORDS_FIELD, '🏅 Milestones'];

// ---- pure helpers ----

function winRate(played, won) {
    if (!played) return '0%';
    return `${Math.round(won / played * 100)}%`;
}

function formatDuration(seconds) {
    const total = Math.max(0, Math.round(seconds || 0));
    if (total < 60) return `${total}s`;
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    return hours ? `${hours}h ${minutes}m` : `${minutes}m`;
}

// game names are stored lowercased; show them like /scoreboard does
function titleCase(gameName) {
    const name = String(gameName ?? '');
    return escapeMarkdown(name.charAt(0).toUpperCase() + name.slice(1));
}

function flavour(gamesPlayed) {
    if (gamesPlayed >= 50) return 'A legend of the bazaar. Ali bows.';
    if (gamesPlayed >= 10) return 'A familiar face at my tables.';
    if (gamesPlayed >= 1) return 'Still learning where the good stalls are.';
    return 'A fresh face in the bazaar.';
}

function plural(count, word) {
    return `${count} ${word}${count === 1 ? '' : 's'}`;
}

// a field value Discord accepts: at most 1024 characters, cut at a line break where possible
function fitField(text) {
    const value = String(text ?? '');
    if (value.length <= FIELD_LIMIT) return value;
    const cut = value.slice(0, FIELD_LIMIT - 2);
    const lineEnd = cut.lastIndexOf('\n');
    return lineEnd > 0 ? `${cut.slice(0, lineEnd)}\n…` : `${cut}…`;
}

// what Discord counts towards the 6000-character limit
function embedLength(json) {
    return (json.title?.length ?? 0)
        + (json.description?.length ?? 0)
        + (json.author?.name?.length ?? 0)
        + (json.footer?.text?.length ?? 0)
        + (json.fields ?? []).reduce((sum, field) => sum + field.name.length + field.value.length, 0);
}

function moreLine(shown, total) {
    return total > shown ? `-# ...and ${total - shown} more` : null;
}

function lines(...parts) {
    return parts.filter(part => part != null && part !== '').join('\n');
}

// ---- fields, in the order they appear ----

function purseField(profile) {
    if (profile.failed?.includes('wallet')) return null;
    if (!profile.wallet) return { name: '💰 Purse', value: 'No purse yet.', inline: true };
    const rank = profile.rank ? `Rank #${profile.rank.position} of ${profile.rank.total}` : null;
    return { name: '💰 Purse', value: lines(`**${formatSmooches(profile.wallet.balance)}**`, rank), inline: true };
}

function lifetimeField({ wallet }) {
    if (!wallet) return null;
    return {
        name: '📜 Lifetime',
        value: lines(
            `Earned from games: ${formatSmooches(wallet.totalAwarded ?? 0)}`,
            wallet.totalBetWon ? `Won on bets: +${formatSmooches(wallet.totalBetWon)}` : null,
            wallet.totalBetLost ? `Lost on bets: ${formatSmooches(wallet.totalBetLost)}` : null,
        ),
        inline: true,
    };
}

function bettingField({ bets }) {
    if (!bets || bets.failed) return null;
    if (!bets.rounds) {
        return { name: '💋 Betting', value: 'Hasn\'t wagered a single Smooch. Wise... or cowardly?', inline: true };
    }
    return {
        name: '💋 Betting',
        value: lines(
            plural(bets.rounds, 'round'),
            `${bets.won} won · ${bets.lost} lost`,
            bets.refunded ? `${bets.refunded} refunded` : null,
            bets.open ? `${bets.open} open` : null,
            bets.bestPayout ? `Best haul: ${formatSmooches(bets.bestPayout)}` : null,
        ),
        inline: true,
    };
}

function gamesField({ games, extras }) {
    if (!games || games.failed) return null;
    if (!games.played) {
        return { name: '🎲 Games here', value: 'Hasn\'t sat at a table yet. The dice are waiting.', inline: true };
    }
    const last = extras?.lastPlayedAt && extras?.lastGameName
        ? `Last: ${titleCase(extras.lastGameName)}, ${time(new Date(extras.lastPlayedAt), 'R')}`
        : null;
    return {
        name: '🎲 Games here',
        value: lines(
            `${games.played} played`,
            `${games.won} won (${winRate(games.played, games.won)})`,
            `${games.distinct} different game${games.distinct === 1 ? '' : 's'}`,
            extras?.totalSeconds ? `${formatDuration(extras.totalSeconds)} at the tables` : null,
            last,
        ),
        inline: true,
    };
}

function favouriteField({ games }) {
    const favourite = games?.failed ? null : games?.perGame?.[0];
    if (!favourite) return null;
    return {
        name: '❤️ Favourite',
        value: lines(titleCase(favourite.gameName), `${favourite.played} played · ${favourite.won} won`),
        inline: true,
    };
}

function bazaarField({ wallet }, { joinedAt, inGuild }) {
    const joined = inGuild
        ? (joinedAt ? `Joined ${time(new Date(joinedAt), 'D')}` : null)
        : 'No longer in this bazaar';
    const opened = wallet?.createdAt ? `Purse opened ${time(new Date(wallet.createdAt), 'R')}` : null;
    return { name: '🕰️ In the bazaar', value: lines(joined, opened) || 'A regular of this bazaar.', inline: true };
}

function topGamesField({ games }) {
    const perGame = games?.failed ? [] : games?.perGame ?? [];
    // with one game the favourite already says it all
    if (perGame.length <= 1) return null;
    const shown = perGame.slice(0, TOP_GAMES);
    return {
        name: '📊 Top games',
        value: lines(
            ...shown.map(game => `${titleCase(game.gameName)}: ${game.played} played, ${game.won} won (${winRate(game.played, game.won)})`),
            moreLine(shown.length, perGame.length),
        ),
        inline: false,
    };
}

function recordsField({ records }) {
    if (!records) return null;
    if (!records.length) return { name: RECORDS_FIELD, value: 'None yet. Go break something, my friend.', inline: false };
    const shown = records.slice(0, TOP_RECORDS);
    return {
        name: RECORDS_FIELD,
        value: lines(
            ...shown.map(record => {
                const emoji = record.emoji ? `${record.emoji} ` : '';
                const game = record.gameName ? ` (${titleCase(record.gameName)})` : '';
                return `${emoji}${escapeMarkdown(String(record.label))}: ${escapeMarkdown(String(record.value))}${game}`;
            }),
            moreLine(shown.length, records.length),
        ),
        inline: false,
    };
}

function milestonesField({ milestones }) {
    if (!milestones) return null;
    const reached = milestones.reached ?? [];
    const next = milestones.next
        ? lines(
            `Next: ${escapeMarkdown(String(milestones.next.label))} (${formatSmooches(milestones.next.remaining)} to go)`,
            Number.isFinite(milestones.next.progress) ? progressBar(milestones.next.progress) : null,
        )
        : null;
    // no milestones set up at all: nothing worth a field
    if (!reached.length && !next) return null;
    if (!reached.length) return { name: '🏅 Milestones', value: `None yet. ${next}`, inline: false };
    const recent = reached.slice(-RECENT_MILESTONES).map(milestone => escapeMarkdown(String(milestone.label))).join(' · ');
    const prefix = reached.length > RECENT_MILESTONES ? `${reached.length} reached: ` : '';
    return {
        name: '🏅 Milestones',
        value: lines(`${prefix}${recent}`, next ?? 'Every milestone reached. Ali is impressed.'),
        inline: false,
    };
}

function globalField({ global }) {
    if (!global) return null;
    const played = global.gamesPlayed ?? 0;
    const won = global.gamesWon ?? 0;
    const longestName = global.longestGameName && global.longestGameName !== 'Unknown'
        ? ` (${escapeMarkdown(global.longestGameName)})`
        : '';
    return {
        name: '🌍 Across all bazaars',
        value: lines(
            `${played} played · ${won} won (${winRate(played, won)}) · win streak ${global.currentWinStreak ?? 0}`,
            global.longestGameDuration > 0 ? `Longest game: ${formatDuration(global.longestGameDuration)}${longestName}` : null,
        ),
        inline: false,
    };
}

// ---- the embed ----

// profile: from getProfile. name: display name; color: the member's role colour (0 for none);
// joinedAt: when they joined this server; inGuild: still a member; self: their own page;
// hasImage: a purse graph is attached as PROFILE_IMAGE.
function buildProfileEmbed(profile, { name, avatarURL = null, color = 0, joinedAt = null, inGuild = true, self = false, hasImage = false }) {
    const safeName = escapeMarkdown(String(name));
    const tier = profile.games?.failed ? null : flavour(profile.games?.played ?? 0);
    const description = (self
        ? ['Ah, my friend!', tier, 'Let me find your page...']
        : [`*${safeName}*? Ali keeps notes on everyone.`, tier]
    ).filter(Boolean).join(' ');

    let fields = [
        purseField(profile),
        lifetimeField(profile),
        bettingField(profile),
        gamesField(profile),
        favouriteField(profile),
        bazaarField(profile, { joinedAt, inGuild }),
        topGamesField(profile),
        recordsField(profile),
        milestonesField(profile),
        globalField(profile),
    ]
        .filter(field => field && field.value)
        .map(field => ({ ...field, value: fitField(field.value) }));

    const embed = new EmbedBuilder()
        .setColor(color || FALLBACK_COLOUR)
        .setAuthor({ name: String(name), iconURL: avatarURL ?? undefined })
        .setTitle(`Ali's notebook: ${safeName}`)
        .setDescription(description)
        .setFooter({ text: 'Ali\'s notebook' })
        .setTimestamp();
    if (avatarURL) embed.setThumbnail(avatarURL);
    if (hasImage) embed.setImage(`attachment://${PROFILE_IMAGE}`);

    // the line caps keep a real profile far below the limit; this is the safety net
    const base = embedLength(embed.toJSON());
    for (const droppable of DROPPABLE) {
        const length = base + fields.reduce((sum, field) => sum + field.name.length + field.value.length, 0);
        if (length <= EMBED_LIMIT) break;
        fields = fields.filter(field => field.name !== droppable);
    }

    embed.addFields(fields);
    return { embed };
}

module.exports = {
    FALLBACK_COLOUR,
    RECORDS_FIELD,
    PROFILE_IMAGE,
    winRate,
    formatDuration,
    titleCase,
    flavour,
    fitField,
    embedLength,
    buildProfileEmbed,
};
