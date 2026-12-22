const { ActionRowBuilder, UserSelectMenuBuilder, SlashCommandBuilder, InteractionContextType, ButtonBuilder, ButtonStyle, MessageFlags } = require('discord.js');
const GameLog = require('../../models/gameLogSchema');
const GameDetails = require('../../models/gameDetailsSchema');
const getGameModel = require('../../models/scoreboardSchema');
const User = require('../../models/userSchema');
const { payAwards, formatSmooches, closeBetting, settleRound } = require('../../lib/smooches');
const { buildGameLog } = require('../../lib/gameLog');
const { announceRecords } = require('../../lib/records');
const { flushMilestones } = require('../../lib/milestones');


module.exports = {
    data: new SlashCommandBuilder()
        .setName('finishgame')
        .setContexts(InteractionContextType.Guild) // needs a server: reads interaction.guild
        .setDescription('Finish a game and register the winners and players')
        .addStringOption(option =>
            option.setName('game')
                .setDescription('The game that was played')
                .setAutocomplete(true)
                .setRequired(true)
        )
        .addNumberOption(option =>
            option.setName('time')
                .setDescription('Duration of the game in minutes')
                .setMinValue(1)
                .setRequired(false) // Time... is optional!
        ),

    async autocomplete(interaction) {
        // autocomplete game suggestions
        const guildId = interaction.guild.id;
        const games = await GameDetails.find({ guildId });
        let choices = games.map(game => game.gameName);
        const focusedOption = interaction.options.getFocused(true);
        const filtered = choices.filter(choice => choice.startsWith(focusedOption.value));
        await interaction.respond(
            filtered.slice(0, 25).map(choice => ({ name: choice, value: choice })),
        );
    },
    async execute(interaction) {
        const guildId = interaction.guild.id;
        const gameName = interaction.options.getString('game').toLowerCase();
        const gameDetails = await GameDetails.findOne({ guildId, gameName });

        if (!gameDetails) {
            return interaction.reply({
                content: `The game \`${gameName}\` is not registered yet my friend. Please register it first.`,
            });
        }
        const providedTime = interaction.options.getNumber('time');
        let gameTimeSeconds = providedTime != null ? Math.round(providedTime * 60) : null;

        // a running game with no (valid) start time can't be timed: ask for the duration instead
        if (gameTimeSeconds == null && gameDetails.currentlyActive && gameDetails.gameTime) {
            const gameStartTime = gameDetails.gameTime;
            // convert milliseconds to seconds
            gameTimeSeconds = Math.floor((Date.now() - gameStartTime) / 1000);
        }
        if (!Number.isFinite(gameTimeSeconds)) gameTimeSeconds = null;

        if (gameTimeSeconds == null) {
            return await interaction.reply({
                content: 'Please remember to provide the game duration my friend. (in minutes)',
            });
        }
        // no more bets once the results are being written down. A round on a game that isn't running
        // is a leftover from a failed settlement: /startgame or /smoochadmin refundbets hands those back.
        const roundId = gameDetails.currentlyActive ? gameDetails.roundId : null;
        if (roundId) {
            try {
                await closeBetting(guildId, gameName, roundId);
            } catch (error) {
                console.error(`Could not close betting for ${gameName} in ${guildId}:`, error);
            }
        }
        // how the game was timed, for the log. A typed time wins over a running timer,
        // but the timer's start is still a real fact about the game.
        const timerRunning = gameDetails.currentlyActive && gameDetails.gameTime;
        const meta = {
            durationSource: providedTime != null ? 'manual' : 'timer',
            startedAt: timerRunning ? new Date(gameDetails.gameTime) : null,
            startedBy: gameDetails.currentlyActive ? gameDetails.startedBy ?? null : null,
        };
        // if time is already available, proceed with the game results
        // the timer is stopped on Done, so an abandoned menu leaves it running
        await handleGameFinish(interaction, gameName, gameTimeSeconds, roundId, meta);
    },
};

