# Garmin Connect Personal API: what was verified

Checked on 13 December 2026. "Verified" means read from Garmin's pages or Garmin's own client, or
observed against the live API. "Unverified" means it has not been checked against the live API.

## Sources

| Source | What it gave |
|---|---|
| [Personal API](https://developer.garmin.com/gc-developer-program/personal/personal-api/) and [FAQ](https://developer.garmin.com/gc-developer-program/personal/personal-faq/) | Token exchange, lifetimes, key expiry, intended use |
| [Swagger docs](https://developer.garmin.com/gc-developer-program/personal/swagger-docs/) | Nothing usable: the page is a JavaScript shell with no linked spec file |
| [garmin/connect-personal-api-python](https://github.com/garmin/connect-personal-api-python) (Apache-2.0) | The endpoint list, the token response format |
| [Shape-Calendar/garmin-personal-mcp](https://github.com/Shape-Calendar/garmin-personal-mcp) (MIT) | Observed range limits. Read for reference; no code copied |
| A live request with an invalid key | Host behaviour |

## Authentication (verified)

- `POST https://personal.connectapi.garmin.com/personalapitoken-service/personal-api/personal-api-key/token`
  with `Authorization: ApiKey <key>` and no body.
- **The response body is the bare JWT as text, not JSON.** Its lifetime is read from the `exp` claim.
- The token is valid 24 hours, or until the key expires. There is no refresh token: exchange the key again.
  Garmin's client replaces a token when under an hour remains, and so does this server.
- Data calls use `Authorization: Bearer <token>` on the **same host**.
- A token can stop working early (revoked): data calls answer `401`. This server then exchanges the key once more and retries.
- An invalid key answers `401` with an empty body and `WWW-Authenticate: Bearer`.
- Keys last 30, 90, 180 days or one year. Garmin emails about a week before expiry. A key cannot be renewed from code.
- Deleting a key invalidates its tokens.

## Hosting (partly verified)

`personal.connectapi.garmin.com` is itself served through Cloudflare (`server: cloudflare`, `cf-ray` header).
Requests from a Worker to it are ordinary cross-zone subrequests. **Unverified:** whether Garmin's bot rules
treat Worker egress differently. The first deployed `health_check` answers this; a `403` there is the signal
to move to the Node fallback.

## Endpoints used (paths verified, bodies not documented)

| Data | Path | Per-call range used |
|---|---|---|
| Daily summaries | `GET /usersummary-service/v2/dailysummaries?startDate=&endDate=` | 60 days |
| HRV per night | `GET /hrv-service/hrv/daily/{start}/{end}` | 90 days |
| Sleep summaries | `GET /sleep-service/sleep/dailySleepSummariesByDate?startDate=&endDate=` | 28 days |
| One night's sleep | `GET /sleep-service/sleep/dailySleep?date=` | 1 day |
| Body Battery | `GET /wellness-service/wellness/bodyBattery/reports/daily?startDate=&endDate=` | 28 days |
| Stress | `GET /usersummary-service/stats/stress/daily/{start}/{end}` | 7 days |
| Activities | `GET /activitylist-service/activities/search/activities?start=&limit=&startDate=&endDate=&activityType=` | 50 per page |
| One activity | `GET /activity-service/activity/{id}` | |
| Heart rate zones | `GET /biometric-service/heartRateZones/v2` | |

Also in Garmin's client and not used here: steps, hydration, weight, weight goals, food logs, profile
settings, VO2 max, fitness age, daily heart rate, SpO2, menstrual cycle, wellness activity summaries,
activity types, activity workouts, and the original activity file download (`/download-service/files/activity/{id}`, a ZIP).

## Limits (unofficial)

Garmin publishes no rate limits, history depth or range limits. The reference project observed, on
21 October 2026: daily summaries and HRV up to 180 days per call, sleep summaries and Body Battery 28,
stress and steps 7, activity pages about 50; above those Garmin answers `400` or `500` with an empty body.
This server stays at or below them, calls Garmin one request at a time, and caches.

## Response bodies (checked against the live API on 13 December 2026)

Garmin documents no response schema. `pnpm live-check --shapes` prints the field names and types
(never values) of every payload; this is what it showed. Only the fields this server reads are listed.

| Payload | Shape |
|---|---|
| Daily summaries (v2) | `{ data: [ { calendarDate, heartRate: { restingValue }, movement: { steps: { value } }, stress: { avgLevel }, bodyBattery: { minValue, maxValue, latestValue } } ] }`. Metrics are nested in groups; there is **no Body Battery level at wake** |
| HRV | `{ hrvSummaries: [ { calendarDate, lastNightAvg, weeklyAvg, lastNight5MinHigh, status, baseline: { balancedLow, balancedUpper } } ] }` |
| Sleep (range and one night) | flat record: `calendarDate`, `sleepTimeSeconds`, `deepSleepSeconds`, `lightSleepSeconds`, `remSleepSeconds`, `awakeSleepSeconds`, `sleepStartTimestampGMT`, `sleepEndTimestampGMT` (epoch ms), `sleepScores.overall.value`. No resting HR or HRV here |
| Body Battery report | `[ { date, charged, drained, bodyBatteryValuesArray: [[timestampMs, level], ...], bodyBatteryValueDescriptorDTOList } ]`. About six samples a day, with the columns named by the descriptor list |
| Stress | `[ { calendarDate, values: { overallStressLevel } } ]` |
| Activities | flat record: `activityId`, `activityName`, `startTimeLocal`, `activityType.typeKey`, `duration` (s), `averageHR`, `maxHR`, `aerobicTrainingEffect`, `activityTrainingLoad`, `calories`; `distance` only where it applies |
| Heart rate zones | `[ { sport, maxHeartRateUsed, lactateThresholdHeartRateUsed, restingHeartRateUsed } ]`, one per sport, `DEFAULT` first |

The extractors (`src/garmin/extract.ts`) still assume no fixed shape. Each metric lists the field
names it is known to use (the ones above first, then the older flat names) and is looked up by name
at any depth. A field that is not found becomes `null`. Two things make drift visible instead of silent:

- `health_check` reports which metrics were found in the last 7 days.
- `pnpm live-check --shapes` prints the real field names again.

If Garmin renames a field: add the new name to the list in `extract.ts`, bump `EXTRACT_VERSION` in
`src/garmin/data.ts` so cached records are rebuilt, and deploy.

## Not available in the personal tier

Training API and Courses API (nothing can be written to a watch), Garmin Coach planned workouts,
Training Readiness, Training Status. Readiness and load here are this server's own estimates.

## Corrections to the original brief

| Brief said | Found |
|---|---|
| Token exchange returns an OAuth2 access token | It returns a bare JWT as plain text |
| Static bearer headers for Claude connectors are a limited beta | Claude's docs now list request headers as available on every plan. OAuth is still the default here; a static token is supported as an option |
| Claude needs Dynamic Client Registration or CIMD | Confirmed. Claude uses CIMD when the server advertises it with the `none` auth method, so registration is off by default |
| Rate-limit passphrase failures with a KV counter | Uses the Workers rate limiting binding instead: a KV counter lets anonymous visitors spend the write quota and is not atomic |
| Cache today's data 15 minutes, past days 24 hours | The last 3 days are cached 10 minutes (late syncs still change them; 1 minute while today is still missing), older days a day, and days more than two weeks old a week |
