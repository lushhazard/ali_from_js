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

## tests

`npm run test:local` starts a throwaway mongod (on port 27018, with a temporary data folder),
runs the tests against it and removes it again. it never touches `./db/`.

if mongod isn't on your `PATH`, or 27018 is taken, copy `tests/config.example.json` to
`tests/config.local.json` (gitignored) and set `mongod` and `port` there, or use the `MONGOD` and
`MONGO_TEST_PORT` environment variables. to use a test server that's already running, set
`MONGO_TEST_URI` (or `uri` in the config). the database name must contain `test`.

`npm test` runs the tests against `MONGO_TEST_URI`. without it the database tests are skipped.
github actions runs the full suite against a mongo service on every pull request and push to `main`.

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