async function handleGameFinish(interaction, gameName, gameTimeSeconds, roundId, meta) {
    const winnersSelect = new UserSelectMenuBuilder()
        .setCustomId('winners')
        .setPlaceholder('Select winners')
        .setMinValues(1)
        .setMaxValues(10);

    const playersSelect = new UserSelectMenuBuilder()
        .setCustomId('losers')
        .setPlaceholder('Select losers')
        .setMinValues(1)
        .setMaxValues(10);

    const doneButton = new ButtonBuilder()
        .setCustomId('done')
        .setLabel('Done')
        .setStyle(ButtonStyle.Success);

    // Create action rows for UI
    const row1 = new ActionRowBuilder().addComponents(winnersSelect);
    const row2 = new ActionRowBuilder().addComponents(playersSelect);
    const row3 = new ActionRowBuilder().addComponents(doneButton);

    await interaction.reply({
        content: 'Please tell me who the winners and losers were for this game, then press **Done**.',
        components: [row1, row2, row3],
    });
    const reply = await interaction.fetchReply();
    // Collector to handle user interactions
    const collector = reply.createMessageComponentCollector({
        time: 120000, // 2-minute timeout
    });

    let winners = [];
    let losers = [];
    let doneHandled = false;
    // userId -> display name, from the users Discord resolves for each select menu
    const playerNames = new Map();
    // other bots can be picked in the menus; they play but don't get paid
    const botIds = new Set();

    collector.on('collect', async (collectedInteraction) => {
        try {
            const { customId, values, user } = collectedInteraction;

            if (!(user.id === interaction.user.id)) {
                return collectedInteraction.reply({
                    content: `-# Psst, my friend, don't meddle in other people's business. Go play a game or something.`,
                    flags: MessageFlags.Ephemeral
                });
            }
            if (customId === 'winners' || customId === 'losers') {
                collectedInteraction.users.forEach(u => {
                    playerNames.set(u.id, u.displayName);
                    if (u.bot) botIds.add(u.id);
                });
            }
            if (customId === 'winners') {
                winners = values;
                await collectedInteraction.update({
                    content: `✔ **Winners selected:** ${winners.map(v => `<@${v}>`).join(', ')}`,
                    components: [row1, row2, row3],
                });
            }
            else if (customId === 'losers') {
                losers = values;
                await collectedInteraction.update({
                    content: `✔ **Losers selected:** ${losers.map(p => `<@${p}>`).join(', ')}`,
                    components: [row1, row2, row3],
                });
            }
            else if (customId === 'done') {
                console.log('elapsed since click:', Date.now() - collectedInteraction.createdTimestamp, 'ms');
                if (collector.ended || doneHandled) return;
                if (!winners.length || !losers.length) {
                    return collectedInteraction.reply({
                        content: `
	My friend! Please tell me about the winners *and* losers before finishing!\n
	If you intended for there to be no winners or no losers, put Ali there. I will take care of it.
	`,
                        flags: MessageFlags.Ephemeral
                    });
                }
                // Ali stands in for "nobody", so it never counts as a player, and a winner can't also lose
                const botId = interaction.client.user.id;
                const finalWinners = winners.filter(playerId => playerId !== botId);
                const finalLosers = losers.filter(playerId => playerId !== botId && !finalWinners.includes(playerId));
                if (!finalWinners.length && !finalLosers.length) {
                    return collectedInteraction.reply({
                        content: `My friend, a game with nobody in it? Ali can't write that down. Pick at least one real player.`,
                        flags: MessageFlags.Ephemeral
                    });
                }
                doneHandled = true;
                await collectedInteraction.deferUpdate();

                await fillMissingNames([...finalWinners, ...finalLosers], playerNames, interaction.client);
                const gameLogId = await registerGameResults(finalWinners, finalLosers, interaction, gameName, gameTimeSeconds, playerNames, roundId, meta, botIds);
                if (!gameLogId) {
                    // nothing else has been recorded yet (scoreboard, timer, awards, bets), so the user can just retry
                    doneHandled = false;
                    await collectedInteraction.editReply({
                        content: `-# error:\nMy notebook slipped and Ali couldn't write the results down. Press **Done** to try again, my friend.`,
                        components: [row1, row2, row3],
                    });
                    return;
                }
                // the results are in the game log now; a scoreboard failure shouldn't undo the rest
                let scoreboardFailed = false;
                try {
                    await updateScoreboard(finalWinners, finalLosers, interaction, gameName, gameTimeSeconds, playerNames);
                } catch (error) {
                    console.error(`Could not update the scoreboard for ${gameName} in ${interaction.guild.id}:`, error);
                    scoreboardFailed = true;
                }
                await stopTimer(interaction.guild.id, gameName);
                const awardResult = await awardSmooches(interaction.guild.id, gameName, gameLogId, finalWinners, finalLosers, botIds);
                const betResult = await settleBets(interaction.guild.id, gameName, roundId, finalWinners, finalLosers);
                let completionMessage = await generateCompletionMessage(finalWinners, finalLosers, awardResult);
                completionMessage += betNotes(betResult);
                if (scoreboardFailed) {
                    completionMessage += `\n-# error: the results are saved, but Ali couldn't update everyone's scoreboard and stats.`;
                }

                // deferUpdate した後は editReply で本文を書き換える
                await collectedInteraction.editReply({
                    content: completionMessage,
                    components: [],
                });
                collector.stop();
                // its own follow-up after the summary, so a slow scan never delays the results. Never throws.
                await announceRecords(collectedInteraction, interaction.guild.id, gameName, gameLogId);
                // milestones after the records message; last, so a slow flush can't run into the menu's time limit
                await flushMilestones(collectedInteraction);
            }
        } catch (err) {
            console.error('Error handling collected interaction:', err);
            // ここで落とさず、ログだけ残して処理を続ける
            // after Done, don't leave the menu up with buttons that no longer do anything
            if (collectedInteraction.customId === 'done' && collectedInteraction.deferred) {
                collector.stop('error');
                await collectedInteraction.editReply({
                    content: `-# error:\nMy notebook caught on fire while writing this game down... Ali apologizes, my friend.`,
                    components: [],
                }).catch(replyErr => console.error('Could not send the error reply:', replyErr));
            }
        }
    });

    collector.on('end', (_, reason) => {
        if (reason === 'time') {
            interaction.followUp({ content: '⏳ You took too long! Try again.', components: [] })
                .catch(err => console.error('Could not send the timeout message:', err));
        }
    });
}

