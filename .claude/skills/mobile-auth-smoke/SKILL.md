---
name: mobile-auth-smoke
description: Launch the mobile app as an Expo web build and smoke test its Clerk auth flows end to end in headless Chromium — sign-in/sign-up/forgot-password navigation, email + password and phone (SMS code) sign-up and sign-in, password reset, and the Google OAuth button. Use when asked to run, smoke test, or verify the mobile app's login/sign-up flows, or after changing anything under mobile/app/(auth), mobile/src/components/auth, or the auth hooks.
---

# mobile-auth-smoke

Runs `mobile/` on web (`expo start --web`) and drives it with Playwright via
`auth-smoke.mjs` in this directory. Reports pass / FAIL / skip per step,
saves a screenshot per step, and exits non-zero on any FAIL.

**Look at the screenshots** for anything that fails — the on-screen error is
in the step's note, but a blank or half-rendered screen is only visible in
the PNG.

## 1. Pick the code to test

Test a clean checkout of the branch under test, not a working tree with
unrelated edits. A worktree is easiest; reuse the main checkout's
`node_modules` if `mobile/package.json` matches, otherwise `npm ci`:

```bash
REPO=/Users/quan/myRating
RUN=$(mktemp -d)/run                        # or the session scratchpad
git -C $REPO fetch -q origin
git -C $REPO worktree add -q --detach $RUN origin/main   # or the PR branch
diff -q <(git -C $REPO show origin/main:mobile/package.json) $REPO/mobile/package.json \
  && ln -s $REPO/mobile/node_modules $RUN/mobile/node_modules \
  || (cd $RUN/mobile && npm ci)
cp $REPO/mobile/.env.local $RUN/mobile/      # EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY
```

## 2. Start the web build

Run in the background; it keeps serving until killed:

```bash
cd $RUN/mobile && CI=1 BROWSER=none npx expo start --web --port 8099 > $RUN/../expo.log 2>&1
```

Wait for it (no `timeout` on macOS — loop):

```bash
for i in $(seq 1 60); do curl -sf -o /dev/null http://localhost:8099 && echo up && break; sleep 2; done
```

First page load bundles the app (~15 s); the script waits up to 2 min.

## 3. Install the driver (once per machine)

Keep Playwright out of the repo:

```bash
DRIVER=$(mktemp -d)/driver && mkdir -p $DRIVER && cd $DRIVER
npm init -y >/dev/null && npm i -s playwright@1 && npx playwright install chromium
```

## 4. Run

The script imports `playwright`, so run a copy from the driver directory:

```bash
cp /Users/quan/myRating/.claude/skills/mobile-auth-smoke/{auth-smoke,phone-taken,clerk-fapi-route}.mjs $DRIVER/
mkdir -p $DRIVER/shots && cd $DRIVER && node auth-smoke.mjs $DRIVER/shots
```

Run it in the background for long runs and read the JSON when it finishes —
a foreground run can be cut off mid-way.

### Account flows need the dev Clerk secret key

Without `CLERK_SECRET_KEY` the script runs the 13 no-account checks and marks
the 7 account flows `skip`. The key does two jobs:

