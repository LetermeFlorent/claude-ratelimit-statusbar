# Changelog

## 0.3.0 — 2026-09-04

- Changed: single randomized loop (sync, then render) every `apiIntervalSeconds` + 0–25 s re-rolled each cycle — the fixed 5 s display timer is gone, so nothing redraws or wakes up between syncs. Setting `claudeRate.refreshSeconds` removed.
- Changed: re-render also happens on settings change, window refocus (from cache, network only if stale) and manual refresh.

## 0.2.13 — 2026-08-10

- Fixed: the tooltip (source, next refresh, force-refresh link) is now attached to every segment — labels, bars and values — instead of the bars alone.

## 0.2.9 – 0.2.12 — 2026-08-10

- Changed: the layout settled back to its original three segments per window (label, bar, value), with hover showing the info card and a click anywhere on the line forcing a refresh.
- Changed: colour is applied per line, driven by that window's usage.

## 0.2.5 – 0.2.8 — 2026-08-10

- Fixed: the bars no longer grey out or pause when VS Code loses focus — the API cadence stays constant and window state changes trigger a re-render.
- Changed: only the bar carries the usage colour; label and countdown keep the default status bar colour.

## 0.2.3 – 0.2.4 — 2026-07-22

- Added: next-refresh countdown and a force-refresh action.
- Added: random jitter so several windows do not call the API in lockstep.
- Fixed: the tooltip no longer flickers.

## 0.2.1 – 0.2.2 — 2026-07-22

- Added: disk cache shared between VS Code windows, so ten open windows make one API call.
- Added: exponential backoff on HTTP 429.
- Added: `apiIntervalSeconds` setting, defaulting to 3 minutes.

## 0.2.0 — 2026-07-21

- Added: the OAuth `/usage` endpoint as the primary source, reusing the token Claude Code already stores — no separate API key.
- Added: fallback to the CLI statusline cache when the endpoint is unreachable.

## 0.1.0 — 2026-07-21

- Initial release: 5-hour and 7-day usage bars in the status bar.
