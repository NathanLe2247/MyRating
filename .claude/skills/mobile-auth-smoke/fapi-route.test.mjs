// node --test .claude/skills/mobile-auth-smoke/fapi-route.test.mjs
//
// #121: the smoke's Clerk Frontend API route handler called route.fetch with
// Playwright's default 30 s timeout and no retry. A slow /v1/environment
// request made route.fetch reject inside the handler, which crashed the whole
// run (unhandled rejection) or left the request hanging so the page stuck on
// "Finishing Google sign-in…". These tests drive the handler with a stubbed
// Playwright Route, so no browser or live Clerk is needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { clerkFapiRoute } from './clerk-fapi-route.mjs';

const TOKEN = 'tok_SECRET123';
const ENV_URL = 'https://x.clerk.accounts.dev/v1/environment?_clerk_js_version=5&_method=PATCH';

// A stand-in for Playwright's Route. `outcomes` is what each route.fetch call
// does in turn: 'hang' never answers (so it rejects once its timeout passes,
// like Playwright), a number answers with that status.
function fakeRoute(url, outcomes) {
  const calls = { fetch: [], fulfill: [], continue: [], abort: [] };
  let i = 0;
  const route = {
    request: () => ({ url: () => url, method: () => 'POST' }),
    async fetch(opts = {}) {
      calls.fetch.push(opts);
      const outcome = outcomes[i++];
      if (outcome === 'hang') {
        const ms = opts.timeout ?? 30000;
        await new Promise((r) => setTimeout(r, ms));
        throw new Error(`route.fetch: Timeout ${ms}ms exceeded.\nCall log:\n  - → POST ${opts.url}`);
      }
      const body = { user_settings: { sign_up: { captcha_enabled: true } } };
      return { status: () => outcome, ok: () => outcome < 400, json: async () => body };
    },
    async fulfill(opts) {
      calls.fulfill.push(opts);
    },
    async continue(opts) {
      calls.continue.push(opts);
    },
    async abort(code) {
      calls.abort.push(code);
    },
  };
  return { route, calls };
}

function recorder() {
  const log = { retry: [], fail: [] };
  return { log, report: { retry: (m) => log.retry.push(m), fail: (m) => log.fail.push(m) } };
}

test('a timed-out /v1/environment fetch is retried once with an explicit timeout', async () => {
  const { route, calls } = fakeRoute(ENV_URL, ['hang', 200]);
  const { log, report } = recorder();
  await clerkFapiRoute(TOKEN, report, { timeout: 50 })(route);
  assert.equal(calls.fetch.length, 2);
  assert.ok(calls.fetch.every((o) => o.timeout === 50), 'route.fetch gets the explicit timeout');
  assert.ok(calls.fetch.every((o) => new URL(o.url).searchParams.get('__clerk_testing_token') === TOKEN));
  assert.equal(calls.fulfill.length, 1);
  assert.equal(calls.fulfill[0].json.user_settings.sign_up.captcha_enabled, false);
  assert.equal(log.retry.length, 1);
  assert.match(log.retry[0], /\/v1\/environment/);
  assert.match(log.retry[0], /Timeout 50ms/);
  assert.equal(log.fail.length, 0);
});

test('two timeouts never reject the handler: the request is aborted and reported', async () => {
  const { route, calls } = fakeRoute(ENV_URL, ['hang', 'hang']);
  const { log, report } = recorder();
  await assert.doesNotReject(clerkFapiRoute(TOKEN, report, { timeout: 50 })(route));
  assert.equal(calls.fetch.length, 2);
  assert.equal(calls.abort.length, 1, 'the page gets a network error instead of hanging');
  assert.equal(calls.fulfill.length, 0);
  assert.equal(log.fail.length, 1);
  assert.match(log.fail[0], /\/v1\/environment/);
});

test('a 429 or 5xx from the Frontend API is retried once', async () => {
  const { route, calls } = fakeRoute(ENV_URL, [429, 200]);
  const { log, report } = recorder();
  await clerkFapiRoute(TOKEN, report, { timeout: 50 })(route);
  assert.equal(calls.fetch.length, 2);
  assert.equal(calls.fulfill[0].json.user_settings.sign_up.captcha_enabled, false);
  assert.match(log.retry[0], /429/);

  const second = fakeRoute(ENV_URL, [503, 503]);
  const rec = recorder();
  await clerkFapiRoute(TOKEN, rec.report, { timeout: 50 })(second.route);
  assert.equal(second.calls.fetch.length, 2);
  assert.equal(second.calls.fulfill.length, 1, "Clerk's own error response reaches the page");
  assert.match(rec.log.fail[0], /503/);
});

test('notes never carry the testing token', async () => {
  const { route } = fakeRoute(ENV_URL, ['hang', 'hang']);
  const { log, report } = recorder();
  await clerkFapiRoute(TOKEN, report, { timeout: 50 })(route);
  for (const note of [...log.retry, ...log.fail]) assert.ok(!note.includes(TOKEN), note);
});

test('other Frontend API calls are tagged with the token and passed through', async () => {
  const { route, calls } = fakeRoute('https://x.clerk.accounts.dev/v1/client/sign_ins', []);
  const { report } = recorder();
  await clerkFapiRoute(TOKEN, report)(route);
  assert.equal(calls.fetch.length, 0);
  assert.equal(new URL(calls.continue[0].url).searchParams.get('__clerk_testing_token'), TOKEN);
});