- **Bot protection.** Sign-up is behind a Cloudflare "Verify you are human"
  widget that headless Chromium can't pass. The script mints a
  [testing token](https://clerk.com/docs/testing/overview), adds it to every
  Frontend API request (as `@clerk/testing` does), and sets
  `captcha_enabled: false` in the intercepted `/v1/environment` response. The
  token alone isn't enough: clerk-js still renders the Turnstile widget and
  waits on it.
- **Onboarding.** Onboarding is required (no "Skip for now"), so every new
  test account lands on step 1. The script marks it onboarded through the
  Backend API instead of filling in the steps (see Gotchas).

Read the key from the untracked backend env file at run time, without
echoing it:

```bash
CLERK_SECRET_KEY=$(grep '^CLERK_SECRET_KEY=' /Users/quan/myRating/backend/.env.local | cut -d= -f2- | tr -d "\"'") \
  node auth-smoke.mjs $DRIVER/shots
```

Never commit the key or paste it into chat. It must be the **dev** instance
key (`sk_test_…`) that matches `EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY`. The script
refuses to start with any other key, refuses account flows when the app's
publishable key isn't `pk_test_…`, and only writes metadata for users whose
every identifier is a Clerk test email or phone (below). Testing-token values
are redacted from the reported console errors.

Test credentials (dev instances only — nothing is actually sent):
- email: any `…+clerk_test@example.com`, code `424242`
- phone: `+1 555-555-0100` … `0199`, code `424242`. These are shared across
  runs, so phone sign-up retries numbers until one is free.

## 5. Stop

```bash
lsof -ti:8099 -sTCP:LISTEN | xargs kill
git -C /Users/quan/myRating worktree remove --force $RUN
```

## What it covers

No account needed: where a signed-out visit lands (the public "Courts near
you" screen on current builds, detected by its "Find a court. Get rated."
tagline; sign-up or sign-in on builds before #70, noted as such). On the
courts screen it waits for the nearby list (or its "No courts nearby" empty
state) at a mocked location, then checks that "Sign up" opens sign-up,
sign-up's "Browse courts near you" returns, and "Log in" opens sign-in. It
also checks that signed-out `/play` and `/match/found` redirect to sign-up.
Then:
sign-in ↔ sign-up ↔ forgot-password links (including the
`dismissTo` back links), sign-up phone/email toggle and phone formatting,
log-in disabled until filled, unknown email/phone/reset errors, phone
identifier hiding the password field ("Text me a code"), Google button
opening `accounts.google.com`, and the `/sso-callback` page Google returns to
(showing "Finishing Google sign-in", not "Unmatched Route").

With the key: email sign-up → verify → onboarding step 1 → marked onboarded
→ home (the note says "via onboarding step 1 (marked onboarded via Clerk
API)"); wrong password; email + password sign-in, which goes straight home and
then screenshots Home and opens the Play, Health and Community tabs. Each tab
is opened by its tab-bar link (`a[href="/play"]` etc.); the step waits for the
URL and for the page to settle and checks nothing on the screen itself, so it
keeps working as real screens replace the placeholders. Screenshots:
(`NN-home.png`, `NN-tab-play.png`, `NN-tab-health.png`,
`NN-tab-community.png`, numbered like that step; builds before the tabs
existed note "pre-#13 build" instead); the Home queue card against the
hosted `matchmaking` function ("queue: Find a match reaches matchmaking",
`NN-queue.png`, `NN-match-found.png`, `NN-match-on.png`,
`NN-match-confirmed.png`): Find a match → searching → Match Found against
the Demo Tester (`DEMO_BOT_ENABLED` on hosted, ~5 s) → Accept → "You're on!"
→ report 11–7, 11–9 with the panel's −/+ steppers and "+ Game" tab against
the hosted `match-results` function → the Demo Tester confirms (~3 s, on a
poll) → "Result confirmed" with the rating change (the note shows it) →
Done, back to an idle card.
The account's `public.users` row comes from the clerk-webhook, so the
function accepts it even though onboarding was only marked done; where
there's no row, the function answers `profile_required` and the step
passes on the card's "Finish setting up your profile" copy (the note says
so); `/sso-callback` with an unfinished
account (onboarding metadata cleared first) going to onboarding; phone sign-up
with no password (same onboarding handling); phone sign-in with a wrong then
correct code; forgot-password reset and sign-in with the new password.

Not covered (needs a device/simulator or real accounts): completing Google
OAuth, the native iOS/Android paths (`useSSO` browser warm-up, SF/Material
symbols), real SMS delivery, the "keep me logged in" checkbox (not wired).

## Gotchas

- **Hidden stack screens.** Expo Router on web keeps earlier screens mounted
  but hidden; a plain `getByPlaceholder(...).first()` matches the hidden one
  and times out. Every locator in the script filters `{ visible: true }` —
  keep that when adding steps.
- **Steps start fresh.** Each step reloads `/`, gets past onboarding and
  signs out if needed, then goes to sign-in (via the "Log in" link when `/`
  lands on the courts screen or sign-up), so one failure doesn't cascade.
- **Mocked location.** The browser context grants geolocation at a public
  anchor, Columbia Local Park in Burtonsville, MD (39.1022, -76.9441), so the courts screen never waits on a
  permission prompt. The list reads the `nearby_courts` RPC with the anon key
  at `EXPO_PUBLIC_SUPABASE_URL`; with no active courts within 25 km there it
  shows the empty state, which still passes (the note says which). If the
  RPC fails, the screen shows "Couldn't load courts" and the landing step
  fails.
- **Onboarding is marked done, not filled in.** The app treats onboarding as
  done when Clerk `publicMetadata.onboardingCompletedAt` is set
  (`useOnboarding()`, keys in `mobile/src/constants/profile.ts`). Normally the
  `player-profile` edge function sets it (and `profileCompletedAt`), but that
  may not be deployed where `EXPO_PUBLIC_SUPABASE_URL` points. So on
  onboarding step 1 the script `PATCH`es `/v1/users/{id}/metadata` with both
  keys, calls `window.Clerk.user.reload()`, and reloads `/`. No Supabase row
  is created, so Home shows the rating as unavailable/calibrating. If those
  keys are renamed, update `ONBOARDING_KEYS` in the script. Test the
  Continue path against a local stack (`supabase functions serve
  player-profile`) separately.
- **Home is the dashboard**, detected by its header's "Account options"
  button, which renders before the rating loads ("Recent matches" only shows
  once there are matches; older builds: the template's "Sign out" row).
  Sign-out sits behind that options menu (a browser `confirm` on web), so the
  script signs out with `window.Clerk.signOut()` instead of the UI.
- **A Supabase 401 in `consoleErrors`** is the dashboard's rating fetch:
  the Supabase project isn't accepting Clerk session tokens (Clerk
  third-party auth not enabled there). Home still renders, with the rating
  as "—" and "Couldn't load your rating". It's reported, not filtered, so it
  disappears once the integration is on.
- **Port 8099 may be taken** by another session's Expo server; `expo start`
  then exits in CI mode, and a curl check passes against the *other* server.
  Check `lsof -iTCP:8099 -sTCP:LISTEN` and use a free port with `BASE_URL`.
- **Selectors are UI strings** from `mobile/src/i18n/en.ts` (placeholders,
  button labels). If you change copy there, update `PH` / the regexes.
- **Expected console noise** is filtered: Clerk 422s for the "not found"
  checks, the Google popup's Cross-Origin-Opener-Policy warning.
- **Server exit 144** means the Expo process was killed; restart step 2.
  A run against a dead server fails every step with `page.goto` errors.
- **Slow Clerk Frontend API (#121).** The dev instance sometimes stalls or
  rate-limits `/v1/environment` (often the `POST ...&_method=PATCH` after
  several sign-ups), which used to crash the run with `route.fetch: Timeout
  30000ms exceeded` or leave `/sso-callback` stuck on "Finishing Google
  sign-in…" with a `ClerkRuntimeError` toast ("landed on null"). The route
  handler (`clerk-fapi-route.mjs`) now fetches it with an explicit
  per-attempt timeout, `(T − 2 s) / 2` = 14 s, so the first try and one
  retry (on a timeout, network error, 429 or 5xx) both finish inside one
  30 s step wait. The note says "Clerk FAPI … retried once after: …". If the
  retry fails too, the request is aborted, the step is marked FAIL with
  "Clerk FAPI … failed after a retry: …" leading its note, and the run
  continues. Notes go to the step that was running when the request
  started, even if they arrive after it ended. Once the last step is done,
  any later note (such as a request from that step that `browser.close()`
  cut off) is listed under `clerkFapiOutsideSteps` in the JSON instead, and
  never marks a step FAIL. The handler
  never rejects: a non-JSON or 4xx body is passed to the page unedited, and
  a route the page abandoned (navigated away, context closed) is only noted.
  A FAIL with a Clerk FAPI note is Clerk, not the app: rerun before blaming
  the PR.
  `node --test .claude/skills/mobile-auth-smoke/fapi-route.test.mjs` covers
  the handler with a stubbed route.
