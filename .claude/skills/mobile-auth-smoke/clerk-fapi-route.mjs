// Playwright route handler for the Clerk Frontend API (*.clerk.accounts.dev/v1/).
//
// Same mechanism as @clerk/testing: tag every Frontend API call with the
// testing token so the dev instance skips bot protection. Also switch the
// captcha off in the /v1/environment payload — the token alone doesn't stop
// clerk-js from rendering the Turnstile widget and waiting on it.
//
// /v1/environment is fetched from Node (route.fetch) so the payload can be
// edited. The dev instance is sometimes slow or rate-limited after the
// earlier steps' sign-ups (#121), so that fetch gets an explicit timeout and
// one retry on a timeout, network error, 429 or 5xx.
//
// The handler never rejects. A rejection inside a route handler is unhandled:
// it crashes the run and leaves the page's request hanging. Problems are
// reported instead, as report.note(msg) (a retry, or a route the page
// abandoned) or report.fail(msg) (Clerk still failing after the retry). On a
// final failure the request is aborted, or Clerk's error response is passed
// through, so the page fails fast.
export const ATTEMPTS = 2;
const SAFETY_MS = 2000;

// Per-attempt timeout so every attempt finishes inside a step wait of
// `budgetMs`, and the step's result gets the note before the step gives up.
export const attemptTimeout = (budgetMs) => Math.floor((budgetMs - SAFETY_MS) / ATTEMPTS);

const transient = (status) => status === 429 || status >= 500;

// Removes the testing token from a message, raw or URL-encoded.
export function redactToken(msg, token) {
  let out = msg.replace(/(__clerk_testing_token=)[^&\s"')]+/g, '$1REDACTED');
  const forms = new Set([token, encodeURIComponent(token), new URLSearchParams({ t: token }).toString().slice(2)]);
  for (const form of forms) out = out.replaceAll(form, 'REDACTED');
  return out;
}

// `reporter()` is called when a request starts and returns { note, fail } for
// the step running at that moment, so a slow request's notes land on the step
// that made it, even if that step has already ended.
export function clerkFapiRoute(testingToken, reporter, { timeout }) {
  const clean = (e) => redactToken(String(e?.message ?? e).split('\n')[0], testingToken);
  return async (route) => {
    const report = reporter();
    const url = new URL(route.request().url());
    url.searchParams.set('__clerk_testing_token', testingToken);
    const what = `Clerk FAPI ${route.request().method()} ${url.pathname}`;
    // The page may have navigated away or closed while the fetch ran; then
    // answering the route throws. Nothing is waiting on it any more: note it.
    const answer = async (how) => {
      try {
        await how();
      } catch (e) {
        report.note(`${what} could not be answered (page gone?): ${clean(e)}`);
      }
    };
    if (!url.pathname.endsWith('/v1/environment')) return answer(() => route.continue({ url: url.toString() }));

    let response = null;
    let problem = '';
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      try {
        response = await route.fetch({ url: url.toString(), timeout });
        if (!transient(response.status())) break;
        problem = `HTTP ${response.status()}`;
      } catch (e) {
        response = null;
        problem = clean(e);
      }
      if (attempt < ATTEMPTS) report.note(`${what} retried once after: ${problem}`);
    }
    if (!response) {
      report.fail(`${what} failed after a retry: ${problem}`);
      return answer(() => route.abort('failed'));
    }
    if (transient(response.status())) {
      report.fail(`${what} failed after a retry: ${problem}`);
      return answer(() => route.fulfill({ response }));
    }
    // A non-OK, non-transient answer (a 4xx, maybe an HTML page from
    // Cloudflare) goes to the page as it is; clerk-js reports it.
    if (!response.ok()) return answer(() => route.fulfill({ response }));
    let json;
    try {
      json = await response.json();
    } catch (e) {
      report.fail(`${what} answered ${response.status()} with an unreadable body: ${clean(e)}`);
      return answer(() => route.fulfill({ response }));
    }
    if (json.user_settings?.sign_up) json.user_settings.sign_up.captcha_enabled = false;
    return answer(() => route.fulfill({ response, json }));
  };
}

// Files reporter notes under the smoke step that was running when each
// request started. begin(result) at the start of each step; end() before
// teardown. Once end() has run, every note goes to `outside` (printed, never
// a step FAIL), including notes from requests that started during a step and
// were then cut off by teardown.
export function fapiTracker() {
  let current = null;
  let ended = false;
  const outside = [];
  return {
    outside,
    begin(result) {
      result.fapi = { notes: [], failures: [] };
      current = result;
    },
    end() {
      ended = true;
      current = null;
    },
    reporter() {
      const sink = current?.fapi;
      const to = (list) => (ended || !sink ? outside : sink[list]);
      return {
        note: (msg) => to('notes').push(msg),
        fail: (msg) => to('failures').push(msg),
      };
    },
  };
}

// A step's printed result: a Clerk failure after the retry makes it FAIL and
// leads the note (it's the likely cause of whatever the step saw); retries
// follow.
export function finalizeResult({ fapi, ...result }) {
  if (!fapi) return result;
  const note = [...fapi.failures, ...fapi.notes, result.note].filter(Boolean).join('; ');
  return { ...result, status: fapi.failures.length ? 'FAIL' : result.status, note };
}
