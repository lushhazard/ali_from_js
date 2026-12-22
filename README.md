# ali_from_js
needs mongodb, node, npm, etc.

needs some special folders for storage too so just run
`mkdir db tmp` (linux)

run `npm install discord.js mongoose canvas diff` to install dependencies.

expects a `config.json` in the top directory with the following contents:
```json
{
  "token": "blablablablablablabla",
  "clientId": "123456789",
  "ownerId": "123456789",
  "guildId": "123456789",
  "mongoURI": "mongodb:address"
}
```

## docker

every push to `main` builds an image and publishes it to `ghcr.io/lushhazard/ali_from_js`
(pull requests are built but not published). mongodb is not included, so point `mongoURI`
at a database the container can reach, then mount your `config.json`:

```sh
docker run -d --name ali -v "$(pwd)/config.json:/app/config.json:ro" ghcr.io/lushhazard/ali_from_js:latest
```

register slash commands with the same image:

```sh
docker run --rm -v "$(pwd)/config.json:/app/config.json:ro" ghcr.io/lushhazard/ali_from_js:latest node utility/deploy-commands-testing.js
```
