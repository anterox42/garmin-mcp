# garmin-mcp

A private, single-user [MCP](https://modelcontextprotocol.io) server that gives Claude read-only access to
my own Garmin data, through the [Garmin Connect Personal API](https://developer.garmin.com/gc-developer-program/personal/personal-api/).
It runs on Cloudflare Workers' free plan.

I built it for one job: a morning check. Each day Claude calls `get_readiness_today` and gets last
night's sleep, overnight HRV, resting heart rate and Body Battery, each read against my own 60-day
baseline, with a green, amber or red verdict and the reasons for it.

Not affiliated with Garmin. Garmin and Garmin Connect are trademarks of Garmin Ltd.

## How it fits together

```mermaid
flowchart LR
  Claude["Claude<br/>(web, desktop, mobile,<br/>Code, scheduled tasks)"]
  subgraph Worker["Cloudflare Worker"]
    OAuth["OAuth 2.1<br/>CIMD + PKCE<br/>passphrase page"]
    MCP["/mcp<br/>stateless Streamable HTTP"]
    Service["Tool service<br/>readiness, baselines, load"]
    Garmin["Garmin client<br/>token exchange, ranges, retries"]
  end
  KV1[("KV: OAuth grants<br/>hashed tokens")]
  KV2[("KV: cache<br/>AES-GCM encrypted")]
  API["Garmin Connect<br/>Personal API"]

  Claude -- "Bearer token" --> OAuth --> MCP --> Service --> Garmin -- "24 h token" --> API
  OAuth <--> KV1
  Garmin <--> KV2
```

`src/worker.ts` is the only file that knows about Cloudflare. The Garmin client, the readiness
logic and the MCP tools depend on two small interfaces (a key-value store and `fetch`), so the same
code runs on Node: the unit tests and `pnpm live-check` already do.

## Tools

All tools are read-only. Fields carry their unit (`rhr_bpm`, `sleep_min`, `hrv_ms`), every result has
a one-line `summary`, and each group of fields says whether it is Garmin's number (`"source": "garmin"`)
or this server's estimate (`"source": "computed"`).

| Tool | Returns |
|---|---|
| `get_readiness_today` | The morning check: sleep, HRV, resting HR, Body Battery at wake, yesterday's stress and activities, each against a 60-day baseline, and a verdict with reasons |
| `get_daily_metrics` | One row per day: resting HR, HRV, sleep, Body Battery, stress, steps. Up to 90 days |
| `get_sleep`, `get_sleep_trend` | Nights in a range; the last N days against the 60 before them |
| `get_hrv` | Overnight HRV with Garmin's status and baseline band. Up to 180 days |
| `get_activities`, `get_activity` | Activities in a range; one activity in full |
| `get_training_load` | Estimated load (Banister TRIMP) and the 7-day to 28-day ratio |
| `get_baselines` | 60-day mean and standard deviation per metric |
| `health_check` | Is the Garmin key working, when did data last arrive, which metrics were found, days until the key expires |

### The verdict

Garmin's Training Readiness is not in the personal tier, so the verdict is computed here
(`src/core/readiness.ts`):

- HRV z-score below -1 is amber, below -1.5 red.
- Resting HR more than 5 bpm above the mean is amber, more than 8 red.
- Under 6 hours of sleep or a sleep score under 60 is amber.
- Two ambers make red.

The baseline is the 60 days before the day being judged. A metric with fewer than 21 valid days is
not judged ("baseline still building"). If last night has not synced, the verdict is `unknown`
rather than green.

## Setup

You need Node 22.19 or newer, [pnpm](https://pnpm.io), a Garmin account, and a free Cloudflare account.

```sh
pnpm install
pnpm check        # typecheck, lint, unit tests
pnpm e2e          # the real Worker in workerd, against a mock Garmin
```

1. **Garmin key.** Create one at [connect.garmin.com/app/settings/personalApiToken](https://connect.garmin.com/app/settings/personalApiToken)
   with a one-year expiry. It is shown once: store it in a password manager.
2. **Try it locally.** Copy `.dev.vars.example` to `.dev.vars`, put the key in, and run
   `pnpm live-check`. It prints today's readiness and which metrics were found. Compare the numbers
   with the Garmin Connect app. `pnpm live-check --shapes` also prints the field names Garmin sent.
3. **Deploy.**

   ```sh
   npx wrangler login
   npx wrangler deploy                          # creates the Worker and its two KV namespaces
   npx wrangler secret put GARMIN_API_KEY
   npx wrangler secret put OWNER_PASSPHRASE     # 16+ characters; a few random words is ideal
   scripts/smoke.sh https://garmin-mcp.<your-subdomain>.workers.dev
   ```

   Until both secrets are set the server refuses to authorize anyone.
4. **Record the key's expiry** as `GARMIN_KEY_EXPIRES` in `wrangler.jsonc` and deploy again. Tools
   start warning 14 days before.
5. **Connect Claude.** Settings, Connectors, Add custom connector. URL:
   `https://garmin-mcp.<your-subdomain>.workers.dev/mcp`. Leave the OAuth fields empty. Claude opens
   the passphrase page; enter the passphrase once.

   For Claude Code: `claude mcp add --transport http garmin https://garmin-mcp.<your-subdomain>.workers.dev/mcp`.

### Settings

Secrets (`wrangler secret put`): `GARMIN_API_KEY`, `OWNER_PASSPHRASE`, and optionally `MCP_STATIC_TOKEN`.

Plain settings (`vars` in `wrangler.jsonc`):

| Name | Default | Meaning |
|---|---|---|
| `TIMEZONE` | `Europe/Madrid` | Decides what "today" is |
| `GARMIN_KEY_EXPIRES` | empty | `YYYY-MM-DD`; enables expiry warnings |
| `TRIMP_SEX` | `male` | Coefficients for the load estimate |
| `ALLOWED_CLIENT_HOSTS` | `claude.ai,claude.com,anthropic.com` | Domains whose published OAuth clients may connect |
| `ALLOW_DCR` | `false` | Opens dynamic client registration, for a client that cannot use CIMD |
| `PUBLIC_URL` | unset | Pins the public origin, e.g. for a custom domain |

### Rotating the Garmin key

Garmin emails about a week before a key expires, and the tools warn from 14 days out. Create a new
key, run `npx wrangler secret put GARMIN_API_KEY`, update `GARMIN_KEY_EXPIRES`, deploy. Nothing else
changes: the cache is keyed by the secret, so entries made under the old key are simply never read again.

## Security

The server holds health data and sits on a public URL, so the design starts from what an anonymous
visitor can do.

- **Only Claude can start a sign-in.** The authorize page and the token endpoint refuse any OAuth
  client not published on an allowed domain, and the authorize page any redirect that is not
  Claude's callback or a loopback port on your own machine. The check happens before anything is
  fetched or looked up, so the server never fetches a URL a stranger chose.
- **No open registration.** Clients identify themselves with a metadata document (CIMD), so there is
  nothing to register and no endpoint that lets a stranger write to storage.
- **The passphrase page keeps no state.** No grant or token is written until the passphrase is
  accepted (the only thing stored before that is a copy of Claude's own client document). Attempts
  are limited to 5 a minute per caller address (per /64 network for IPv6, so devices on one home
  network share a limit), counted whether right or wrong, so a stranger's
  guesses cannot lock you out. The limit is Cloudflare's rate limiting binding, which counts per
  Cloudflare location and is approximate; the real protection is the passphrase's length, and with
  one under 16 characters configured the page refuses to authorize at all. The comparison is
  constant-time. The page cannot be framed and loads no outside resources.
- **Changing the passphrase signs everything out.** Each connection remembers a fingerprint of the
  passphrase it was made with; after `wrangler secret put OWNER_PASSPHRASE` every older connection
  is refused and revoked the first time it is used, and Claude asks you to connect again. The
  fingerprint lives only in the grant's encrypted properties. (A connection that is never used
  while the new passphrase is set would work again if you set the old passphrase back.)
- **Tokens.** Access tokens last an hour. Refresh tokens rotate and slide: a connection used at least
  once in 90 days never asks for the passphrase again. Tokens are stored only as hashes.
- **Data at rest is encrypted.** The cached Garmin bearer token and the cached health records are
  AES-256-GCM encrypted under a key derived from the Garmin API key, and bound to their cache key.
  Rotating the Garmin key orphans the old cache.
- **Nothing sensitive is logged.** This server's own code logs only the name of a failed tool and
  the type of the error, never its message. The OAuth library logs OAuth errors (an error code, a
  client id, a grant id), which are not secrets. Error messages shown to
  Claude are built from a fixed list and never contain a key, a token, a query string or a response
  body; an unexpected failure is reported by its type only.
- **Read-only by construction.** The Garmin client only issues `GET`, and tool arguments are validated
  before they reach a URL.

One thing no server can prevent: someone could start a connection from *their* Claude account and
send you the link. The page says so in plain words. Enter the passphrase only when you started the
connection yourself.

`MCP_STATIC_TOKEN` (optional, 32+ characters, for example `openssl rand -hex 32`) adds a second way
in: a fixed `Authorization: Bearer` header entered in the connector's request headers. It is off
unless set. It is a long-lived secret with no rotation or sign-out of its own: anyone who has it can
read your data until you change or delete it, and the passphrase does not protect it. Prefer OAuth.

## Limits and known gaps

- **One person, personal use.** That is what Garmin's personal tier is for.
- **The Garmin key expires** after at most a year and cannot be renewed from code. This is the one
  recurring manual step.
- **Garmin documents no response schema.** Fields are looked up by name at any depth and a missing
  one becomes `null`, never an error. `health_check` shows which metrics were found, so a renamed
  field is visible. See [docs/garmin-api-notes.md](docs/garmin-api-notes.md).
- **Rate limits are unpublished.** Calls to Garmin are made one at a time and cached: the last three
  days for 10 minutes (1 minute while today's record has not arrived, so "sync the watch and ask
  again" works), older days for a day, and days more than two weeks old for a week. A cold morning check costs about 13 calls; a repeat within
  10 minutes costs none once last night's data is in, and a later one about 6. After a rate-limit answer the server stops calling
  Garmin for the rest of that request.
- **Body Battery at wake is an estimate.** The Personal API gives the day's high and low and a few
  samples, but no level at wake. The highest sample between 03:00 and 12:00 local time stands in,
  and is labelled as an estimate in `get_readiness_today` and `get_daily_metrics`. It never affects the verdict.
- **No writes, no webhooks, no FIT parsing.** The personal tier has no Training or Courses API.
- **Readiness and load are estimates**, not Garmin's Training Readiness or Training Status.
- **Workers free plan.** 100,000 requests and 1,000 KV writes a day; a day of normal use is a few
  dozen writes. If KV writes run out, the cache degrades to "no cache" rather than failing. The free
  plan also allows about 10 ms of CPU per request. Time spent waiting for Garmin does not count, and
  the work here is small (the cache holds extracted records, not Garmin's payloads), but it has not
  been measured on a deployed Worker: if Cloudflare reports error 1102, that is this limit.

## If Garmin blocks Cloudflare

Garmin's API is itself served through Cloudflare, so this is unlikely, but it could not be tested
without a key. If `health_check` reports a 403, the core runs unchanged on Node: wrap `handleMcpRequest`
(`src/mcp/http.ts`) in any HTTP server, give it a file-backed `KeyValueStore`, and put it behind
Caddy on Fly.io or a VPS.

## Development

```sh
pnpm dev                  # wrangler dev on http://localhost:8787
pnpm test                 # unit tests (Node, synthetic data only)
pnpm e2e                  # end to end in workerd: discovery, PKCE, passphrase, tokens, tools
pnpm live-check           # your real data, on your machine only
pnpm smoke <url>          # check a deployment from the outside
```

Tests never use real data. `test/helpers/garmin-mock.ts` generates a synthetic year from the date
and enforces the same per-call range limits Garmin does.

## License

MIT
