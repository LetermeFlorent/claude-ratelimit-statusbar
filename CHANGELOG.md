# Changelog

## 0.6.4 - 2026-12-14

- Changed: published by Dreyka Oas as `claude-limit-statusbar`, displayed as Claude Code Limit Status Bar. It replaces the former Claude Code Rate Limit Status Bar, which has to be installed again under the new name.

## 0.6.3 - 2026-10-01

- Fixed: a window connected to a server (Remote-SSH, WSL, container) read the credentials of the local machine first, so it showed the local account's limits next to a window that was supposed to show the server's. A window connected to a server now reads the server's credentials only, and a window that is not connected reads the local ones only. If the server's file cannot be read the bars say so instead of showing the other account.
- Fixed: on a server, an expired token is no longer renewed by the extension, since a renewal that rotates the refresh token would sign Claude Code out on the server. The bars wait for Claude Code to write a fresh token. The local statusline cache is no longer used as a fallback in a window connected to a server, because it belongs to the local account.
- Added: the tooltip names the signed-in account (`Compte : <email>`), read from `.claude.json` on the local machine, or on the server in a window connected to one. Nothing is shown when the file or the address is missing.

## 0.6.2 - 2026-09-30

- Fixed: connected to a server (Remote-SSH, WSL, container) the extension runs on the local machine and only looked for the credentials there, so the bars read `no credentials` when Claude Code was signed in on the server. The file is now read from the server as a fallback, at the home directory deduced from the opened folder, or at the path given by `claudeRate.remoteCredentialsPath`.

## 0.6.1 - 2026-09-17

- Fixed: on the Node 16 fallback path the OAuth token travelled in the `curl` command line, where the process table exposes it to every process running under the session. Headers are handed over on stdin with `-H @-` instead, so nothing sensitive reaches argv.
- Fixed: a usage endpoint answering anything but 200 was retried at every poll interval, indefinitely. A failed call now arms an exponential backoff, thirty seconds doubling up to five minutes. Clicking a segment clears it, unlike a 429, which is the server's decision and stands.
- Fixed: when a token refresh failed, the bars read `no credentials` even though the CLI, or another window, had already written a valid token to disk. The credentials file is read once more before giving up.
- Fixed: the on-disk cache was rewritten in place, so a window closing mid-write left a truncated file that the next read threw away. It goes through a temporary file renamed over the target.
- Added: an eight-second ceiling on every network call. Neither the usage call nor the token refresh had one, and a connection that never answered held the cycle open for as long as the operating system allowed.

## 0.6.0 - 2026-09-17

- Fixed: clicking a segment to force a refresh did nothing beyond redrawing. The command reset the cooldown and called the refresh cycle, but the cycle went through a staleness check that swallowed the request whenever the current reading was younger than the poll interval, so no request ever left. The force flag now travels all the way down, and the render memoisation is reset so an identical reading still repaints.
- Fixed: switching Claude accounts left the bars showing the previous account. An OAuth token lives for hours and the extension kept serving the one it held in memory without ever re-reading `~/.claude/.credentials.json`. Credentials are now re-read on every attempted call, and a changed account drops the in-memory token and the stored reading.
- Fixed: the on-disk cache was a single path shared by every account, so one account's reading resurfaced under another for the length of a poll interval. The filename now carries a truncated hash of a stable account identifier, so a routine token rotation is no longer mistaken for an account switch. The unsuffixed 0.5.0 cache file is deleted on first run.
- Fixed: a refresh cycle still in flight could rearm its timer after the extension was deactivated, leaving it polling the usage endpoint and writing into disposed status bar items after a window reload.
- Changed: forcing a refresh no longer discards a server-imposed 429 backoff, and two forced refreshes are spaced by at least eight seconds. A click landing during a call in flight is replayed once that call ends instead of being dropped.
- Fixed: the credentials file is replaced atomically, and the watcher fires during that replacement. A torn read is now retried before the extension concludes there are no credentials.
- Added: `~/.claude/.credentials.json` is watched, so an account switch shows up within a couple of seconds instead of waiting for the next cycle. Polling rather than `fs.watch`, which loses the event when the file is replaced atomically.
- Changed: on macOS only the keychain fallback is memoised, for a minute. It spawns `security` with a five-second timeout, and re-reading credentials every cycle would otherwise pay that price.
- Fixed: the padding character was a plain space while the comment claimed a figure space, so readings never lined up as intended.

