# mobile (Expo / React Native)

The full-featured app: everything in `frontend/` plus match queueing,
community chat/presence, and health integrations.

## In scope

- Everything `frontend/` has (stats, leaderboards, tournaments, courts) minus
  news/sales.
- Match queueing via PostGIS radius queries — see
  `agent/skills/geospatial-matching`.
- Realtime community chat/presence via Supabase Realtime — see
  `agent/skills/community-realtime`.
- Health integrations: HealthKit + WHOOP OAuth — see
  `agent/skills/health-integrations`.

## Structure

- `app/` — Expo Router routes/screens only. A file here is a screen; it
  composes from `src/`, it doesn't define components, types, or logic inline.
- `src/components/` — reusable UI components shared across screens.
- `src/config/` — app config (env var access, client setup — e.g. the
  Supabase client instance, R2 public URL helpers).
- `src/constants/` — static constants (enums, magic strings/numbers, route
  names).
- `src/types/` — local types that aren't cross-app (cross-app shapes like
  `Court`/`Tournament`/`RatingEntry`/`NewsItem` still come from `shared/`).
- `src/providers/` — React context providers (Clerk session, theme, query
  client, realtime/presence context, etc.) — wired up in `app/_layout`.
- `src/hooks/` — reusable hooks (from the Expo template: `use-color-scheme`,
  `use-theme`; add to this, don't recreate it).

Import from `src/` using the `@/*` path alias (e.g. `@/components/themed-text`),
already configured in `tsconfig.json`.

`app/`, `assets/`, `package.json`, `app.json`, `tsconfig.json` came from
`create-expo-app`'s default (Expo Router) template. The template's placeholder
screens are gone; `app/(home)/` holds the tab screens.

### Route groups and signed-out access

- `app/(public)/` — the only screens that work without an account. Today
  that's `courts.tsx` ("Courts near you", `/courts`), which reads courts with
  the anon key via `useNearbyCourts`. Its layout sends signed-in players to
  Play, which shows the same list.
- `app/(auth)/` — sign-up, sign-in, forgot password. Signed-in users are
  sent to `/`.
- `app/(home)/` (tabs), `app/match/`, `app/onboarding/` — need an account.
  The tab and match layouts use `useSignedInGate` (`src/hooks/use-route-gate.ts`):
  signed out, `/` redirects to `/courts` and every other route to sign-up
  (`signedOutRedirect` in `src/constants/routes.ts`); signed in, onboarding
  is enforced. Gate in the layout, before any screen renders, so no user or
  rating data reaches a signed-out session.
- A new public screen goes in `(public)/` and must only read data the anon
  key can see. Anything else goes behind the signed-in gate.
- Demo location: set `EXPO_PUBLIC_DEMO_LAT` / `EXPO_PUBLIC_DEMO_LNG` (see
  `.env.example`, `src/config/demo-location.ts`; real values go in
  `.env.local` only) and `useNearbyCourts` uses that point as the user's
  location. `useLocationPermission` then never prompts or reports a denial,
  so no screen (Home included) asks for location or reads GPS.

### Match queue (matchmaking)

- The queue → Match Found flow calls the `matchmaking` edge function (contract
  in `shared/src/matchmaking.ts`, conventions in
  `agent/skills/geospatial-matching`) through `useMatchmakingApi`
  (`src/hooks/use-matchmaking-api.ts`): `supabase.functions.invoke` with the
  Clerk token, every 200 parsed with `MatchmakingStateSchema`, failures
  thrown as `MatchmakingApiError` with the function's code, `network`, or
  `location_unavailable`. Copy for every code is `en.matchmaking.errors`.
- State is shared app-wide by `MatchmakingProvider` (root `_layout`), read
  with `useMatchmaking()` (`src/hooks/use-matchmaking.ts`). It's one React
  Query entry (`['matchmaking', userId]`) that polls every
  `MatchmakingPollMs` while `searching`, `proposed` or
  `waiting_for_opponent`, every `MatchmakingOpenMatchPollMs` (slower) while
  the match is `accepted` or `awaiting_confirmation` (so the opponent's
  cancel or score report shows up), and is idle otherwise
  (`pollIntervalMs` in `src/utils/matchmaking-state.ts`); it only runs once
  the player is signed in and onboarded. Actions (`join`, `leave`, `accept`, `decline`
  — which requeues) write their returned state into that entry.
  The first check after launch (or a different player signing in) leaves a
  previous session's search or unanswered proposal (`LEFTOVER_PHASES`), so
  queueing always starts from Find a match; a match that's on is kept. A
  `join` before that check finishes counts as this session's choice.
  `match_open` / `match_pending` aren't errors: the state is re-read and the
  open match is shown. Phases and the Match Found view model are pure
  helpers in `src/utils/matchmaking-state.ts`.
- No Realtime yet (Clerk third-party auth isn't on in hosted Supabase, so
  RLS-filtered events wouldn't arrive). To add it, subscribe to
  `public.matches` in the provider and call `refresh()` on each event; keep
  the poll as the fallback.
- Join location: `demoLocation()` when set, else one GPS read
  (`currentPositionQuery`, shared with the courts list); radius
  `QueueRadiusMeters` (`src/constants/matchmaking.ts`).
- Home's queue card (`useQueueCard`) shows Find a match → searching (timer,
  Leave) → the pairing, and opens `/match/found` once per new proposal.
  The queue is singles-only (`QueueFormat`): on Home's doubles / mixed tabs
  the card stays at Find a match (pressing it switches to singles and
  joins) and the score card is hidden — don't show queue state there.
  `app/match/found.tsx` (`useMatchFoundScreen`) shows the live match:
  Accept / Decline / Leave while proposed, then the "match on" panel
  (`MatchOnPanel`): view phase `'on'` for `accepted`, with Cancel match, and
  `'reported'` for `awaiting_confirmation`, with no Cancel —
  `matchmaking_leave` only cancels `proposed` or unreported `accepted`
  matches, so offering it after a report would leave the match open. The
  score report goes in that panel via `MatchFoundView`'s `matchOnContent`
  (see Match results below); view phase `'settled'` keeps the panel up
  after the result is confirmed or disputed.
- Match Found's ratings (Head-to-Head and the banner's pairing line) are
  both pairing-time ratings: `mergeSnapshot` stores `pairingRatings` on the
  snapshot the first time a match id shows up (the player's from the
  dashboard cache `[PlayerRatingQueryKey, userId]`, the opponent's from the
  state) and keeps them for that match, including in the result provider's
  kept copy after it settles. Never mix in the live dashboard rating: it
  can move (after a confirm) before matchmaking catches up. A player rating
  that hadn't loaded yet is filled in on a later state, but only before a
  result is reported. Display-only.