// update in place: the document loaded in execute is up to two minutes old by now
async function stopTimer(guildId, gameName) {
    try {
        await GameDetails.updateOne({ guildId, gameName }, { $set: { currentlyActive: false } });
    } catch (error) {
        console.error(`Could not stop the timer for ${gameName} in ${guildId}:`, error);
    }
}

// results come first, money second: a wallet failure must never lose the results
async function awardSmooches(guildId, gameName, gameLogId, winners, losers, botIds) {
    // without its log the game can't count towards the range or the cooldown, so pay nothing
    if (!gameLogId) return null;
    try {
        const isHuman = playerId => !botIds.has(playerId);
        return await payAwards(guildId, gameName, gameLogId, winners.filter(isHuman), losers.filter(isHuman));
    } catch (error) {
        console.error(`Could not award smooches for ${gameName} in ${guildId}:`, error);
        return null;
    }
}

// returns settleRound's summary, null when there was no round, or { error: true }
async function settleBets(guildId, gameName, roundId, winners, losers) {
    if (!roundId) return null;
    try {
        return await settleRound(guildId, gameName, roundId, winners, losers);
    } catch (error) {
        console.error(`Could not settle bets on ${gameName} in ${guildId} (round ${roundId}):`, error);
        return { error: true };
    }
}

// the select menus should have given us every name; fetch any that are still missing
async function fillMissingNames(playerIds, playerNames, client) {
    for (const playerId of playerIds) {
        if (playerNames.has(playerId)) continue;
        try {
            const user = await client.users.fetch(playerId);
            playerNames.set(playerId, user.displayName);
        } catch (error) {
            console.error(`Could not fetch user ${playerId}:`, error.message);
        }
    }
}

// meta: { durationSource, startedAt, startedBy } from execute
async function registerGameResults(winners, losers, interaction, gameName, gameTimeSeconds, playerNames, roundId, meta, botIds) {
    try {
        if (gameTimeSeconds == null) {
            throw new Error('Game duration is missing.');
        }
        const guildId = interaction.guild.id;
        const gameLog = new GameLog(buildGameLog({
            guildId,
            gameName,
            winners,
            losers,
            playerNames,
            botIds,
            gameTimeSeconds,
            ...meta,
            finishedBy: interaction.user.id,
            channelId: interaction.channelId,
            roundId,
        }));
        await gameLog.save();
        console.log(`Game results saved for ${gameName} in ${guildId}`);
        return gameLog._id;
    } catch (error) {
        console.error('Error saving game results:', error);
        return null;
    }
}

