# Captured fixtures

Responses from Humble Bundle and Steam, saved by `npm run capture` (`src/main/dev/capture.ts`)
and passed through `sanitize` (`src/core/sanitize.ts`) before being written.

- `library.json`: Humble's library, `{ items, groups }`. `items` are the list rows, `groups` are the
  group pages of the first two groups with their rows.
- `owned-names.json`: Steam `GetOwnedGames` response (app ids and names).

Sanitized means: Steam keys (and any text containing one), `redeemed_key_val`, gamekeys, emails,
Steam ids and token/cookie values are replaced with stable fakes (`FAKE1-...`, `user@example.com`).
The salt that derives the fakes is random per run and never saved. Game titles and app ids are
kept. `capture` also refuses to write a file if a replaced original, an IPv4 address, a real-looking
Steam id, key or email is still in it.

The files are also trimmed by `src/main/dev/fixtureTrim.ts` before sanitizing. It keeps only the
fields the tests read, copying each one only when the source has it and only if it is a string,
number, boolean or null. Ids (`id`, `productEntitlementId`, `entitlementId`) become fake UUIDs derived
from the real ones with the run's salt, so one real id always maps to the same fake across a row, its
group page and its options. Redemption dates become `2020-01-01T00:00:00.000Z`. Key text becomes a
`FAKE1-` key of the same shape, a fixed claim link, or `FAKE TEXT`. The sample is two group pages with
their rows, up to 8 rows per distinct first-key signature (integration, revealed, gift, expired,
redeemable), and 5 rows without keys, in list order.
`owned-names.json` keeps only `appid` and `name` per game, plus `game_count`.

Redemption dates in these files are therefore not real. Grep for `card`, `last4`, `paypal`,
`address` and `@` before committing anyway, because the trim does not look for them.

`test/core/captured.test.ts` runs against these files. Each one's tests are skipped while the file
is missing.
