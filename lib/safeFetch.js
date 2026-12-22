// Fetching user-supplied URLs (for /watch) without letting them reach the
// bot's own machine or network: only http(s), only public addresses (also
// after redirects and DNS lookups), and a cap on how much is downloaded.
const axios = require('axios');
const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');

const MAX_PAGE_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 10000;

const blocked = new net.BlockList();
for (const [subnet, prefix] of [
    ['0.0.0.0', 8], // "this network"
    ['10.0.0.0', 8], // private
    ['100.64.0.0', 10], // carrier-grade NAT
    ['127.0.0.0', 8], // loopback
    ['169.254.0.0', 16], // link-local, including cloud metadata (169.254.169.254)
    ['172.16.0.0', 12], // private (Docker's default bridge lives here)
    ['192.0.0.0', 24], // IETF protocol assignments
    ['192.168.0.0', 16], // private
    ['198.18.0.0', 15], // benchmarking
    ['224.0.0.0', 4], // multicast
    ['240.0.0.0', 4], // reserved, including broadcast
]) blocked.addSubnet(subnet, prefix, 'ipv4');
for (const [subnet, prefix] of [
    ['::', 128], // unspecified
    ['::1', 128], // loopback
    // IPv4-mapped addresses (::ffff:a.b.c.d) need no rule: BlockList checks them against the IPv4 rules.
    // Adding ::ffff:0:0/96 here would block every IPv4 address.
    ['64:ff9b::', 96], // NAT64, which could hide any IPv4 address
    ['fc00::', 7], // unique local
    ['fe80::', 10], // link-local
    ['ff00::', 8], // multicast
]) blocked.addSubnet(subnet, prefix, 'ipv6');

function isPrivateAddress(address) {
    const family = net.isIP(address);
    if (family === 0) return false;
    return blocked.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

// URL hostnames keep IPv6 literals in brackets: [::1]
function unbracket(hostname) {
    return hostname.replace(/^\[(.*)\]$/, '$1');
}

// checks what can be checked without DNS; returns a reason, or null if the URL looks fine
function urlProblem(rawUrl) {
    let url;
    try {
        url = new URL(rawUrl);
    } catch {
        return 'that is not a URL';
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'only http and https links are allowed';
    if (url.username || url.password) return 'links with a username or password are not allowed';
    return hostProblem(url.hostname);
}

function hostProblem(hostname) {
    const host = unbracket(String(hostname ?? '')).toLowerCase();
    if (!host) return 'that has no host';
    if (host === 'localhost' || host.endsWith('.localhost')) return 'that points at this machine';
    if (isPrivateAddress(host)) return 'that points at a private address';
    return null;
}

class BlockedUrlError extends Error {
    constructor(message) {
        super(message);
        this.name = 'BlockedUrlError';
        this.code = 'EBLOCKEDURL';
    }
}

// a dns.lookup that refuses hostnames resolving to any private address.
// Used for every connection, so it also covers redirects and DNS rebinding.
function publicLookup(hostname, options, callback) {
    if (typeof options === 'function') {
        callback = options;
        options = {};
    }
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
        if (err) return callback(err);
        const bad = addresses.find(a => isPrivateAddress(a.address));
        if (bad) return callback(new BlockedUrlError(`${hostname} resolves to a private address (${bad.address})`));
        if (options.all) return callback(null, addresses);
        callback(null, addresses[0].address, addresses[0].family);
    });
}

const httpAgent = new http.Agent({ lookup: publicLookup });
const httpsAgent = new https.Agent({ lookup: publicLookup });

// GET a user-supplied URL as text. Throws BlockedUrlError for URLs (or redirects) we won't follow.
async function fetchPublicText(rawUrl, headers = {}) {
    const problem = urlProblem(rawUrl);
    if (problem) throw new BlockedUrlError(problem);

    const response = await axios.get(rawUrl, {
        timeout: TIMEOUT_MS,
        headers,
        decompress: true,
        responseType: 'text', // keep JSON (and anything else) as raw text instead of letting axios parse it
        httpAgent,
        httpsAgent,
        proxy: false, // a proxy from the environment would bypass the address checks
        maxRedirects: MAX_REDIRECTS,
        maxContentLength: MAX_PAGE_BYTES,
        beforeRedirect: (options) => {
            // IP literals never reach publicLookup, so check every redirect target here too
            const redirectProblem = options.protocol === 'http:' || options.protocol === 'https:'
                ? hostProblem(options.hostname)
                : 'only http and https links are allowed';
            if (redirectProblem) throw new BlockedUrlError(`redirected to ${options.hostname}: ${redirectProblem}`);
        },
    });
    return String(response.data);
}

module.exports = { fetchPublicText, urlProblem, isPrivateAddress, BlockedUrlError, MAX_PAGE_BYTES };