// update scoreboard and user stats
async function updateScoreboard(winners, losers, interaction, gameName, gameTimeSeconds, playerNames) {
    const allPlayers = [...winners, ...losers]; // Combine winners and losers into all players

    const guildId = interaction.guild.id;

    const GameModel = getGameModel(guildId, gameName);

    for (const playerId of allPlayers) {
        // undefined if Discord couldn't tell us; then we keep whatever name we already had
        const playerName = playerNames.get(playerId);

        // check if a scoreboard entry exists for this player in this game
        let playerStats = await GameModel.findOne({ playerId });
        let userStats = await User.findOne({ userId: playerId });

        // if no entry, create a new one
        if (!playerStats) {
            playerStats = new GameModel({
                guildId,
                playerId,
                playerName: playerName ?? 'Unknown',
                gamesWon: 0,
                gamesPlayed: 0,
            });
        }
        if (!userStats) {
            userStats = new User({
                userId: playerId,
                userName: playerName ?? 'Unknown',
            });
        }

        if (playerName) {
            playerStats.playerName = playerName;
            userStats.userName = playerName;
        }

        // Increment games played
        playerStats.gamesPlayed++;
        userStats.gamesPlayed++;

        // If the player is a winner, increment their games won
        if (winners.includes(playerId)) {
            playerStats.gamesWon++;
            userStats.gamesWon++;
            userStats.currentWinStreak++;
        } else {
            userStats.currentWinStreak = 0;
        }

        // new longest game played?
        if (userStats.longestGameDuration < gameTimeSeconds) {
            userStats.longestGameDuration = gameTimeSeconds;
            userStats.longestGameName = gameName;
        }


        // Save the updated player stats
        await playerStats.save();
        await userStats.save();
    }

    console.log('Scoreboard updated!');
}

async function generateCompletionMessage(winners, losers, awardResult) {
    console.log(`
generating completion message:\n
win ${winners} length ${winners.length}
\nlose ${losers} length ${losers.length}
`)
    const paid = new Map((awardResult?.awards ?? []).map(award => [award.playerId, award.amount]));
    const mention = playerId => paid.has(playerId)
        ? `<@${playerId}> (+${formatSmooches(paid.get(playerId))})`
        : `<@${playerId}>`;
    let compMessage = `
I've written down the results!\n
🏆 **Winners:** ${winners.map(mention).join(', ')}\n
<:WAJAJA:1193956228242620606> **Losers:** ${losers.map(mention).join(', ')}
`;
    if (winners.length == 0) {
        let regex = /Winners:.*/i;
        compMessage = compMessage.replace(regex, "Winner:** ... Nobody? What?");
    } else if (winners.length == 1) {
        compMessage = compMessage.replace("Winners", "Winner");
    }
    if (losers.length == 0) {
        let regex = /Losers:.*/i;
        compMessage = compMessage.replace(regex, "Losers:** ... Nobody.");
    } else if (losers.length == 1) {
        compMessage = compMessage.replace("Losers", "Loser");
    }
    return compMessage + smoochNotes(winners, losers, awardResult);
}

// small print under the results about anyone who wasn't paid
function smoochNotes(winners, losers, awardResult) {
    if (!awardResult) {
        return '-# error: my purse got stuck, so no Smooches were handed out this time. Ali apologizes.\n';
    }
    if (awardResult.skipped === 'players' && winners.length + losers.length === 1) {
        return '-# No Smooches for playing alone, my friend. Find some company!\n';
    }
    if (awardResult.cooldown.length) {
        const names = awardResult.cooldown.map(playerId => `<@${playerId}>`).join(', ');
        return `-# ${names}: no Smooches this time, my friend. You were only just paid for this game. Even Ali needs a break.\n`;
    }
    return '';
}


// the betting table's results, under the game's
function betNotes(betResult) {
    if (!betResult) return '';
    if (betResult.error) {
        return '-# error: the betting table got knocked over. The stakes are safe, an admin can return them with `/smoochadmin refundbets`.\n';
    }
    const { pot, bettors } = betResult;
    if (!bettors.length) return '';

    const winners = bettors.filter(b => b.status === 'won');
    const losers = bettors.filter(b => b.status === 'lost');
    const refunded = bettors.filter(b => b.status === 'refunded');
    const names = list => list.map(b => `<@${b.bettorId}>`).join(', ');

    if (!winners.length) {
        return '💋 Nobody backed a winner, so every stake goes back to its owner.\n';
    }
    let notes = `💋 The pot of ${formatSmooches(pot)} is settled: `
        + winners.map(b => `<@${b.bettorId}> takes ${formatSmooches(b.payout)}`).join(', ') + '.';
    if (losers.length) notes += ` Better luck next time, ${names(losers)}.`;
    notes += '\n';
    if (refunded.length) {
        notes += `-# ${names(refunded)}: you backed someone who didn't play, so your stake went back to your purse.\n`;
    }
    return notes;
}
