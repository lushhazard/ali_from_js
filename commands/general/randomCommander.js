const { SlashCommandBuilder } = require('discord.js');
const axios = require('axios');
const { createCanvas, loadImage } = require('canvas');
const fs = require('fs');
const { log } = require('console');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('randomcommander')
        .setDescription('Fetch random commanders from scryfall.')
        .addIntegerOption(option =>
            option.setName('amount')
                .setDescription('The number of commanders to fetch')
                .setRequired(true)
                .setMinValue(0)
                .setMaxValue(10)
        )
        .addStringOption(option =>
            option.setName('args')
                .setDescription('Additional filters for the query.')
                .setRequired(false)
        ),
    async execute(interaction) {
        const amount = interaction.options.getInteger('amount');
        const args = interaction.options.getString('args') || 'f:commander -t:background';
        const scryfallUrl = 'https://api.scryfall.com/cards/random?q=is%3Acommander';
        const finalUrl = `${scryfallUrl}+${encodeURIComponent(args)}`;
        console.log(finalUrl)

        try {
            // Validate amount
            if (amount === 0) {
                return interaction.reply("Zero commanders, coming right up... ");
            }
            await interaction.deferReply();

            // Prepare canvas to store images
            const cardw = 362;
            const cardh = 505;
            const smallw = 215;
            const smallh = 300;
            const smallwOffset = cardw - smallw;
            const smallhOffset = cardh - smallh;
            const canvas = createCanvas(cardw * amount, cardh);
            const ctx = canvas.getContext('2d');

            // fetch the commanders and create le collage
            for (let x = 0; x < amount; x++) {
                const response = await scryfallGet(finalUrl);
                const data = response.data;

                // double-faced cards keep their images on card_faces, not on the card itself
                const cardImgUrl = cardImageUrl(data);
                if (!cardImgUrl) {
                    return interaction.editReply("There was an error fetching the commander.");
                }

                // load the card image
                const cardImage = await loadImage(cardImgUrl);
                ctx.drawImage(cardImage, cardw * x, 0, cardw, cardh);

                // additional logic for partner and background images
                if (data.keywords.some(keyword => keyword.toLowerCase().includes('partner with'))) {
                    const partnerName = partnerWithName(data);
                    console.log(`partner with: ${partnerName}`);
                    const partnerResponse = await scryfallGet('https://api.scryfall.com/cards/named', { params: { exact: partnerName } });
                    const partnerImage = await loadImage(cardImageUrl(partnerResponse.data));
                    ctx.drawImage(partnerImage, cardw * x + smallwOffset, smallhOffset, smallw, smallh);
                }
                else if (data.keywords.some(keyword => keyword.toLowerCase().includes('partner'))) {
                    const partner = await randomPartnerFor(data);
                    const partnerImage = await loadImage(cardImageUrl(partner));
                    ctx.drawImage(partnerImage, cardw * x + smallwOffset, smallhOffset, smallw, smallh);
                }
                if (data.keywords.some(keyword => keyword.toLowerCase().includes('choose a background'))) {
                    const backgroundResponse = await scryfallGet('https://api.scryfall.com/cards/random?q=t%3Abackground');
                    const backgroundImgUrl = cardImageUrl(backgroundResponse.data);
                    const backgroundImage = await loadImage(backgroundImgUrl);
                    ctx.drawImage(backgroundImage, cardw * x + smallwOffset, smallhOffset, smallw, smallh);
                }
                if (data.keywords.some(keyword => keyword.toLowerCase().includes('friends forever'))) {
                    const ffResponse = await scryfallGet('https://api.scryfall.com/cards/random?q=o%3A%22friends+forever%22');
                    const ffImgUrl = cardImageUrl(ffResponse.data);
                    const ffImage = await loadImage(ffImgUrl);
                    ctx.drawImage(ffImage, cardw * x + smallwOffset, smallhOffset, smallw, smallh);
                }
            }
            const buffer = canvas.toBuffer('image/jpeg');
            const filePath = `./tmp/${interaction.user.id}_rcommander.jpeg`
	    fs.mkdirSync('./tmp',{recursive:true});
            fs.writeFileSync(filePath, buffer);

            // Send the image to Discord
            if (amount === 1) {
                await interaction.editReply({ content: `Here is your random commander, my friend.`, files: [filePath] });
            } else {
                await interaction.editReply({ content: `Here are your ${amount} random commanders, my friend.`, files: [filePath] });
            }

        } catch (error) {
            console.error(error);
            return interaction.editReply(`-# error:\nYour query came up empty, my friend.`);
        }
    }
};

// front-face image for single- and double-faced cards (modal_dfc, transform, ...)
function cardImageUrl(card) {
    return card?.image_uris?.normal ?? card?.card_faces?.[0]?.image_uris?.normal;
}

// "Partner with Pir, Imaginative Rascal (When this creature...)" -> "Pir, Imaginative Rascal"
function partnerWithName(card) {
    const oracleText = card.oracle_text ?? (card.card_faces ?? []).map(face => face.oracle_text ?? '').join('\n');
    const match = oracleText.match(/Partner with ([^(\n]+)/);
    if (!match) throw new Error(`No "Partner with" name found on ${card.name}`);
    return match[1].trim();
}

// a random generic-Partner commander that isn't the commander itself
async function randomPartnerFor(card) {
    const query = 'is:commander keyword:partner -keyword:"partner with"';
    for (let attempt = 0; attempt < 3; attempt++) {
        const response = await scryfallGet('https://api.scryfall.com/cards/random', { params: { q: query } });
        if (response.data.name !== card.name) return response.data;
    }
    throw new Error(`Could not find a partner for ${card.name}`);
}

// Scryfall allows about 2 searches a second and requires User-Agent and Accept headers.
// Every request waits its turn in one queue, so concurrent commands share the limit.
const SCRYFALL_DELAY_MS = 500;
let scryfallQueue = Promise.resolve();
function scryfallGet(url, config = {}) {
    const request = scryfallQueue.then(async () => {
        await new Promise(resolve => setTimeout(resolve, SCRYFALL_DELAY_MS));
        return axios.get(url, {
            ...config,
            headers: { 'User-Agent': 'alifromjs/1.0', 'Accept': 'application/json' },
        });
    });
    scryfallQueue = request.catch(() => {});
    return request;
}