- myRating's own rating is labeled `RATING` (`RATING_UNIT` in `en.ts`:
  Home's rating card, Head-to-Head, Community), on the 1500-based Glicko
  scale: a player's rating to two decimals (`formatRating`), a group's
  band as whole numbers (`formatRatingBand`). "DUPR" is only for data
  that really is DUPR: `dupr-import`, onboarding's Connect DUPR option,
  and tournament divisions (e.g. a Play listing's "DUPR 3.5 – 4.5"
  `division`). Don't relabel those.
- Test builders for function states live in `src/test-utils/matchmaking.ts`
  and `src/test-utils/match-results.ts` (outside `__tests__/` so Jest
  doesn't run them as tests).

### Match results (score report)

- The score is reported, confirmed or disputed through the `match-results`
  edge function (contract in `shared/src/match-results.ts`) with
  `useMatchResultsApi` (`src/hooks/use-match-results-api.ts`), called the
  same way as `useMatchmakingApi`: every 200 parsed with
  `MatchResultsStateSchema`, failures thrown as `MatchResultsApiError`
  (function code or `network`). Copy for every code is
  `en.reportResult.errors` (a new code in `MATCH_RESULTS_ERRORS` fails the
  typecheck until it has copy). Refusals that mean the device is behind
  (`match_not_accepted`, `match_changed`, …) re-read both states.
- `MatchResultProvider` (root `_layout`, inside `MatchmakingProvider`)
  holds the result app-wide; read it with `useMatchResult()`
  (`src/hooks/use-match-result.ts`). The match comes from matchmaking once
  it's `accepted`. The result is one React Query entry
  (`['match-results', userId, matchId]`), read when the match goes on,
  re-read whenever matchmaking sees the match change (that's how the
  opponent's report arrives: the slow open-match poll), and polled every
  `MatchResultsPollMs` only while the player waits on the opponent's
  confirmation (`resultPollMs`). That poll is also what lets the Demo
  Tester confirm (the backend confirms on the first call after
  `DEMO_BOT_CONFIRM_DELAY_MS`). No Realtime yet, same reason as the queue.
- Matchmaking only returns open matches, so the provider keeps its own copy
  of the match (`tracked`) after it's confirmed or disputed, until the
  player taps Done (`dismiss`) or queues again. A confirmation refreshes
  matchmaking and the player's rating (`PlayerRatingQueryKey`). The kept
  match, the draft, the last error and the dismissal are all scoped to
  the Clerk user id plus match id, so nothing carries over to another
  account on the device. In the settled phase the panel says where it was
  played, not "Head to … and play", and the banner drops its pairing line
  (the match is over; the before → after change is in the result panel).
  That line (`pairingSubtitle`) says "Close skill match" only within
  `CloseSkillMatchMaxGap` rating points.
- The score being entered (`ScoreDraft`) lives in the provider too, so Home
  and Match Found edit the same score. Validity is
  `MatchResultSubmissionSchema` (`draftProblem` in `src/utils/match-result.ts`
  shows its first message, with the game number); Submit is disabled with
  that one-line reason until it's valid. Games are entered from the player's
  side (`you` / `opponent`) and mapped to the match's a/b order
  (`toMatchGames`) only when sent; with no opponent known there's no side,
  so nothing is sent. Who won comes from shared `matchWinner`, never a
  local count.
- UI: `ReportResult` (`src/components/match-result/`) renders every stage
  (`resultStage`: `enter` — game tabs Game 1/2/+ Game up to `MAX_GAMES`,
  −/+ `ScoreStepper`s capped at `MaxStepperPoints`; `waiting`; `answer` —
  the opponent's score with Confirm / Dispute; `confirmed` — final score and
  the backend's `rating_change`; `disputed`). `useReportResult` turns the
  shared state into its props. Match Found renders it in the "You're on!"
  panel; Home renders it in `ReportResultCard` (opponent, court, and a
  link to Match Found), which replaces the queue card's "Match on" state.
- Rating changes are only displayed (`formatRating` / `formatDelta`); they
  come from `rating_history` through the function, never computed here.

### Opening other apps

- Links out to another app (maps, for now) are built in `src/utils/`
  (`courtDirectionsUrl` in `src/utils/maps.ts`) with base URLs in
  `src/constants/`, and opened with `Linking.openURL`. Prefer https
  universal links (`maps.apple.com`, Google Maps URLs) over custom schemes
  (`maps://`, `geo:`): they work on iOS, Android and web without a
  `canOpenURL` allow-list in `app.json`.
- A court card's Directions button opens maps from `CourtCardData.location`
  itself; it's disabled only when a court has no coordinates.

### Court photos

- Photos come only from Google Places, through the `court-photo` edge
  function (contract `shared/src/court-photo.ts`, rules in
  `agent/skills/courts-catalog`). Only the Place ID is stored
  (`Court.google_place_id` → `CourtCardData.googlePlaceId`).
- The courts list (public `/courts` and Play) renders `NearbyCourtCard`
  (`src/components/courts/`), which calls `useCourtPhoto`
  (`src/hooks/use-court-photo.ts`) and fills `photoUrl` /
  `photoAttributions` on the plain `CourtCard`. It's a GET
  (`functions.invoke('court-photo?court_id=<id>', { method: 'GET' })`) that
  works with the anon key. One React Query entry per court
  (`['court-photo', courtId]`), `staleTime` `CourtPhotoStaleMs` (the
  function's 1 h max-age), no retries, `refetchOnMount` and
  `refetchOnReconnect` off. `fetchCourtPhoto` never throws: every failure
  (any non-200, network, bad body) resolves to null and is cached like a
  404, because a 502 can come after Place Details already spent a capped
  Google call. Courts without a Place ID make no request.
- In memory only: never persist a photo URL (Google's terms). That covers
  the image bytes too: the card's `<Image>` sets `cachePolicy="memory"`
  (expo-image defaults to `'disk'`, which survives restarts). Don't drop
  it in a refactor; a test checks it.
- Only the nearest `CourtPhotoMaxCards` (6, `src/constants/courts.ts`)
  cards get a photo: the list is nearest first and `NearbyCourtsSection`
  passes `showPhoto={index < CourtPhotoMaxCards}`. Cards past it make no
  request and render as photo-less cards. Why: each photo is 2 Google
  calls (Place Details + Place Photo) against a 900/month cap per SKU
  (`PLACES_MONTHLY_CAPS`). A cold session with 50 courts in range would
  spend up to 100 calls and use up the cap in a few sessions; with 6 it's
  at most 12. Don't raise it without redoing that math.
- No photo while it loads, on any non-200 (404 `not_found`, 503
  `unavailable`, …), on a body that doesn't parse, or when the image fails
  to load (`onError`, Google doesn't say how long a `photoUri` lasts): the
  card is exactly the photo-less card.
- With a photo, the card shows it above the name with Google's required
  credits under it: "Photo: <author>" (`en.play.courts.photoCredit`, a
  link to the author's `uri` when there is one) and the "Google Maps"
  source label (`photoSource`), which Places policy requires for Places
  content shown outside a Google map. The photo block sits outside the
  card's pressable area so the credit links stay reachable for screen
  readers. Each link has an `accessibilityHint` (opens in the browser) and
  `CREDIT_HIT_SLOP` making its touch target 44pt (`BrandSizes.minTouch`)
  tall; the photo block's `zIndex` keeps that slop above the card's
  pressable area.
- Component tests that render the courts list mock `@/config/supabase` and
  render with `renderWithQueryClient` (`src/test-utils/query-client.tsx`).

### Dev-only demo data (Community, Health)

- `DevPreviews.demoData()` (`src/constants/dev-previews.ts`) is
  `__DEV__ && process.env.EXPO_PUBLIC_DEMO_DATA === '1'`: false in every
  production build, off by default in dev. Set `EXPO_PUBLIC_DEMO_DATA=1` in
  `.env.local` only for demo recordings (documented in `.env.example`).
- All sample data lives in `src/constants/demo-data.ts` (fictional people,
  group names borrowed from public seeded courts). Only hooks read it, and
  only behind the flag: `useCommunityGroups` / `useGroupChat` /
  `useDiscoverGroups` (`src/hooks/use-community.ts`; Discover filters it
  with `filterDiscoverGroups`, `src/utils/community-search.ts`) and
  `useHealthConnection` (`src/hooks/use-health-connection.ts`), where
  tapping Apple Health "connects" after `DemoHealthConnectMs`, shows the
  sample summary labeled as sample data (`SampleDataNote`), and offers
  Disconnect. In memory only: no HealthKit APIs, permissions or storage.
- With the flag off, the hooks return no groups/chat/results and Connect
  does nothing, exactly as before. Never return placeholder data for real
  users outside this flag. Tests toggle it with `withDemoDataFlag` from
  `src/test-utils/demo-flag.ts`.

## Testing

Jest via `jest-expo` with React Native Testing Library. `npm test` runs it;
`npm run typecheck` runs `tsc --noEmit`.

- Tests go in a `__tests__/` folder next to the code
  (`src/hooks/__tests__/use-foo.test.ts`). **Never under `app/`**: Expo
  Router turns every file there into a route. Jest only looks in `src/`.
- Test logic that matters (rating display, phone parsing, onboarding rules)
  and component behavior (what's on screen, what a tap does). Query by role
  or text the way a user would (`getByRole('button', { name })`), not by
  test IDs or styles. No snapshot tests.
- Mock at the boundary (Clerk hooks, the Supabase client, `fetch`), not the
  component under test.
- CSS imports resolve to `jest/style-mock.js`.
- A web test (`@jest-environment jsdom` with `react-native` mocked as
  `react-native-web`) sets `globalThis.fetch = jest.fn()` at the top.
  Expo's `fetch` global is lazy, and if nothing sets it, Jest's teardown
  loads it against the web mock and logs "Cannot log after tests are done"
  (#102).
- A test `QueryClient` sets `gcTime: Infinity` (with `retry: false`).
  Otherwise React Query starts a 5-minute garbage-collection timer for each
  unobserved query, and that timer keeps the Jest worker alive after the
  suite ends ("A worker process has failed to exit gracefully", #98).
  `scripts/agent/repro/98-jest-worker-leak.sh` fails if that warning comes back.
- Jest runs at most 2 workers (`maxWorkers` in `package.json`). Jest's
  default is one per core but one, and when several agents' gates run the
  suite at once that many workers make the machine swap. The first render
  in a test file then takes 5-20 s and tests time out or miss their
  `findBy`/`waitFor` window (#119). Two workers also run the suite faster
  on their own. `scripts/agent/repro/119-flaky-court-card-test.sh` fails if
  a test times out with eight runs at once.

## Auth

Auth is Clerk, not Supabase Auth. Supabase is configured as a third-party
auth consumer (Clerk issues the JWT, Supabase RLS verifies it) — Supabase is
still the database/Realtime layer, just not the identity provider. The
Supabase client here is initialized with the Clerk session token, not
Supabase's own session.

## Conventions

- Import shared types/schemas from `shared/`, never redefine them locally.
- Ratings are written only by the `match-results` edge function: confirming
  a result calls `confirmMatch` from the ratings module in
  `backend/supabase/functions/ratings/` (a module folder, not a deployed
  function), per `agent/skills/ratings-engine`. The app never writes
  ratings itself and never computes Glicko-2 client-side; it only displays
  the `rating_change` the function returns.
- OAuth tokens (WHOOP) and HealthKit data stay device-local or go through
  `backend/supabase/functions/whoop-oauth/`; never persist raw health credentials in
  `shared/` or client-visible tables.