## 0.5.0 - 2026-09-04

- Changed: the status icon is gone. A spinner, a clock or a warning triangle said nothing the bars were not already saying by going grey or turning orange, and every segment was already clickable to force a refresh.
- Changed: both lines stay on screen even with no data at all, as empty grey bars reading `--`. They used to disappear entirely, which left nothing to click on exactly when a refresh was needed.
- Changed: readings are padded to a fixed width, so going from `9%` to `100%` no longer widens the item and shifts everything to its left. The countdown is padded too when there is one; the CLI cache provides none, and reserving its space would leave a permanent gap.

## 0.4.1 - 2026-09-04

- Fixed: on macOS the extension found no credentials at all, since Claude Code keeps its tokens in the keychain rather than in `~/.claude/.credentials.json`. The file is still read first, and the keychain is queried only when it is missing. Not validated on real Apple hardware.

## 0.4.0 - 2026-09-04

- Added: `jitterMinSeconds` and `jitterMaxSeconds` to control the random spread added to each cycle. Set both to 0 to remove it.
- Added: `idleMultiplier`, which spaces out cycles while the window sits in the background. Set it to 1 to keep one cadence everywhere.
- Changed: the status bar only redraws when a cycle actually changed a displayed value. Twenty idle cycles used to cost 120 text writes, 120 tooltip assignments and 20 tooltip rebuilds; they now cost none.
- Fixed: the window focus handler tested `e.window.active`, a property that does not exist, so regaining focus never refreshed anything. It now runs a cycle, network call included only when the data is stale.
- Fixed: the curl fallback ran through `spawnSync` and froze the whole extension host for up to 8 seconds. It is asynchronous now.
- Changed: the credentials file is read again only once the in-memory token is about to expire, instead of on every cycle.

## 0.3.0 - 2026-09-04

- Changed: single randomized loop (sync, then render) every `apiIntervalSeconds` + 0-25 s re-rolled each cycle. The fixed 5 s display timer is gone, so nothing redraws or wakes up between syncs. Setting `claudeRate.refreshSeconds` removed.
- Changed: re-render also happens on settings change, window refocus (from cache, network only if stale) and manual refresh.

## 0.2.13 - 2026-08-10

- Fixed: the tooltip (source, next refresh, force-refresh link) is now attached to every segment, labels, bars and values, instead of the bars alone.

## 0.2.9 to 0.2.12 - 2026-08-10

- Changed: the layout settled back to its original three segments per window (label, bar, value), with hover showing the info card and a click anywhere on the line forcing a refresh.
- Changed: colour is applied per line, driven by that window's usage.

## 0.2.5 to 0.2.8 - 2026-08-10

- Fixed: the bars no longer grey out or pause when VS Code loses focus. The API cadence stays constant and window state changes trigger a re-render.
- Changed: only the bar carries the usage colour; label and countdown keep the default status bar colour.

## 0.2.3 to 0.2.4 - 2026-07-22

- Added: next-refresh countdown and a force-refresh action.
- Added: random jitter so several windows do not call the API in lockstep.
- Fixed: the tooltip no longer flickers.

## 0.2.1 to 0.2.2 - 2026-07-22

- Added: disk cache shared between VS Code windows, so ten open windows make one API call.
- Added: exponential backoff on HTTP 429.
- Added: `apiIntervalSeconds` setting, defaulting to 3 minutes.

## 0.2.0 - 2026-07-21

- Added: the OAuth `/usage` endpoint as the primary source, reusing the token Claude Code already stores, with no separate API key.
- Added: fallback to the CLI statusline cache when the endpoint is unreachable.

## 0.1.0 - 2026-07-21

- Initial release: 5-hour and 7-day usage bars in the status bar.
