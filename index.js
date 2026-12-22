const fs = require('node:fs');
const path = require('node:path');
const { Client, Collection, Events, GatewayIntentBits, MessageFlags } = require('discord.js');
const config = require('./config.json');
const { initWatchers, startWatcher, getWebsite, stopWatchers } = require('./commands/utility/startWatcher.js');
const Watcher = require('./models/watcherSchema.js');
const PendingApproval = require('./models/pendingApprovalSchema.js');
const { startReminders, stopReminders } = require('./lib/reminderScheduler.js');
const { handleButton: handleReminderButton } = require('./commands/utility/remind.js');
const { flushMilestones } = require('./lib/milestones.js'); // also registers the milestone listener
const mongoose = require('mongoose');

// new client instance
const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
    ],
});

client.commands = new Collection();

const foldersPath = path.join(__dirname, 'commands');
// only folders: a stray file here (e.g. .DS_Store) would make the readdirSync below throw
const commandFolders = fs.readdirSync(foldersPath, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name);

for (const folder of commandFolders) {
    const commandsPath = path.join(foldersPath, folder);
    const commandFiles = fs.readdirSync(commandsPath).filter(file => file.endsWith('.js'));
    for (const file of commandFiles) {
        const filePath = path.join(commandsPath, file);
        const command = require(filePath);
        // Set a new item in the Collection with the key as the command name and the value as the exported module
        if ('data' in command && 'execute' in command) {
            client.commands.set(command.data.name, command);
        } else {
            console.log(`[WARNING] The command at ${filePath} is missing a required "data" or "execute" property.`);
        }
    }
}
// readyyyy
client.once(Events.ClientReady, async readyClient => {
    console.log(`Ready! Logged in as ${readyClient.user.tag}`);
    try {
        await initWatchers(client);
        console.log('Website watchers initialized successfully.');
    } catch (err) {
        console.error('Failed to initialize website watchers:', err);
    }
    startReminders(client);
});
// command event handler
client.on(Events.InteractionCreate, async interaction => {

    if (interaction.isChatInputCommand()) {
        const command = interaction.client.commands.get(interaction.commandName);

        if (!command) {
            console.error(`No command matching ${interaction.commandName} was found.`);
            return;
        }

        try {
            await command.execute(interaction);
            // celebrate any milestone the command's Smooches reached, below its reply
            if (interaction.inGuild()) await flushMilestones(interaction, { userId: interaction.user.id });
        } catch (error) {
            console.error(error);
            try {
                if (interaction.replied || interaction.deferred) {
                    await interaction.followUp({ content: 'There was an error while executing this command!', flags: MessageFlags.Ephemeral });
                } else {
                    await interaction.reply({ content: 'There was an error while executing this command!', flags: MessageFlags.Ephemeral });
                }
            } catch (replyError) {
                console.error('Could not send the error reply:', replyError);
            }
        }
    } else if (interaction.isAutocomplete()) {

        const command = interaction.client.commands.get(interaction.commandName);

        if (!command) {
            console.error(`No command matching ${interaction.commandName} was found.`);
            return;
        }

        try {
            await command.autocomplete(interaction);
        } catch (error) {
            // autocomplete interactions can't be replied to, so just log it
            console.error(`Autocomplete error in ${interaction.commandName}:`, error);
        }
    }

    if (interaction.isButton()) { // button..!
        if (interaction.customId.startsWith('remind_')) {
            await handleReminderButton(interaction);
            return;
        }
        if (!interaction.customId.startsWith('approve_') && !interaction.customId.startsWith('deny_')) {
            return;
        }
        try {
            await handleApprovalButton(interaction);
        } catch (error) {
            console.error('Approval button error:', error);
        }
    }
});

async function handleApprovalButton(interaction) {
    const [action, requestId] = interaction.customId.split('_');

    if (interaction.user.id !== config.ownerId) {
        await interaction.reply({ content: "nuh uh!", flags: MessageFlags.Ephemeral });
        return;
    }

    // claim the request atomically, so a double-click can't approve it twice
    const request = await PendingApproval.findOneAndDelete({ requestId });
    if (!request) {
        await interaction.reply({ content: 'Ali is having trouble finding that request. It may have been handled already, or expired.', flags: MessageFlags.Ephemeral });
        return;
    }
    const { userId, url, intervalHours } = request;

    if (action === 'approve') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const { content, hash: contentHash } = await getWebsite(url);

            const doc = await Watcher.create({
                userId,
                guildId: null,
                url,
                contentHash,
                lastContent: content,
                intervalHours
            });

            startWatcher(interaction.client, doc);

            await interaction.editReply(`Approved and started watching **${url}** for <@${userId}>.`);
        } catch (err) {
            console.error('Approval failed:', err);
            // put the request back so the owner can press Approve again
            await PendingApproval.create({ requestId, userId, url, intervalHours, createdAt: request.createdAt })
                .catch(restoreErr => console.error('Could not restore the pending request:', restoreErr));
            await interaction.editReply(`Error starting watcher: ${err.message}`);
            return;
        }
        await removeButtons(interaction);
        await notifyUser(interaction.client, userId, `Boss says he approved your watch request for ${url}, my friend.`);
    }

    if (action === 'deny') {
        await interaction.reply({ content: `Denied watcher request for **${url}**.`, flags: MessageFlags.Ephemeral });
        await removeButtons(interaction);
        await notifyUser(interaction.client, userId, `Boss says your request to watch ${url} is a no-go.`);
    }
}

// a handled request's buttons do nothing, so take them off the owner's DM
async function removeButtons(interaction) {
    try {
        await interaction.message.edit({ components: [] });
    } catch (err) {
        console.error('Could not remove the approval buttons:', err.message);
    }
}

// DMs fail when the user has them closed; that shouldn't take the bot down
async function notifyUser(client, userId, message) {
    try {
        const user = await client.users.fetch(userId);
        await user.send(message);
    } catch (err) {
        console.error(`Could not DM user ${userId}:`, err.message);
    }
}

client.on(Events.Error, error => console.error('Discord client error:', error));
process.on('unhandledRejection', error => console.error('Unhandled promise rejection:', error));

// connect to MongoDB before going online: every command and the watchers need it.
// If either step fails, exit non-zero so Docker or systemd can restart the bot.
async function start() {
    try {
        await mongoose.connect(config.mongoURI);
        console.log('Connected to MongoDB');
        await client.login(config.token);
    } catch (err) {
        console.error('Startup failed:', err);
        process.exit(1);
    }
}

// `docker stop` sends SIGTERM and kills the process 10 s later; Ctrl+C sends SIGINT.
// Stop the watchers, leave the gateway and close the database before exiting.
let shuttingDown = false;
async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received, shutting down...`);
    setTimeout(() => process.exit(1), 8000).unref(); // don't hang if something won't close
    try {
        stopWatchers();
        await stopReminders();
        await client.destroy();
        await mongoose.disconnect();
        process.exit(0);
    } catch (err) {
        console.error('Error during shutdown:', err);
        process.exit(1);
    }
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

start();
