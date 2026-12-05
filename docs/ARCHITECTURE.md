# Scorva — Architecture Details

## Data flow
ESPN API → PostgreSQL → Express backend → React frontend

Use `site.web.api.espn.com` for ESPN's site API, never `site.api.espn.com`: since Dec 2026, Akamai answers `site.api.espn.com` with 403 "Access Denied" for requests from Railway's network (it still works from home connections, so local runs won't show it). Both hosts serve identical payloads.

## Ingestion pipeline modules

`eventProcessor.js` orchestrates a single ESPN event into Postgres and is the entry point for all other ingestion code. Its helpers are split across:

| Module | Responsibility |
|---|---|
| `espnAPIClient.js` | `getSportPath`, `withRetry`, `getEventsByDate`, `getTodayEvents` — pure ESPN fetch utilities, no state |
| `playerCacheManager.js` | Three-tier player cache (memory → DB → ESPN API), run statistics (`runStats`), `clearPlayerCache`, `getPlayerCacheStats` |
| `eventProcessor.js` | `processEvent` (transaction + upserts), `runDateRangeProcessing`, `runTodayProcessing`, `runUpcomingProcessing` |

`gameDetailService.js` delegates all SQL construction to `gameDetailQueryBuilder.js`, which holds `buildGameDetailSQL(league)` and the per-league stat column definitions. The three named exports (`getNbaGame`, `getNflGame`, `getNhlGame`) are preserved for backwards compatibility.

## Live sync worker (`ingestion/liveSync.js`)
Two-tier update strategy:
- **Fast path** every 15s: `upsertGameScoreboard` (scoreboard data) + plays-only fetch from ESPN `/summary` endpoint
- **Full path** every 2 min or on period change: `processEvent` — fetches boxscore + player stats + plays in one transaction
- Fast-path plays fetch uses the `/summary` endpoint (not `/playbyplay`) because ESPN's `/playbyplay` returns 0 plays for live NHL games
- Each scoreboard write fires `pg_notify('game_updated')`; a second `pg_notify` fires after plays are written so the frontend fetches fresh play data (not stale pre-write data)
- On `processEvent` failure: `lastFullUpdate` is set to `now` so the next tick falls into the fast path (plays still update via the plays-only fetch). Without this, failures cause an infinite full-update retry loop that starves the plays pipeline — scores update but plays never do
- Sleeps 5 min when no live games
- **Multi-league discovery**: every tick iteration re-checks all leagues and merges any newly-live ones into the active sync set — so a league that goes live after initial discovery is picked up within 15s, not after all other leagues finish
- Deployed as a separate Railway service (`npm run live-sync`)
- `main()` is guarded by `NODE_ENV !== 'test'`; `upsertGameScoreboard` is a named export for unit testing
- Check `res.ok` on ESPN fetch — 5xx returns silently treated as "no games" is a known past bug (fixed)
- **Per-event client**: `tick()` acquires a separate `pool.connect()` per event inside `Promise.all` — `processEvent` runs its own `BEGIN`/`COMMIT`/`ROLLBACK` and sharing one client across concurrent calls corrupts transaction state
- Uses the shared `pool` from `db/db.js` (not its own `new Pool()`)

## Historical upsert (`ingestion/pipeline/historicalUpsert.js`)
Re-seeds all historical seasons from ESPN. Supports CLI filtering:
```bash
node src/ingestion/pipeline/historicalUpsert.js              # all leagues, all seasons
node src/ingestion/pipeline/historicalUpsert.js nhl           # all NHL seasons
node src/ingestion/pipeline/historicalUpsert.js nhl 2015-09-15  # single season (use seasonStart date from config)
```
- `processEvent` skips Final games that already have sufficient stat rows (`MIN_STAT_ROWS`: nba=12, nhl=20, nfl=10), so re-runs are safe and only process missing games
- `processEvent` accepts `{ force: true }` to bypass the skip — used by repair scripts to re-process games with corrupted stats

## Stats repair (`ingestion/scripts/repairStats.js`)
Targeted fix for known data issues:
- **NHL goalie NULLs**: goalies in pre-2023 seasons had `g = NULL, a = NULL` instead of 0. Direct SQL fix (`UPDATE stats SET g = 0, a = 0`), no ESPN re-fetch needed
- **NBA blank stat rows**: ESPN re-fetch with `force: true` for games with blank stat rows (`points=0, fg='0-0', minutes IS NULL`). Note: ESPN returns the same blank data for true DNPs — these rows are correct, not corrupted
- **Low stat count games**: ESPN re-fetch for games with fewer stats rows than expected
```bash
node src/ingestion/scripts/repairStats.js --dry-run   # audit only
node src/ingestion/scripts/repairStats.js nhl null     # fix goalie nulls (instant)
node src/ingestion/scripts/repairStats.js nba blank    # fix blank NBA stats
node src/ingestion/scripts/repairStats.js              # fix everything
```

## DNP (Did Not Play) filtering
ESPN creates stat rows for players who dressed but didn't play (all-zero stats). Per-game averages must exclude these rows. The filter is league-specific:

| League | DNP filter | Why |
|--------|-----------|-----|
| NBA | `s.minutes > 0` | DNPs have `minutes IS NULL`, all other stats = 0 |
| NHL | `s.toi IS NOT NULL AND s.toi != '0:00'` | DNPs have `toi = '0:00'` |
| NFL | `NOT (s.yds IS NULL AND s.td IS NULL AND s.sacks IS NULL AND s.interceptions IS NULL AND s.cmpatt IS NULL)` | Only exclude rows where ALL stat columns are NULL — defensive players legitimately have NULL `yds`/`td` but populated `sacks`/`interceptions` |

Applied in: `playerDetailService.js` (stats JOIN), `playerComparison.js`, `teamStats.js`, `statLeaders.js` (WHERE clause).

## Scheduled upsert (`ingestion/upsert.js`)
- Runs every 30 min as a catch-up mechanism — picks up scheduled games, season transitions, data liveSync may have missed
- Wraps each league in try/catch so one failure doesn't abort subsequent leagues
- Both workers use `ON CONFLICT DO UPDATE` so concurrent writes are safe
- For NBA and NHL: calls `cleanupClinchedPlayoffGames(pool, league)` inside isolated try/catch — deletes `status='Scheduled'` playoff games whose series already clinched (one team has ≥ 4 wins; both leagues are best-of-7). Not called for NFL — single-elimination has no extra games to clean up.
- Invalidates `games:*`, `standings:*`, and `gameDates:*` cache keys per league after batch; also invalidates `playoffs:nba:*`, `playoffs:nhl:*`, or `playoffs:nfl:*` per league
- `runUpcomingProcessing` fetches 14 days ahead (days 1–14) in batches of 3, deduplicating by ESPN event ID
- After the league loop, calls `refreshPopularity(pool)` — incremental UPDATE for players with a game in the last 3 days, plus one full `COUNT(*) FROM stats GROUP BY playerid` pass per EST day (memoized in Redis under `ingest:popularity:full:{date}`)
- Cost gates (`ingestion/finalsSignature.js`): streak scans and embedding recomputes are memoized in Redis on a per-league `count:lastDate` fingerprint of Final games for the current season (`ingest:streaks:…`, `ingest:embeddings:…`). No new Final game → no scan. Redis down → fail-open (runs every cycle, the pre-2026-09 behavior). Explicit-season backfills and `--force` bypass the gate.

## SSE endpoints
- `GET /api/live/:league/games` — pushes game list on each `pg_notify('game_updated')`; sends `event: done` when no live games remain
- `GET /api/live/:league/games/:gameId` — pushes full game detail; sends `event: done` when game is Final
- Mounted **before** `generalLimiter` but **behind** `sseConnectionLimiter` (max 6 concurrent per IP)
- 15s `: ping` heartbeat; `X-Accel-Buffering: no` header for Railway
- Reuse `gamesService`/`gameDetailService` directly in controller (no new service layer)
- `send()` error catch calls `cleanup()` + `res.end()` — prevents zombie connections

### Notification bus (`backend/src/db/notificationBus.js`)
Holds a **single** shared PG `LISTEN` connection for all SSE clients, fanning out via an in-process EventEmitter. This prevents N clients each consuming one pool connection.

- `subscribe(callback)` — adds listener; acquires connection on first subscriber
- `unsubscribe(callback)` — removes listener; releases connection when subscriber count reaches 0
- `shutdown()` — UNLISTEN + release; called in SIGTERM handler before `pool.end()`
- Auto-reconnects on PG client error after 1s if subscribers remain (`setTimeout(...).unref()`)
- `shuttingDown` flag reset on `subscribe()` so the bus can restart after shutdown in tests

## TanStack Query (client-side data fetching)

All data, user, and AI hooks use `@tanstack/react-query` v5.

**Setup**
- `QueryClient` configured in `frontend/src/lib/queryClient.js` — defaults: `staleTime: 2min`, `gcTime: 5min`, `retry: 1`, `refetchOnWindowFocus: false`
- `QueryClientProvider` wraps the entire app in `App.jsx`; `ReactQueryDevtools` mounted in DEV mode only
- Centralized key factory in `frontend/src/lib/query.js` — `queryKeys.game(league, gameId)`, `queryKeys.plays(...)`, etc.
- `useDebouncedValue(value, delay)` also lives in `lib/query.js` — initializes to `""` so TQ never fires on mount

**SSE-driven plays refresh**
`useGame` receives SSE updates via `useLiveGame`. When `liveData` arrives it:
1. Writes the new game data into the cache: `queryClient.setQueryData(queryKeys.game(...), liveData)`
2. Invalidates the plays query: `queryClient.invalidateQueries({ queryKey: queryKeys.plays(...) })`

`usePlays` sets `staleTime: 0` and never self-polls — all live refreshes are triggered by `useGame` via invalidation.

**Favorites overlay panel**
Favorites are displayed in a slide-in overlay panel (`FavoritesPanelContext` + `FavoritesPanel`) instead of inline on the Homepage. The panel is triggered by a star icon in the Navbar (visible when logged in) and is accessible from any page. It follows the same context + `AnimatePresence` pattern as the settings drawer and chat panel. `FavoritePlayersSection` and `FavoriteTeamsSection` accept a `compact` prop for the narrow panel layout — compact mode shows inline stat/game rows (limited to 2 per item) instead of full `StatCard`/`GameCard` components. Compact player stat rows link to `?tab=analysis#playerSlug` to scroll to the player in the box score. Each favorite player renders a small `PlayerStatusBadge` (size `sm`) inline next to position/jersey — source columns `players.status` + `players.status_description` are pulled by `favoritesService.getFavorites` and passed through to the UI. The panel auto-closes on route change, and mutually excludes with the settings drawer and chat panel (opening one closes the others). Z-index: backdrop `z-[69]`, panel `z-[70]`.

**Optimistic favorites toggle**
`useFavoriteToggle` uses `useMutation` with:
- `onMutate` — cancels in-flight check query, optimistically flips `isFavorited` in cache, returns `{ previous }` as context
- `onError` — rolls back cache to `context.previous`
- `onSettled` — invalidates the full favorites list

**Hover prefetch**
`frontend/src/lib/query.js` exports a `queryFns` object alongside `queryKeys`. Each entry is a factory that returns the same fetch function (including any response transforms) used by the corresponding hook — ensuring the cached data shape is identical to what the hook expects.

Components call `queryClient.prefetchQuery()` on `mouseenter` with `staleTime: 10_000` (skips re-fetch if data is already < 10s old):

| Component | Prefetches |
|---|---|
| `GameCard` | `game` — on existing hover handler |
| `StatCard` | `game` |
| `Navbar` home link | `homeGames` |
| `Navbar` league links | `leagueGames` + `gameDates` |
| Homepage "View All" button | `leagueGames` + `gameDates` |
| `LeaguePage` standings rows | `team` |
| `TopPerformerCard` | `player` |
| `SimilarPlayersCard` items | `player` |
| `SearchBar` result items | `game` / `player` / `team` by result type |
| `FavoriteTeamsSection` team link | `team` |
| `FavoritePlayersSection` player link | `player` |
| `GameMatchupHeader` team names | `team` (home + away) |
| `BoxScore` player names | `player` |
| `PlayerPage` team link | `team` |
| `Navbar` reports link | `reports` (infinite query — first page only) |

`useGame` has `staleTime: 0` — prefetched data serves immediately on navigation while a background refetch runs in parallel. All other hooks use the global 2 min staleTime, so prefetched data stays hot for any click within that window.

**Build**
`@tanstack/*` packages are split into their own `react-query` chunk via `manualChunks` in `vite.config.js`.

## Frontend SSE hooks
- `useLiveGames(league|null)` and `useLiveGame(league, gameId, isLive)` — pass `null` to deactivate without breaking hooks rules
- 3-failure REST fallback
- SSE URL helpers in `frontend/src/api/games.js` use `import.meta.env.VITE_API_URL` directly
- `useLiveGame` integrated into `useGame`; `useLiveGames` integrated into `useHomeGames` (3×) and `useLeagueData`
- `useLiveGames` only active when `selectedSeason === null` AND `selectedDate` is null or equals today's ET date — prevents SSE from overwriting filtered season/date views

## Redis caching
Module: `backend/src/cache/cache.js`
Exports: `cached(key, ttl, queryFn, {cacheIf}?)`, `invalidate(...keys)`, `invalidatePattern(pattern)`, `closeCache()`

### Cache versioning
All keys are automatically prefixed with `v{CACHE_VERSION}:` inside the cache module — callers don't include the prefix. When the shape of cached data changes in a way that would make existing entries invalid (e.g., adding/removing fields from a service response), bump `CACHE_VERSION` in `cache.js` before deploying. Old keys become orphaned and expire naturally via their TTL; no manual flush needed.

**When to bump**: rename/remove fields in a cached service response, change the structure of cached objects, or alter SQL queries that feed cached endpoints. **Don't bump** for new endpoints, TTL changes, or adding fields the frontend ignores. When modifying a service that has a `cached()` call, always check whether the response shape changed and bump `CACHE_VERSION` if so.

Seasons helper: `backend/src/cache/seasons.js` — `getCurrentSeason(league)` (1h TTL, SELECT MAX(season))

**Graceful fallback**: if `REDIS_URL` unset, all ops are no-ops — no behavior change in local dev or tests.

### Cache keys & TTLs
| Key | TTL | Notes |
|---|---|---|
| `gameDetail:{league}:{id}` | 30d | Final only via `cacheIf` |
| `standings:{league}:{season}` | 5m current / 30d past | Sorted by win% with tiebreakers |
| `h2h-games:{league}:{season}` | 5m current / 30d past | Regular-season games for tiebreaker matrix |
| `playerDetail:{league}:{playerId}:{season}` | 2m current / 30d past | |
| `games:{league}:default:{todayEST}` | 30s | |
| `games:{league}:{season}:team:{teamId}` | 30s/30d | |
| `games:{league}:{season}:all` | 30s/30d | |
| `teams:{league}` | 24h | |
| `players:{league}` | 24h | |
| `seasons:{league}` | 24h | |
| `currentSeason:{league}` | 1h | |
| `gameDates:{league}:{season}` | 5m | All dates + game counts for the season; used by date strip |
| `games:{league}:{season}:date:{date}` | 30s current / 30d past | Date-filtered games for league page |
| `news:headlines` | 5m | Merged ESPN news across all leagues; `cacheIf` non-empty |
| `playoffs:{league}:{season}` | 30s current / 30d past | NBA, NHL, and NFL bracket derivation |
| `plays:{league}:{gameId}` | 30d | Final games only (stored plays) |
| `winprob:{league}:{eventId}` | 30s live / 30d final | ESPN win probability proxy; `cacheIf` non-null |
| `similarPlayers:{league}:{playerId}:{season}` | 120s current / 30d past | Player similarity vectors |
| `prediction:{league}:{gameId}:{freshTs}` | 1h | Pre-game predictions; key includes `MAX(players.status_updated_at)` across both rosters so a new ESPN injury report invalidates the entry |
| `h2h:{league}:{type}:{id1}:{id2}` | 30d | Head-to-head games (IDs sorted for consistency) |
| `streak:{league}:{subjectType}:{subjectId}` | 60s | Active player/team streak |
| `reports:list:{league\|all}:{type\|all}` | 30 min | Reports feed; warmed post-upsert |

**NOT cached**: favorites, user, search, AI summary, SSE live endpoints.

### Invalidation
- `upsertGame.js` — deletes `gameDetail` + `games:*:default:*` on every write
- `liveSync.js` — deletes today default on scoreboard update; standings on finalize; also invalidates `playoffs:{league}:*` (`playoffs:nba:*`, `playoffs:nhl:*`, or `playoffs:nfl:*`) when games in that league finalize; `closeCache()` on shutdown
- `upsert.js` — `invalidatePattern('games:*')`, `invalidatePattern('standings:*')`, and `invalidatePattern('gameDates:*')` per league after batch; also invalidates `playoffs:nba:*`, `playoffs:nhl:*`, or `playoffs:nfl:*` per league; invalidates `streak:{league}:*` after `updateStreakEvents`; invalidates `reports:list:{league}:*` then warms it via `getReportsForLeague(league)`

`REDIS_URL` must be set on all three Railway services (API, liveSync, upsert).

## Streaks (`streak_events` table)

Active player and team stat streaks are precomputed by an ingestion worker and exposed via dedicated endpoints + a frontend badge.

### Schema (migration `20260430100000_add_streak_events`)
```
streak_events(
  id SERIAL PK,
  league VARCHAR(10),
  subject_type VARCHAR(10) CHECK IN ('player','team'),
  subject_id INT,
  stat_label VARCHAR(40),       -- e.g. "triple-double", "30+ point", "win", "loss"
  length INT,
  start_game_date DATE,
  last_game_date DATE,
  is_active BOOLEAN DEFAULT TRUE,
  detected_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (subject_type, subject_id, stat_label, start_game_date),
  INDEX (league, last_game_date DESC)
)
```

### Ingestion (`ingestion/streakEvents.js`)
- `updateStreakEvents(pool, league)` is wired into `runUpsert` per league; runs after game/injury processing.
- `scanPlayerStreaks` finds active player stat streaks via window functions (`ROW_NUMBER`, `BOOL_AND`); thresholds NBA=4, NFL=3, NHL=3 games. NBA also tracks 20+ point streaks. Includes playoff games. All of a league's stat labels are computed in one pass over `stats ⋈ games ⋈ players` (per-label columns unpivoted with `LATERAL VALUES`) — the per-label rebuild of that CTE used to be 92% of the database's disk reads.
- Scheduled runs skip the scan when the league's finals signature hasn't changed since the last run (see "Cost gates" above).
- `scanTeamStreaks` finds team W/L streaks (threshold 3 games across all leagues), filtered to the current season.
- Backfill (one-time): `node backend/src/ingestion/scripts/backfillStreaks.js --league nba --season 2025-26` — same scan logic but season-wide.
- Stat-tier ranking: `services/streaks/streakTiers.js` exports `PLAYER_TIER` (per-league prioritization, e.g. NBA: triple-double > 30+ point > double-double) and `tierCaseSql()` which builds an ordered `CASE` for queries that should surface the most prestigious active streak.

### Service & endpoints
- `services/streaks/streaksService.js::getActiveStreak(league, subjectType, subjectId)` — cached query (60s TTL) returning `{ length, statLabel, subjectType }` or null. For players, ordered by `tierCaseSql` so the highest-tier streak wins when multiple are active.
- Routes: `GET /api/:league/players/:slug/streak`, `GET /api/:league/teams/:teamId/streak`. Cache key `streak:{league}:{subjectType}:{subjectId}`; invalidated `streak:{league}:*` after each upsert pass.

### Frontend
- API: `frontend/src/api/streaks.js`; hook: `frontend/src/hooks/data/useStreak.js` (30s staleTime); query key `queryKeys.streak(league, subjectType, subjectId)`.
- `StreakBadge` (`frontend/src/components/ui/StreakBadge.jsx`) — renders on PlayerPage and TeamPage (current-season view only). Props: `streak` object, `size: "md"|"sm"`. Loss streaks (team L-streaks) use a blue/ice tone; all others use orange/fire tone with animated pulsing dot.

## Pulse (`/pulse` page)

Top-level page that combines two surfaces under one roof:
1. **Reports** — league-agnostic feed of injuries, moves, birthdays, and active streaks. Backed by a single cached service that aggregates from existing tables.
2. **Highlights** — NBA-only "Best Games" and "Last 7 Days" leaderboards (see `/:league/top-performances` API). Shown only when the league pill is **All** or **NBA**.

The page presents two sub-tabs (Highlights / Reports) for NBA/All scope, collapses to Reports-only for NFL/NHL. Highlights tab has an internal Best Games / Last 7 Days mode toggle (small sliding pill). Sub-tab uses a sliding pill indicator + `SwipeableTabs` for content animation. League-pill changes animate active tab content via an internal `LeagueSwap` (`AnimatePresence` keyed by league/mode/type), so league switches feel consistent across both sub-tabs. The legacy `/reports` route redirects to `/pulse`.

### Backend
- Route: `backend/src/routes/reports/reports.js` — `GET /api/reports`
- Controller: `backend/src/controllers/reports/reportsController.js`
- Service: `backend/src/services/reports/reportsService.js` — orchestrates 4 per-type queries, sorts by date DESC then type priority (injury→move→streak→birthday) then id, slices by `(limit, offset)`. Cached 30 min per `(league, type)` combo (`reports:list:{league|all}:{type|all}`).
- Per-type modules:
  - `injuriesReports.js` — reads `player_status_history` joined with `players`; filters out no-op transitions (`prev_status IS DISTINCT FROM new_status`) and any row touching `'active'` (which represents ESPN roster news, not injuries — see syncInjuries below)
  - `movesReports.js` + `movesParser.js` — parses ESPN transaction strings (TRADED / SIGNED / WAIVED / etc.) and resolves player/team references
  - `birthdaysReports.js` — current-season-active players whose DOB matches today
  - `streaksReports.js` — joins `streak_events` (active, current-season window) with `players` and `teams`

### Cache warming
After every `runUpsert` cycle, `pipeline/upsert.js` invalidates `reports:list:{league}:*` then calls `getReportsForLeague(league)` to repopulate the cache. The Navbar `/pulse` link prefetches `["reports", "all", "all"]` on `mouseenter`, so first navigation to the Reports tab is hot.

### Frontend
- Page: `frontend/src/pages/PulsePage.jsx` — owns the league pills (top-level scope), the sub-tab pill strip (Highlights / Reports), and `SwipeableTabs` for content sliding. The page wraps each sub-tab's body in a directional `SlideSwap` (matching `SwipeableTabs` variants) keyed by league so league pill changes slide content in/out.
- Highlights tab: `frontend/src/components/highlights/HighlightsTab.jsx` is the container — owns the Best Games / Last 7 Days mode toggle (sliding pill, URL state via `?mode=`), the Beta · NBA-only hint, and the inner directional slide on mode change. Composes one or more leaf sections (today: `TopPerformers`; future: `TopPlays`, etc.). Designed to grow.
- Highlights leaves in `frontend/src/components/highlights/`:
  - `TopPerformers.jsx` (props: `league`, `mode`) — renders the leaderboard list (hero row + up to 24 compact rows). Skeleton: `frontend/src/components/skeletons/TopPerformersSkeleton.jsx`. Backed by `useTopPerformances`.
- Reports tab content: type filter + infinite scroll (20 skeleton rows on first load).
- Reports components in `frontend/src/components/reports/`: `ReportsList`, `ReportRow` (dispatcher), `InjuryReportRow`, `MoveReportRow`, `BirthdayReportRow`, `StreakReportRow`, `NRBadge`. Skeleton: `frontend/src/components/skeletons/ReportRowSkeleton.jsx`.
- Reports API: `frontend/src/api/reports.js`; hook: `frontend/src/hooks/data/useReports.js` (TQ infinite query). Query key: `queryKeys.reports(league, type, limit, offset)`.
- Streak rows reuse `teamUrl` helper for team links; full row is clickable through to the player page.

## Player awards

Award winners (MVP, All-NBA, Finals MVP, ROY, DPOY, Vezina, Selke, Calder, NFL MVP, OPOY, Super Bowl MVP, Conn Smythe, etc.) are seeded once from ESPN's awards index and surfaced via `get_player_awards` (chat) and inline in `playerDetailService` per-season responses.

### Schema (migration `20260428000000_add_player_awards`)
```
player_awards(
  id SERIAL PK,
  player_id INT FK → players ON DELETE CASCADE,
  league VARCHAR(10),
  season VARCHAR(10),         -- NBA/NHL "YYYY-YY", NFL "YYYY"
  award_type VARCHAR(50),     -- normalized code (e.g. "mvp", "all_nba", "finals_mvp")
  award_name VARCHAR(100),    -- ESPN display string
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (player_id, league, season, award_type),
  INDEX (player_id),
  INDEX (league, season)
)
```

### Ingestion (`ingestion/awards/`)
- `awardTypeMap.js` — `mapEspnAward(league, espnName)` normalizes ESPN's display strings to a stable `award_type` code; `isKnownOutOfScope(...)` filters non-individual awards (rookie of the month, all-star MVP, etc.)
- `seasonTranslator.js` — `toEspnYear`, `decrementSeason`, `seasonMatchesLeague` resolve ESPN's calendar-year award URLs to our season strings (NBA/NHL `YYYY-YY`, NFL `YYYY`). NBA MVP at calendar year 2016 maps to season `"2015-16"`; NFL MVP at 2016 maps to `"2016"`.
- `espnAwardsClient.js` — `fetchAwardIndex`, `fetchAward` — thin ESPN HTTP wrapper.
- `scripts/seedAwards.js` — one-shot seeding script. `node backend/src/ingestion/scripts/seedAwards.js [--league nba|nfl|nhl] [--season ...]`. Idempotent via `ON CONFLICT (player_id, league, season, award_type) DO NOTHING`.

### Data span
NBA MVP back to 2001-02, NFL MVP to 2003, NHL Hart to 2005-06 — predates the 2015-16 game/stats span. `agentService.buildSystemPrompt` instructs the model to attempt `get_player_awards` before saying "no data" for older seasons.

### Frontend surface
`playerDetailService` joins `player_awards` into season summaries: `awards: COALESCE(json_agg(...), '[]'::json)` per season. Rendered on PlayerPage career section.

## Team roster

`GET /:league/teams/:teamId/roster?season=` — returns the roster sorted by per-game stat (NBA: points; NFL: yds; NHL: g+a). Active players only — derived as the most-recent team for each player via `stats.teamid` window function. Cached `roster:{league}:{teamId}:{season}` 5m current / 30d past.

- Service: `services/teams/teamsService.js#getTeamRoster` (uses `rosterSortMetricSql` and `rosterAveragesSql` league-specific helpers in the same file)
- Frontend: `useTeamRoster` hook + `RosterGrid` component on TeamPage

## ScoresBar (global scores ticker)

Sticky horizontal slate of today's games (across NBA + NFL + NHL) shown above the Navbar — renamed from `GlobalSlate` and made sticky on mobile (commit `ef76dd2`). Hidden on `/about` and `/privacy`.

- Component: `frontend/src/components/layout/ScoresBar.jsx`
- Hook: `frontend/src/hooks/data/useScoresBar.js` (composes per-league `useSlateGames`)
- Per-league hook: `frontend/src/hooks/data/useSlateGames.js` — uses `useLiveGames` for live updates and `useVisibilityReconnect` for tab-return refresh; gates SSE on whether the slate has any active or upcoming games (so a `Scheduled→Live` flip refreshes without a manual reload, commit `fa0e926`)
- Date helper: `frontend/src/utils/slateDate.js` — `getSlateDateET`, `compactTime`, `statusGroup`
- Skeleton: `ScoresBarSkeleton` exported from `LeaguePageSkeleton.jsx`
- Optional `leagueFilter` prop scopes the bar to a single league (LeaguePage)

## Visibility reconnect for SSE

`frontend/src/hooks/live/useVisibilityReconnect.js` — calls a refresh callback whenever the tab becomes visible again. Listens for `visibilitychange` (visible), `pageshow` with `persisted=true` (iOS Safari bfcache), and `online` events. SSE often dies silently when a PWA is backgrounded; this hook re-fetches the slate so stale tabs catch up without a manual refresh (commit `36dd764`).

## syncInjuries (`ingestion/syncInjuries.js`)
Polls the ESPN league-wide injuries feed and writes `players.status`, `players.status_description`, `players.status_updated_at`, `players.status_changed_at`. Source of truth for `get_injuries` / `get_player_status` chat tools and the prediction injury impact model.

**Change detection** is keyed on ESPN's `entry.date` (the canonical "this injury report was filed/edited at" timestamp), persisted in `players.status_changed_at` (migration `20260501000000_add_player_status_changed_at`). A new `player_status_history` row is inserted only when (a) `status` changed, or (b) `entry.date` differs from the stored `status_changed_at`. This stops `shortComment` text drift and intermittently-missing description fields from manufacturing history rows / churning timestamps every sync cycle. The history row's `changed_at` column is `COALESCE(entry.date, NOW())`. When an injury clears (player drops off the feed), `status_changed_at` is reset to `NULL`.

**Write gating**: the `players` row is only rewritten when the status, ESPN report date, or description actually changed — `status_updated_at` therefore means "last real change", not "last seen". Previously every injured player (~450 across leagues) was rewritten every 30-min cycle, 55% of all WAL. The league-wide clear sweep is NULL-safe (`espn_playerid IS NULL OR NOT (espn_playerid = ANY(...))`) and is the single clearing mechanism; the former 14-day `status_updated_at` stale sweep was removed along with the prediction model's 7-day staleness filter that depended on the old every-cycle touch.

### `player_status_history` schema (migration `20260430000000_add_player_status_history`)
```
player_status_history(
  id BIGSERIAL PK,
  player_id INT FK → players,
  league VARCHAR(10),
  prev_status VARCHAR(20),
  prev_status_description TEXT,
  new_status VARCHAR(20),
  new_status_description TEXT,
  changed_at TIMESTAMPTZ DEFAULT NOW(),
  INDEX (changed_at DESC),
  INDEX (league, changed_at DESC),
  INDEX (player_id)
)
```
Consumed by `injuriesReports.js` (Reports feed), `aiSummaryService.getInGameInjuries` (historical injury context for AI summaries), and the `injuries` Reports query (which filters out no-op `prev IS DISTINCT FROM new` transitions and any row touching `'active'`).

**Status="Active" entries are skipped.** ESPN's NFL injury feed bundles non-injury news — contract signings, trade announcements, return-from-injury notes — into the same feed with `status: "Active"` and roster-news `shortComment` text. `ESPN_STATUS_MAP` deliberately omits `active`, so `normalizeStatus` returns `null` for those entries and the per-entry loop skips them via the `if (!status) continue;` guard. A genuinely-recovered player (e.g. moving from `out` to `Active`) is still cleared correctly: by skipping their entry we don't push their espn id into `injuredEspnIds`, so the per-team clear sweep transitions them from their prior status to `null`. The reports query layers a defensive `COALESCE(prev_status, '') <> 'active' AND COALESCE(new_status, '') <> 'active'` filter as belt-and-suspenders against any historical rows pre-dating this change.

## News headlines

ESPN news articles fetched on demand (no DB table, no ingestion job).

**Data flow**: ESPN `/news` endpoints (3 leagues) → `newsService.js` → Redis cache (5 min) → `GET /api/news` → frontend `useNews()` hook → `NewsSection` on Homepage.

- `newsService.js` fetches all 3 leagues in parallel via `Promise.allSettled` (one league failing doesn't break the others), filters out roundup/tracker articles via `ROUNDUP_PATTERNS` regex list, sorts by `published` descending, guarantees at least 1 article per league in top results
- ESPN URLs: `site.web.api.espn.com/apis/site/v2/sports/{sport}/{league}/news?limit=12`
- Article shape: `{ headline, description, url, imageUrl, published, league }`
- Frontend: `NewsSection` renders 4 cards in a responsive grid; returns `null` on error (non-critical, never breaks the page); clicking a card opens `NewsPreviewModal` with article details and external link
- Route mounted before auth-gated routes (`favoritesRoute`, `userRoute`) in `index.js` to avoid `router.use(requireAuth)` interception

## Season URL persistence

Selected season is stored in `?season=XXXX-XX` URL search params. No param = current (max) season. This makes browser back/forward preserve the selected season and lets users share deep links to historical seasons.

### Hook: `useSeasonParam(seasons, currentSeason?)` (`hooks/useSeasonParam.js`)
- `seasons`: league-wide season list from `useSeasons(league)` — used to detect which value is the current season. **Never pass entity-specific `availableSeasons` here** — a player whose most recent DB season is historical would cause incorrect param removal.
- `currentSeason`: explicit override for the current season (e.g. `leagueSeasons[0]`). Used on TeamPage/PlayerPage where entity `availableSeasons` are passed to `SeasonSelector` but league-wide max must govern cleanup.
- Returns `[selectedSeason, setSelectedSeason]` (same API as `useState`).
- Setter uses `setSearchParams({ replace: true })` — no extra history entries per season change.
- If the selected season equals the current season, the param is removed from the URL (redundant).
- Cleanup effect: when `seasons` loads and the URL param equals the current season, removes it automatically.

### Utility: `buildSeasonUrl(path, season)` (`utils/buildSeasonUrl.js`)
Returns `path?season=XXXX-XX` if `season` is set, otherwise `path`. Used in all `<Link to=…>` expressions.

### Page wiring
| Page | seasons arg | currentSeason arg |
|---|---|---|
| `LeaguePage` | `useSeasons(league).seasons` | — (defaults to `seasons[0]`) |
| `TeamPage` | `availableSeasons` (for selector display) | `leagueSeasons[0]` |
| `PlayerPage` | `availableSeasons` (for selector display) | `leagueSeasons[0]` |
| `ComparePage` | — (uses plain `useState` per entity) | — |

### GamePage / TopPerformerCard
GamePage doesn't have a season selector — `game.season` is passed down through `OverviewTab` as a `season` prop to `TopPerformerCard`. `TopPerformerCard` prefers this prop over the URL param so clicks from historical games route to the correct season.

### Links that carry `?season=`
All `<Link>` components in LeaguePage, TeamPage, PlayerPage, ComparePage hero sections, SimilarPlayersCard, and TopPerformerCard use `buildSeasonUrl`. Favorites panel and Navbar links deliberately omit the param (default to current season on arrival).

## Date selection (League Page)

Users can filter the league page to a specific date via a scrollable date strip and a calendar popup (`DateNavigation` → `DateStrip` + `CalendarPopup`).

- **Default view** (`selectedDate = null`): existing behaviour — today's slate or nearest date with games.
- **Date pick**: `selectedDate` (YYYY-MM-DD) → `useLeagueData` passes `?date=` to `GET /api/:league/games`. Backend returns `{ games, resolvedDate, resolvedSeason }` instead of a flat array.
- **Nearest-date fallback**: if no games on the requested date, `gamesService` runs a `UNION ALL` of the closest past/future dates and re-queries with the winner. `resolvedDate` is returned so the frontend can sync the strip.
- **Season resolution**: `getSeasonForDate()` (internal to `gamesService.js`) looks up the season from the `games` table for the requested date; falls back to nearest row by `ABS(EXTRACT(EPOCH FROM (date - $2::date)))`, then `getCurrentSeason`.
- **Available dates / counts**: `GET /api/:league/games/dates` (`gamesService.js::getGameDates`) returns all `{ date, count }` rows for a season (cached 5 min, `gameDates:{league}:{season}`). `useGameDates` builds a `Map<date, count>` for the strip dot indicators.
- **SSE**: live updates are only active when `selectedDate` is null or equals today's ET date.
- **Season switch**: resets `selectedDate` to null.

## Game columns

### `games.type` (VARCHAR 20, DEFAULT 'regular')
Single source of truth for game classification. Values: `regular`, `preseason`, `playoff`, `final`, `makeup`, `other`.
- Derived in `ingestion/eventProcessor.js` from ESPN `event.season.type` (1=preseason, 2=regular, 3=playoffs) + `isSpecialEventGame()` for `other`; NBA Cup Championship game (regular-season type, `game_label` contains "nba cup" but NOT "group play"/"quarterfinal"/"semifinal") is also classified as `'other'` — Cup group play / QF / SF stay `'regular'` and count toward standings
- Set as `$24` in `ingestion/upsertGame.js`
- All regular-season queries filter `AND g.type IN ('regular', 'makeup')` — `makeup` games are rescheduled regular-season games (e.g. postponed due to weather) and must be included in standings, player stats, predictions, and chat tools
- Frontend: `GameCard.jsx` reads `game.type` (snake_case from `gamesService`); `GamePage.jsx` reads `game.gameType` (camelCase from `gameDetailService`)

### `stats.teamid` (INT?, FK → teams)
Records which team a player was on **at the time of the game** — set at ingest by `upsertStat.js` from `teamIdForPlayer` (already derived in `eventProcessor.js` by comparing the ESPN boxscore player-group's team ID against the home competitor).
- Nullable — ~2,000 games have no `eventid` and cannot be backfilled; `COALESCE(s.teamid, p.teamid)` in queries falls back to the player's current team for those rows
- `gameDetailService.js`: all 6 player subqueries use `COALESCE(s.teamid, p.teamid) = g.hometeamid/awayteamid` to correctly place traded players in historical box scores
- `playerDetailService.js`: LATERAL subquery finds the player's most recent team for the selected season (`ORDER BY g.date DESC LIMIT 1`) and falls back to `p.teamid`; game-log CASE expressions (opponent, isHome, result) also use `COALESCE(s2.teamid, p.teamid)`
- Backfill: `ingestion/backfillStatsTeamid.js` — fetches ESPN boxscores for all games with NULL `stats.teamid` and `eventid IS NOT NULL`, then updates rows in place. Run once after migration.

### `teams.division` (VARCHAR, nullable)
Seeded per league per ESPN team ID by migration `20260415000001_seed_conf_division`. Used by `nhlPlayoffsService.js` and `nflPlayoffsService.js` to build divisional brackets, and by `tiebreaker.js` for the NBA division-leader bonus and the NFL `divWinPct` tiebreaker step. If not populated for a team: NHL and NFL playoff derivation returns `warning: "division_data_missing"` with an empty projected bracket; NBA tiebreaker skips the division-leader bonus silently.

### `teams.abbreviation` (VARCHAR(5), nullable)
Three-letter team code (e.g. `BOS`, `LAL`). Added by migration `20260427000000_add_team_abbreviation` and populated by `upsertTeam.js` from ESPN. Backfill: `node backend/src/ingestion/scripts/backfillTeamAbbreviations.js`. Used by chat in-text entity links (`[Name](team:LEAGUE:abbreviation)` is also accepted, though numeric IDs are preferred) and by UI components that need a compact team label.

### `games.game_label` (TEXT, nullable)
Display-only text (e.g. `"NBA Finals - Game 1"`, `"Wild Card Round"`). Never use for classification logic.

### `games.current_period` (Int?) and `games.clock` (String?)
Populated by liveSync and `upsert.js`. Null for scheduled/final games.
`gameDetailService.js` exposes as `currentPeriod` and `clock`. Frontend uses `getPeriodLabel(period, league)` from `formatDate.js` — renders Q1–Q4/OT (NBA/NFL) or P1–P3/OT (NHL).

### `games.start_time` (String?)
Set once at ingest by `eventProcessor.js` from `event.date` (ESPN UTC ISO timestamp → ET string, e.g. `"7:30PM ET"`). Never updated by liveSync.
- `gameDetailService.js` exposes as `startTime` (camelCase); `gamesService` exposes as `start_time` (snake_case via `g.*`)
- Frontend shows only for scheduled games (not live/final)

## Playoffs bracket (NBA + NHL + NFL)

Compute-on-read derivation — no dedicated schema, builds bracket from `games WHERE type IN ('playoff', 'final')` + standings.

Shared helpers live in `services/standings/_playoffsCommon.js`: `isFinalStatus`, `pairKey`, `buildSeries`, `makeTeamInfo`, `projectedTeamInfo`, `serializeSeries`, `emptySeries`, `emptyConfBlock`, `padConfBlock`, `clearDownstream`.

`buildSeries(games, teamsById, { bestOf = 7 } = {})` — `isComplete` threshold is `Math.ceil(bestOf / 2)` wins. NFL passes `bestOf: 1` for single-elimination. Each game in the series now carries `game_label` so services can classify rounds by label substring.

### NBA

Service: `services/standings/playoffsService.js`.

#### Play-in classification
Seed-based: both teams must be seeds 7–10 in the same conference. Seeds are computed once from standings via `computeStandingsSeeds(teamsById)` and shared with the seed-inference fallback in `derivePlayoffs`.

#### ESPN placeholder teams
ESPN creates placeholder teams (e.g. "Suns/Trail Blazers") for undecided play-in slots. These have `conf IS NULL`:
- **Backend**: `makeTeamInfo` returns null (TBD slot); `buildSeries` inherits conference from the known opponent so the series isn't dropped. `searchService` and `teamsService` filter `conf IS NOT NULL` to exclude placeholders from user-facing queries.
- **Frontend**: GameCard/GamePage sanitize team names containing "/" to "TBD"; GameMatchupHeader renders TBD as non-clickable text with an empty spacer instead of a logo.

#### Projected mode
When no playoff games exist, or a conference has no R1 games yet, `buildProjectedConference` fills slots from standings (seeds 1–8 for R1, 9–10 for play-in). Play-in block is shown when actual play-in games are incomplete, R1 hasn't started, or any R1 series has a TBD opponent.

### NHL

Service: `services/standings/nhlPlayoffsService.js`. No play-in — 8 teams per conference advance directly to R1.

#### Divisional format
Each conference has 2 divisions. Seeds are derived by `buildConfCanonical`:
- Top 3 teams per division → slots A1/A2/A3 (better division) and B1/B2/B3
- Best 2 remaining teams (regardless of division) → WC1/WC2
- "Better division" = the division whose leader ranks higher after `sortWithTiebreakers`
- Seed numbers: A1=1, B1=2, A2=3, A3=4, B2=5, B3=6, WC1=7, WC2=8

Canonical R1 slot order: **A1–WC2, A2–A3, B2–B3, B1–WC1**

Round labels: First Round → Second Round → Conf. Finals → **Stanley Cup Final**

#### Cross-slot R1 matching
`matchR1ToSlots` maps each actual R1 series to one of the 4 canonical slots. When a series spans two canonical slots (mid-playoff team shuffle), it picks the slot of the better-seeded team.

#### Unsupported seasons
Returns `{ season, unsupported: true }` for seasons before 2013-14 (pre-realignment) and 2019-20 (bubble — no divisional bracket). Frontend renders a "not available" message instead of an empty bracket.

#### Division-missing guard
If any team has a `conf` but no `division` value, `getNhlPlayoffs` logs a warning and returns an empty projected bracket with `warning: "division_data_missing"`. Prevents the service from silently producing a wrong bracket when `teams.division` hasn't been seeded for a new team.

### NFL

Service: `services/standings/nflPlayoffsService.js`. No play-in. Single-elimination (`bestOf: 1` passed to `buildSeries`).

#### Bracket structure
`{ afc, nfc, superBowl }` — each conf block is `{ wildCard[], divisional[], confChampionship[] }`.

#### Formats
- **14-team** (2020-21+): 7 seeds/conf, 1-seed bye, 3 Wild Card games/conf
- **12-team** (2015-16 to 2019-20): 6 seeds/conf, seeds 1+2 bye, 2 Wild Card games/conf
- Selected by opening calendar year of the season string (e.g. `"2023-24"` → 2023)

#### Seeding (`buildConfCanonical`)
Requires exactly 4 divisions per conference. Division winner = top-ranked team per division via `nflSort` (standings tiebreakers). Seeds 1–4: division winners ranked against each other. Seeds 5–7 (14-team) or 5–6 (12-team): best remaining non-div-winners.

#### Round classification
`classifyRound(game_label, hasFinalTypeGame)` — `type='final'` → Super Bowl; otherwise matches `game_label` substring: "wild card" → `wildCard`, "divisional" → `divisional`, "championship" → `confChampionship`.

#### Reseeding after Wild Card
`projectDivisional` collects bye teams + Wild Card survivors, sorts by seed, and pairs highest-vs-lowest (e.g. 1 vs lowest remaining, 2nd-best vs 2nd-lowest).

#### Slot matching
`matchActualToSlots` maps each actual series to one of the canonical projected slots via team-ID lookup. Cross-slot matches (team moved to unexpected bracket position) resolve to the slot of the better-seeded (lower number) team.

#### Downstream clearing
`clearNflDownstream` resets `confChampionship` to an empty placeholder until at least one Divisional game completes.

#### Unsupported / missing data
- Pre-2015-16 seasons → `{ season, unsupported: true }`
- Any conf-assigned team missing `division` → `{ isProjected: true, format, warning: "division_data_missing", bracket: emptyNflBracket(format) }`

#### Cleanup
`cleanupClinchedPlayoffGames` runs only for NBA and NHL (both best-of-7). It is **not** called for NFL — single-elimination means there are no "if necessary" extra games to clean up.

## Game prediction (`services/games/predictionService.js`)

Pre-game win-probability model. `GET /:league/games/:gameId/prediction` — returns `null` for live/Final games.

### Signal blend
Per-team season ratings combined via sigmoid. The combined difference is:

```
0.5 * seasonDiff + 0.3 * splitDiff + formDiff + h2hBonus + homeBonus
```

- **seasonDiff (50%)**: home `(off_rating − def_rating)` minus away same — averaged from regular-season Final games
- **splitDiff (30%)**: home team's *home* splits vs away team's *away* splits; falls back to seasonDiff when split data is missing
- **formDiff (20%)**: last-5-games win-rate delta × `formScale`
- **h2hBonus**: only when teams have ≥5 historical meetings; `(homeH2HPct − 0.5) × h2hScale`
- **homeBonus**: flat additive constant per league

Per-league constants in `LEAGUE_CONFIG`: NBA `scale: 0.12, homeBonus: 3, formScale: 5, h2hScale: 2`; NFL `scale: 0.15, homeBonus: 3`; NHL `scale: 0.5, homeBonus: 0.5`. The `scale` factor multiplies `combinedDiff` before `sigmoid()`.

### Injury impact
Per-team injury factor `F` reduces offensive rating and inflates defensive rating to model missing production.

1. **Roster query** (`getRosterProduction`) — for each team, joins `players` × `stats` × `games` (regular/makeup, Final, with minutes/TOI filter), grouped by player. Returns season-average production per league:
   - NBA: `pts, ast, reb, blk, stl, min`
   - NFL: `SUM(yds), SUM(td)` (season totals, not averages)
   - NHL: `SUM(g), SUM(a), AVG(shots)`
   - Also returns `MAX(g.date) AS last_game_date` and `image_url`
2. **Stale-team filter** — injured players whose `last_game_date` is older than `INJURY_STALENESS_DAYS = 21` are dropped. Filters out traded/released players whose `players.teamid` hasn't been refreshed by ESPN's feed (e.g. mid-season trades).
3. **Per-player share** (`computePlayerImpactShare`) — weighted production:
   - NBA: `pts + 0.6·ast + 0.4·reb + 0.3·blk + 0.2·stl`
   - NFL: QB `yds + 20·td`; skill positions `yds + 10·td`; OL/ST positions get a fixed `0.02` floor
   - NHL: `g + 0.6·a + 0.2·shots`
   - Share = `playerWeighted / sum(teamWeighted)`, clamped to `[0, 0.40]`
4. **Availability** map — `out/ir/suspended: 1.0`, `doubtful: 0.75`, `questionable: 0.5`, `day-to-day: 0.25`
5. **Team factor** `F = min(0.55, Σ share_i × availability_i)`
6. **Applied** in `computeWinProbabilities`:
   ```js
   off_adj = off * (1 − F * INJURY_OFF_WEIGHT)   // 0.25
   def_adj = def * (1 + F * INJURY_DEF_WEIGHT)   // 0.18
   ```
   Same adjustment applied to home/away splits. Damping weights are tuned so a single star out (F≈0.20) shifts win prob ~17pts; a double star out (F≈0.45) shifts ~33pts. Without damping, NBA ratings (~110) saturate the sigmoid.

### Confidence
Returns `"low"` when either team has <5 games played OR either team's `impactFactor > 0.25`. Otherwise `"normal"`.

### Response shape
```
{
  homeTeam: { ..., injuries: { impactFactor, players: [{ id, name, position, imageUrl, status, statusDescription, statusUpdatedAt, impactShare, availability }] } },
  awayTeam: { ..., injuries: {...} },
  headToHead: { homeWins, awayWins, total },
  keyFactors: [{ text, type }],   // type ∈ home|injury|h2h|form|offense|defense|record (max 5)
  confidence: "normal" | "low"
}
```

`keyFactors` includes one `injury` entry per team when `impactFactor ≥ 0.10`, e.g. `"BOS missing key contributors (~14% of production)"`.

### Cache
Key includes `MAX(status_updated_at)` across both rosters as a freshness suffix — entries auto-invalidate when an injury status actually changes (the column only moves on real change); otherwise served from cache for 1h. Injured players are never dropped for a stale timestamp — `syncInjuries` clears any status ESPN no longer lists, so an old timestamp is a long injury. The cache key prefetch + freshness query runs *before* `cached()`, so an injury update reliably busts the prediction without a TTL drop.

### Hidden for future playoff games
For NBA/NHL playoff matchups, the prediction card in the frontend is hidden when the game-detail response sets `hasUnplayedPriorSeriesGames: true`. That flag is computed by a lateral subquery in `services/games/gameDetailQueryBuilder.js` (alias `ups`) that EXISTS-checks for any earlier game in the same series (same season, same team pair, type `playoff`/`final`, non-play-in) whose status is not `Final%` (and not `Cancel%`). Predictions for such games would be effectively static — the inputs (form, injuries, prior series result) won't change until Game N-1 finishes — so `OverviewTab.jsx` renders a small placeholder card instead. The prediction endpoint itself is not gated; the cost is one cached compute per game.

## Auth & users

### Users table
Stores Supabase auth UUIDs + `email`, `first_name`, `last_name`, `default_league` (nullable).
Populated via Supabase webhook on signup. `favoritesService.ensureUser()` is a safety fallback that upserts on first favorite action.

### Supabase webhook (`POST /api/webhooks/supabase-auth`)
Verified by `Authorization: <SUPABASE_WEBHOOK_SECRET>` header. Inserts new user on signup. Mounted before all rate limiters. Email/password users pass name via `options.data`; Google OAuth users have `full_name` split on first space.

### Account deletion
Two-step: `DELETE /api/user/account` → deletes Supabase auth user first via `supabaseAdmin.auth.admin.deleteUser()` → deletes DB row (cascades favorites). Uses `SUPABASE_SECRET_KEY` (same key as auth middleware).

### Google OAuth detection
Check `user.app_metadata.providers` array includes `"email"` (not single `provider` string).

## AI summaries
- Cache-first, persisted to `games.ai_summary`
- Only generated for finalized games
- Requires auth (`requireAuth` middleware + stricter `aiLimiter`)
- **Transport**: `application/x-ndjson` — one JSON object per line
- **Cached path**: single `{"type":"full","summary":"...","cached":true}` line; no streaming
- **Live generation**: streams `{"type":"bullet","text":"..."}` as each of the 3 bullets completes, then `{"type":"done"}`; summary saved to DB after streaming finishes
- **Error handling**: errors before streaming starts → HTTP 500 JSON; errors mid-stream → `{"type":"error","message":"..."}` NDJSON line
- Frontend: `useAISummary` hook manages `{ bullets[], loading, error, cached }` state; `AISummary` component renders skeleton slots that swap in with Framer Motion animation as each bullet arrives

### Play-by-play context in summaries
`aiSummaryService.js` fetches plays via `getClutchPlays(gameId, league)` in parallel with stats and injects two fields into `gameData`:

- **`clutchPlays`**: all plays from the last 5 minutes of the final regulation period (Q4 for NBA/NFL, P3 for NHL) plus all overtime plays. Capped at 20 (the most recent). Shape: `{ clock, period, description, score, scoringPlay }`.
- **`gameWinningPlay`**: the last scoring play of the entire game (highest sequence with `scoring_play = true`), surfaced as a distinct field so the LLM can't miss it.

Both fields are only emitted when the score was within one possession at some point in the clutch window (NBA ≤5, NFL ≤8, NHL ≤1 goal — the `ONE_POSSESSION` map in `aiSummaryService.js`). If the game was never competitive in those final minutes, both fields are omitted so the model can't dramatize a garbage-time bucket as decisive. Blowouts (final margin past the per-league `blowout` threshold) also strip the fields as a second line of defense.

`getClutchPlays` returns from the plays Redis cache (30-day TTL for final games) — no extra DB round trip.

Clock parsing handles two ESPN formats: `"5:32"` (M:SS, most plays) and `"5.4"` (sub-minute seconds-only, used when under 1 minute remaining). The prompt asks the LLM to reference the `gameWinningPlay` by player name in one bullet when present, with placement up to the model — earlier wording forced "MUST describe in a bullet" but that combined with other rules pushed every summary into a fixed series→performer→final-play template.

### Additional context fields
`buildGameData` enriches the prompt JSON with several optional signals when available:

- **`gameType`** + **`gameLabel`** — playoff round + game number (e.g. `"East Semifinals - Game 2"`). Used as fallback context when no `seriesState` is computed.
- **`seriesState`** (NBA + NHL playoffs only) — `{ round, gameNumber, beforeThisGame, afterThisGame }` precomputed series record strings (e.g. `"New York Knicks lead 2-0"`). Computed by `getPlayoffSeries(game)` from the `games` table: counts prior `Final` games this season between the same two teams of `type='playoff'`, then adds this game's result. Skipped for NFL (single-elim) and play-in games (label has no `Game N` marker). The prompt passes the strings as the *source of truth* and explicitly forbids the model from inventing the series record — earlier summaries hallucinated scores like "tied 1-1" when the actual record was 2-0.
- **`inGameInjuries`** (NBA + NHL) — players who appeared in the box score with unusually low usage (NBA: `minutes < 15`; NHL: `TOI < 8:00`, skaters only), a non-active injury status (`day-to-day`/`out`/`ir`/`questionable`/`doubtful`), `popularity > 50`, and a matching row in `player_status_history` with `changed_at` between `game.date - 1 day` and `game.date + 2 days` (so historical summaries pull the injury status that was current *at the time of the game*, not today's status). Computed by `getInGameInjuries(id, league, gameDate)`. The model is told these players likely left the game or played hurt and should mention them when notable.
- **`enteringStreaks`** — each team's W/L streak (length ≥ 5) going *into* this game, computed by `getTeamStreaks(game)` directly off the `games` table (last 30 final games for either team, then count consecutive same-result games per team). Skipped entirely when `gameType === "playoff"` — series context dominates and a regular-season streak going into game 4 is noise. Pre-game state, not post-game; the prompt asks the model to reference the streak only if it materially shaped the result, not as default framing.
- **`benchPointsSwing`** (NBA) — `{ team, diff }` showing the bench-scoring differential. Bench is defined as players outside the top 5 by minutes per team. Surfaced as an explicit precomputed field so the model uses the *swing*, not one team's total. `teamStats.{home,away}` also include `benchPoints`, `threePoint`, and `threePtPct` per side.
- **`topPerformers`** (NBA) guarantees each team's leading scorer is represented before filling remaining slots by points — keeps the winning team's anchor from being crowded out.

### Anti-template prompt structure
Earlier prompts had three overlapping `MUST`-style rules — anchor the opening bullet to the series result, credit the winning team's primary scorer somewhere, describe the gameWinningPlay in a bullet — that mapped almost 1:1 onto the three bullets. The model converged on a fixed series-then-performer-then-final-play structure across every summary. The current prompt drops the "credit primary scorer" rule entirely, removes the positional ("opening bullet") language from series framing, softens the gameWinningPlay rule to leave placement open, and explicitly instructs the model to *vary structure across summaries and skip a category if forcing it would produce filler*. Top performers and storyType are described as anchors, not a checklist.

## Prisma
Schema/migrations only — runtime uses `pg` directly.
- Schema: `backend/prisma/schema.prisma`
- Generated client: `backend/src/generated/prisma/` — **do not edit**; run `prisma generate` after schema changes
- Migrations: `backend/prisma/migrations/`
- Local workflow: edit schema → `prisma migrate dev --name <desc>` → `prisma generate`
- Production: `prisma migrate deploy`
- Shadow DB requires `pg_trgm` extension; apply SQL manually + `prisma migrate resolve --applied` if `migrate dev` fails locally

## Search (`services/searchService.js`)

Two-phase search across players, teams, and games:

**Phase 1 — ILIKE substring match** (fires first):
- Four `UNION ALL` branches in `raw_results` CTE: players by name, players by alias, teams, games
- `player_aliases` branch: `pa.alias ILIKE $1` joined to `players` — enables nickname search ("King James", "Chef Curry", "Greek Freak")
- `DISTINCT ON (type, id)` deduplication CTE prevents a player appearing twice when both their name and an alias match the query
- `ORDER BY`: match quality (exact=0 / prefix=1 / substring=2) → entity type (team > player > game) → `COALESCE(popularity, 0) DESC` → trigram `similarity()` → date → alpha
- Capped at 15 results

**Phase 2 — Fuzzy fallback** (fires only when phase 1 returns 0 rows):
- Same four branches using `similarity(...) > 0.3`
- Ordered by `similarity()` DESC then `popularity` DESC

**Popularity (`players.popularity`)**:
- INT column, default 0; updated by `refreshPopularity(pool)` after every upsert run (incremental for players with a game in the last 3 days; full recount once per day)
- Derived as `COUNT(*) FROM stats GROUP BY playerid` — games played is a reliable proxy for prominence
- `upsertPlayer.js` ON CONFLICT preserves the column (`popularity = players.popularity`) so ingestion never resets scores

**Aliases (`player_aliases` table)**:
- `(player_id, alias)` unique; GIN trigram index on `alias`
- Seeded from `backend/prisma/seeds/player_aliases.json` (keyed by `espn_playerid + league`) via `backend/prisma/seeds/seedAliases.js`
- Run `node backend/prisma/seeds/seedAliases.js` after applying migration; idempotent via `ON CONFLICT DO NOTHING`

## inProgress detection
Both `GameCard.jsx` and `GamePage.jsx` treat `"Halftime"` as in-progress alongside `"In Progress"` and `"End of Period"`.

## Loading & error UX
- **Loading** → page-specific shimmer skeleton (`frontend/src/components/skeletons/`)
- **Network error** → `<ErrorState onRetry={retry} />` (`frontend/src/components/ui/ErrorState.jsx`)
- **Not found** → dedicated "Not Found" layout with back CTA
- **Hook retry pattern**: all data hooks expose `retry()` — `const retry = useCallback(() => refetch(), [refetch])` wrapping TanStack Query's `refetch`

## ErrorBoundary
`frontend/src/components/ErrorBoundary.jsx` wraps `<AnimatedRoutes />` in `App.jsx`. Catches
render crashes and shows a reload prompt instead of a white screen.

## Google OAuth popup flow
`skipBrowserRedirect: true` suppresses Supabase's default redirect. The auth flow opens in a
popup. `/auth/callback` (AuthCallback page) calls `postMessage` to the opener and closes itself.
The parent modal listens for the message and closes. AuthCallback has no layout shell and is
excluded from AnimatedRoutes.

## Chat system

### Agent loop (`chat/agentService.js`)
`runAgentLoop` drives the multi-turn tool-calling cycle: max 5 tool rounds per request.
`resolveContextEntity` does a DB lookup (slug → `{ id, name }`) before building the system
prompt so the model has entity context without requiring clarification.

Callbacks:
- `onDelta(chunk)` — called for each streaming content token
- `onStatus(label)` — called before each tool execution round; emitted to the client as an SSE
  `status` event showing friendly progress text

### Page context
Frontend sends `{ type, league, playerSlug|teamSlug|gameId }` — slugs, not IDs.
`sanitizePageContext` validates slugs against `/^[a-z0-9-]{1,100}$/`.
Backend resolves slug → `{ id, name }` via `getPlayerIdBySlug` / SQL and injects into the
system prompt.

### Chat DB tables
- `chat_conversations` — `id`, `user_id`, `summary`, `summarized_up_to`, `created_at`
- `chat_messages` — `id`, `conversation_id`, `role`, `content`, `page_context` (JSONB), `created_at`

Cascade delete: removing a `chat_conversations` row removes all its `chat_messages`.

### Chat SSE events (`POST /api/chat`)
| Event | Payload |
|---|---|
| `delta` | Streaming content token |
| `status` | Tool execution progress label |
| `done` | `{ conversationId }` |
| `error` | `{ message }` |

### Cancel flow
Frontend `cancelledRef` is set on abort. All four callbacks (`onDelta`, `onDone`, `onError`,
`onStatus`) check `cancelledRef` before acting. `cancelStream` also removes the trailing
incomplete assistant message from state.
`frontend/src/api/chat.js` enforces a 1 MB SSE buffer cap; disconnects with `onError` if exceeded.

### Conversation summarization
When a conversation exceeds 20 messages, older messages are compressed via `gpt-5-nano`.
The result is stored in `chat_conversations.summary`; `summarized_up_to` tracks the last
summarized offset to avoid re-processing. The summary is prepended to the system prompt as a
system message each turn.

### RAG / pgvector
`game_embeddings` table stores `text-embedding-3-small` 1536-dim vectors of AI game summaries.
`embeddingService.js` generates, stores, and queries embeddings. `semantic_search` chat tool
performs cosine similarity search (`<=>` operator). Embeddings are generated fire-and-forget
inside `saveSummary()`.

### Player Similarity Engine
`player_stat_embeddings` table stores per-player per-season stat vectors using pgvector (`vector(14)`).
Vectors are built from z-score normalized season averages — no OpenAI calls, pure numeric stats.

**Stat dimensions per league:**
- NBA (10): points, assists, rebounds, blocks, steals, fg%, 3pt%, ft%, turnovers, plusminus
- NFL (5): comp%, yards, td, interceptions, sacks — zero-padded to 14
- NHL (14): g, a, saves, savepct, ga, shots, sm, bs, pn, pim, ht, tk, gv, plusminus

All vectors are stored as `vector(14)` (NHL max); NBA and NFL are zero-padded. Queries always filter by league so cross-league comparison never occurs.

**Computation:** `computePlayerEmbeddings.js` runs after `refreshPopularity()` in `upsert.js` each cycle, gated by a 6h cap on `MAX(updated_at)` and a per-league finals-signature memo (no new regular-season Final → skip). Can also be run standalone: `node backend/src/ingestion/computePlayerEmbeddings.js` (bypasses both gates). Min games threshold: NBA/NHL 5, NFL 2. Only `type IN ('regular','makeup')` games count, so early-season/preseason-only leagues have no rows for the new season yet — that is expected, not a stall.

**Similarity query:** `ORDER BY embedding <=> target_embedding` as a sequential scan over the season's ~4k rows. The HNSW index was dropped (`20260908000000_drop_player_stat_embeddings_vec_idx`): it post-filtered by season and returned too few rows, so the service had bypassed it anyway. NFL and NHL results are position-filtered (QB vs QB, goalie vs goalie, etc.) — position groups defined in `computePlayerEmbeddings.js` and reused by `similarPlayersService.js`.

**Cache:** `similarPlayers:{league}:{playerId}:{season}` — 120s current season, 30 days past. Invalidated on each upsert cycle.

### Chat tools

24 tools split across discovery, games, players, teams, streaks, injuries, and external search. Full reference (parameters, return shapes, caveats, when to use each) lives in **[`docs/agent-tools.md`](agent-tools.md)**.

- OpenAI function schemas: `chat/toolDefinitions.js`
- Dispatch: `chat/toolsService.js#executeTool` — switch on tool name, plus `RANGE_AWARE_TOOLS` set that opts certain tools out of the season auto-fill (otherwise multi-season queries get silently scoped to one year).
- Implementations: `chat/tools/*.js`
- Routing rules (which question → which tool): `chat/agentService.js#buildSystemPrompt`. The prompt explicitly tells the model "for X questions use `<tool>`" so it doesn't fall back to `web_search` / `semantic_search`.

**Notable consolidations** (April 2026):
- `get_player_detail` is now a unified player tool with an `include` array (`detail` | `game_log` | `career`). It absorbed the old `get_player_career` and `get_player_game_log` tools.
- `get_injuries` replaces the old `get_team_injuries` + `get_league_injuries` pair — pass `teamId` for a single team report, omit it for the league-wide view. `get_player_status` remains a separate cheap single-player check.
- `get_player_comparison` removed — Sid calls `get_player_detail` for each player in parallel and lays them out side by side.

**Data span.** Game/stats/plays data goes back to 2015-16. `player_awards` reaches further (NBA MVP to 2001-02, NFL MVP to 2003, NHL Hart to 2005-06) — the prompt nudges the model to attempt the awards tool before saying "no data" for older seasons. Pre-2015-16 games/stats: tool returns empty, model says the database doesn't go back that far.

### In-text entity links
The model emits `[Name](player|team|game:LEAGUE:ID)` sentinels in its responses. `frontend/src/components/chat/MessageBubble.jsx#resolveTarget` parses these into React Router `Link`s. `resolveTeam` accepts numeric team IDs in addition to abbreviation/slug so all three entity types resolve uniformly via numeric ID. Clicking a link auto-closes the chat panel via `closePanel()` exposed on `ChatContext`.

The model uses IDs straight from tool results — never invents them — so unresolvable links are rare and gracefully degrade to plain label text.

### `get_plays` tool
Queries the `plays` table directly — no embeddings. Handles both single-game and cross-game queries via a single parameterized SQL query. Optional filters: `gameId`, `playerName` (ILIKE on description), `teamId`, `period`, `scoringOnly`, `playType` (ILIKE), `searchText` (ILIKE on description). Season auto-resolved by `executeTool`. Default limit 30, hard cap 50.

- Single-game (`gameId` provided): omits `game_id`/`game_date`/`matchup` from result rows (redundant); skips `status ILIKE 'Final%'` filter so live games work.
- Cross-game: only searches Final games; includes `matchup` and `game_date` per row so the LLM can attribute plays to specific games.
- NFL: conditionally adds `drive_number`, `drive_description`, `drive_result` columns to SELECT and result shape.
- Returns `{ plays, total, capped }` so the LLM knows if results were truncated.

### Injury data
Both injury tools (`get_injuries`, `get_player_status`) read from `players.status`, `players.status_description`, `players.status_updated_at` populated by `ingestion/syncInjuries.js` (ESPN league-wide feed). DB is the source of truth — `web_search` is reserved for return timelines, trade rumors, reporter context.

**Cache keys:** `injuries:team:{league}:{teamId}:{season}` 120s, `injuries:league:{league}:{status|all}:{minPop}:{limit}` 120s, `injuries:player:{league}:{playerId}` 60s.

## Player Rating System (NBA only in v1)

Per-play, WPA-weighted player performance rating that aggregates to per-game `stats.rating` and feeds the Pulse page Highlights tab (`HighlightsTab` → `TopPerformers`) plus the rating chips on `StatCard` and `TopPerformerCard`. NFL and NHL are deferred to later phases — NHL specifically needs a synthesized winprob model since ESPN doesn't ship one for hockey.

### Data flow

```
ESPN summary endpoint → upsertPlays (writes plays + shot_distance_ft from coords)
                       → upsertPlayParticipants (resolves participants[].athleteId
                          → players.id, infers role from play.type.text + text;
                          NBA only)
                       → ratingEngine.recomputeGame (idempotent: DELETE play_ratings
                          → INSERT from plays + participants + winprob → reset
                          stats.rating to NULL → UPDATE stats.rating from SUM)
```

`recomputeGame` runs inside the per-game transaction in `eventProcessor.js`, wrapped in a Postgres `SAVEPOINT rating_calc` so a recompute failure rolls back ONLY the rating work, not the surrounding plays/stats writes.

### Formula (per play, per participant)

```
weighted = clamp(base_value + WPA_WEIGHT × wpa_delta × team_sign, -10.0, +10.0)
```

- `base_value` from a switch in `ratingEngine.js`. Examples: made 3pt = `1.5 + 0.02 × max(0, distance-23)` capped at 3.0; turnover = -1.0; steal = +1.0; assist = +0.7.
- `WPA_WEIGHT = 30`. `wpa_delta = currentPlay.homeWinPercentage − previousPlay.homeWinPercentage` (sourced from ESPN's `winprobability[]` via `winProbabilityService`, joined by `playId`).
- `team_sign = +1` if the play moved the participant's team's win prob up, `-1` otherwise.
- Per-game `stats.rating` = sum of all clamped per-play `weighted_value`s for that player (open-ended; can be negative for genuinely bad games).
- Display grade computed at API/UI layer via `gradeFromRaw(raw) = max(0, min(10, GRADE_COEFFICIENT × sqrt(max(0, raw))))`. **`GRADE_COEFFICIENT = 0.92`** — square-root curve calibrated against Real App's published grades (Barnes 47.9 raw → 6.4 grade matches Real exactly; LeBron 24.9 raw → 4.6 matches). Lifts mid-range performances (a solid 15-pt bench game reads ~3 instead of <1) and prevents multiple top players from bunching at the 10.0 cap.

### Display rules

- `StatCard` chip (top-left): grade only, e.g. `8.6`. No `/10` suffix, no raw shown.
- `TopPerformerCard` chip (right column): grade only, large, with vertical divider from stats.
- `TopPerformers` (Highlights tab, Best Games mode): grade only on each row.
- `TopPerformers` (Highlights tab, Last 7 Days mode): cumulative raw sum (the only place raw is shown to users).
- Negative raw → grade floors at 0; chip never shows negative.

### Storage

| Table | Purpose |
|---|---|
| `stats.rating NUMERIC(6,1)` | Per-game raw open-ended sum. Denormalized for fast 7-day leaderboard SUM aggregation. |
| `plays.shot_distance_ft SMALLINT` | Coordinate-derived shot distance (basket at `(25, 0)`); NBA only; null for FT and non-shots. |
| `play_participants(play_id, player_id, role, espn_athlete_id)` | Per-play, per-participant attribution. Roles: scorer / shot_attempter / assister / rebounder / stealer / blocker / turnover_committer / foul_committer. Cascade-deletes from plays. |
| `play_ratings(play_id, player_id, game_id, role, base_value, wpa_delta, weighted_value)` | Per-play computed rating breakdown. Unlocks future "biggest plays of the night" and tooltip "why this rating?" features. Cascade-deletes from plays. |

### Caveats / gotchas

- `cleanupNonScoringPlays` in `ingestion/cleanup/cleanupPlays.js` was **removed** from the upsert pipeline. The function file is retained for possible league-scoped reuse later. Existing deployments must redeploy to pick up this change — until then, prod will keep wiping non-scoring plays after each cycle, which cascades to deleting `play_participants` and `play_ratings` (but NOT `stats.rating`, which is denormalized).
- `play_participants[0]` is always the primary actor of the play (matches `team.id`). `participants[1]` is the secondary actor whose role is read from text content (`(X assists)` → assister; `blocks` → blocker; `(X steals)` → stealer). Verified against 462 plays in a real NBA game.
- Live-game ratings update each `liveSync` cycle as plays come in. As of 2026-05-09 the leaderboard query in `topPerformancesService.js` matches both Final and live status (`%final%` OR `%In Progress%` OR `%End of Period%` OR `%Halftime%`) so live games surface in `/:league/top-performances` for `performances`, `rankings`, and `plays`. Live rows expose `game.isLive: true` plus current `homeScore`/`awayScore`, and force `result: null` so a provisional W/L isn't shown — frontend rows render a `LIVE` pill in place of the W/L badge. Players who haven't touched the ball yet have `stats.rating IS NULL` and are filtered out, so no minimum-period floor is needed.
- Backfill is one-shot via `node src/ingestion/scripts/backfillPlayerRatings.js`; idempotent (re-running re-rates without state corruption); ESPN polite at 250ms/game with 15s timeout. Pool is configured with `keepAlive` + bounded `max=5` + suppressed idle-client errors so long runs against the Railway proxy don't crash on idle disconnects.
- **Known calibration gap vs Real App**: triple-double-style + clutch performances match Real grades exactly (verified: Barnes 6.4, LeBron 4.6). High-volume inefficient scoring (e.g., Embiid 34/12/6 with 11 missed shots, Brunson 35-pt blowout) reads ~1.0-1.5 grade points below Real because our engine penalizes missed shots more aggressively than Real seems to. Tunable in a future iteration by reducing `shot_attempter` base value (currently -0.5/-0.3) and re-running the backfill. Documented and accepted for v1.
- Spec: [`docs/superpowers/specs/2026-05-08-player-rating-system-design.md`](./superpowers/specs/2026-05-08-player-rating-system-design.md). Plan: [`docs/superpowers/plans/2026-05-08-player-rating-system.md`](./superpowers/plans/2026-05-08-player-rating-system.md).
