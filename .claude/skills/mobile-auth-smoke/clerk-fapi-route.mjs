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
// one retry on a timeout, network error, 429 or 5xx. A failed fetch never
// rejects the handler: a rejection inside a route handler is unhandled and
// crashes the run, and leaves the page's request hanging. Instead it calls report.retry(note) /
// report.fail(note), and on a final failure aborts the request (or passes
// Clerk's error response through) so the page fails fast.
export const FAPI_TIMEOUT_MS = 45000;
const ATTEMPTS = 2;

const transient = (status) => status === 429 || status >= 500;

export function clerkFapiRoute(testingToken, report, { timeout = FAPI_TIMEOUT_MS } = {}) {
  // Playwright errors carry a call log with the request URL, which has the token.
  const clean = (msg) => msg.split('\n')[0].replaceAll(testingToken, 'REDACTED');
  return async (route) => {
    const url = new URL(route.request().url());
    url.searchParams.set('__clerk_testing_token', testingToken);
    if (!url.pathname.endsWith('/v1/environment')) return route.continue({ url: url.toString() });
    const what = `Clerk FAPI ${route.request().method()} ${url.pathname}`;
    let response = null;
    let problem = '';
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      try {
        response = await route.fetch({ url: url.toString(), timeout });
        if (!transient(response.status())) break;
        problem = `HTTP ${response.status()}`;
      } catch (e) {
        response = null;
        problem = clean(e.message);
      }
      if (attempt < ATTEMPTS) report.retry(`${what} retried once after: ${problem}`);
    }
    if (!response) {
      report.fail(`${what} failed after a retry: ${problem}`);
      return route.abort('failed');
    }
    if (transient(response.status())) {
      report.fail(`${what} failed after a retry: ${problem}`);
      return route.fulfill({ response });
    }
    const json = await response.json();
    if (json.user_settings?.sign_up) json.user_settings.sign_up.captcha_enabled = false;
    await route.fulfill({ response, json });
  };
}
