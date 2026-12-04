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
import {
  ATTEMPTS,
  attemptTimeout,
  clerkFapiRoute,
  fapiTracker,
  finalizeResult,
  redactToken,
} from './clerk-fapi-route.mjs';

// '+', '/' and '=' encode differently in a raw string, encodeURIComponent and
// URLSearchParams, so redaction has to catch every form.
const TOKEN = 'tok_SE+CR/ET=123';
const ENV_URL = 'https://x.clerk.accounts.dev/v1/environment?_clerk_js_version=5&_method=PATCH';
const ENV_JSON = () => ({ user_settings: { sign_up: { captcha_enabled: true } } });

// A stand-in for Playwright's Route. `outcomes` is what each route.fetch call
// does in turn:
//   'hang'   never answers, so it rejects once its timeout passes (as Playwright does)
//   'throw'  rejects with a non-Error value
//   number   answers with that status and a JSON body
//   { status, body: 'html' }  answers with a body that isn't JSON
// `gone: true` makes fulfill/abort/continue throw, as they do once the page
// has navigated away or the context has closed.
function fakeRoute(url, outcomes, { gone = false } = {}) {
  const calls = { fetch: [], fulfill: [], continue: [], abort: [] };
  let i = 0;
  const answer = (kind) => async (arg) => {
    calls[kind].push(arg);
    if (gone) throw new Error('route.fulfill: Target page, context or browser has been closed');
  };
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
      if (outcome === 'throw') return Promise.reject('socket hang up');
      const { status, body } = typeof outcome === 'number' ? { status: outcome, body: 'json' } : outcome;
      return {
        status: () => status,
        ok: () => status >= 200 && status < 300,
        json: async () => {
          if (body !== 'json') throw new SyntaxError("Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON");
          return ENV_JSON();
        },
      };
    },
    fulfill: answer('fulfill'),
    continue: answer('continue'),
    abort: answer('abort'),
  };
  return { route, calls };
}

// A reporter for a single step, as fapiTracker().reporter would return.
function recorder() {
  const log = { note: [], fail: [] };
  return { log, reporter: () => ({ note: (m) => log.note.push(m), fail: (m) => log.fail.push(m) }) };
}

test('a timed-out /v1/environment fetch is retried once with an explicit timeout', async () => {
  const { route, calls } = fakeRoute(ENV_URL, ['hang', 200]);
  const { log, reporter } = recorder();
  await clerkFapiRoute(TOKEN, reporter, { timeout: 50 })(route);
  assert.equal(calls.fetch.length, 2);
  assert.ok(calls.fetch.every((o) => o.timeout === 50), 'route.fetch gets the explicit timeout');
  assert.ok(calls.fetch.every((o) => new URL(o.url).searchParams.get('__clerk_testing_token') === TOKEN));
  assert.equal(calls.fulfill.length, 1);
  assert.equal(calls.fulfill[0].json.user_settings.sign_up.captcha_enabled, false);
  assert.equal(log.note.length, 1);
  assert.match(log.note[0], /\/v1\/environment retried once/);
  assert.match(log.note[0], /Timeout 50ms/);
  assert.equal(log.fail.length, 0);
});

test('two timeouts never reject the handler: the request is aborted and reported', async () => {
  const { route, calls } = fakeRoute(ENV_URL, ['hang', 'hang']);
  const { log, reporter } = recorder();
  await assert.doesNotReject(clerkFapiRoute(TOKEN, reporter, { timeout: 50 })(route));
  assert.equal(calls.fetch.length, 2);
  assert.equal(calls.abort.length, 1, 'the page gets a network error instead of hanging');
  assert.equal(calls.fulfill.length, 0);
  assert.equal(log.fail.length, 1);
  assert.match(log.fail[0], /\/v1\/environment failed after a retry/);
});

test('a 429 or 5xx from the Frontend API is retried once', async () => {
  const { route, calls } = fakeRoute(ENV_URL, [429, 200]);
  const { log, reporter } = recorder();
  await clerkFapiRoute(TOKEN, reporter, { timeout: 50 })(route);
  assert.equal(calls.fetch.length, 2);
  assert.equal(calls.fulfill[0].json.user_settings.sign_up.captcha_enabled, false);
  assert.match(log.note[0], /429/);

  const second = fakeRoute(ENV_URL, [503, 503]);
  const rec = recorder();
  await clerkFapiRoute(TOKEN, rec.reporter, { timeout: 50 })(second.route);
  assert.equal(second.calls.fetch.length, 2);
  assert.equal(second.calls.fulfill.length, 1, "Clerk's own error response reaches the page");
  assert.match(rec.log.fail[0], /503/);
});

test('other Frontend API calls are tagged with the token and passed through', async () => {
  const { route, calls } = fakeRoute('https://x.clerk.accounts.dev/v1/client/sign_ins', []);
  const { reporter } = recorder();
  await clerkFapiRoute(TOKEN, reporter, { timeout: 50 })(route);
  assert.equal(calls.fetch.length, 0);
  assert.equal(new URL(calls.continue[0].url).searchParams.get('__clerk_testing_token'), TOKEN);
});

// Review of #127, point 1: notes must land on the step that made the request.
test('a slow request files its notes under the step it started in, not the next one', async () => {
  const fapi = fapiTracker();
  const stepA = { name: 'A', status: 'pass', note: '' };
  const stepB = { name: 'B', status: 'pass', note: '' };
  fapi.begin(stepA);
  const { route } = fakeRoute(ENV_URL, ['hang', 'hang']);
  const pending = clerkFapiRoute(TOKEN, fapi.reporter, { timeout: 50 })(route);
  // Step A gives up first with its own generic timeout; step B starts.
  stepA.status = 'FAIL';
  stepA.note = 'locator.waitFor: Timeout 30000ms exceeded.';
  fapi.begin(stepB);
  stepB.note = 'fine';
  await pending;

  const a = finalizeResult(stepA);
  const b = finalizeResult(stepB);
  assert.equal(a.status, 'FAIL');
  assert.match(a.note, /^Clerk FAPI POST \/v1\/environment failed after a retry: .*; Clerk FAPI .* retried once .*; locator\.waitFor/);
  assert.deepEqual(b, { name: 'B', status: 'pass', note: 'fine' }, 'the next step is untouched');
  assert.ok(!('fapi' in a), 'tracker bookkeeping is not printed');
});

test('a Clerk failure after the retry turns a passing step into FAIL', async () => {
  const fapi = fapiTracker();
  const step = { name: 'A', status: 'pass', note: 'landed on onboarding' };
  fapi.begin(step);
  await clerkFapiRoute(TOKEN, fapi.reporter, { timeout: 50 })(fakeRoute(ENV_URL, [503, 503]).route);
  const out = finalizeResult(step);
  assert.equal(out.status, 'FAIL');
  assert.match(out.note, /HTTP 503; .*landed on onboarding$/);
});

test('requests cut off after the last step are reported outside any step', async () => {
  const fapi = fapiTracker();
  const step = { name: 'last', status: 'pass', note: '' };
  fapi.begin(step);
  fapi.end();
  await clerkFapiRoute(TOKEN, fapi.reporter, { timeout: 50 })(fakeRoute(ENV_URL, ['hang', 'hang']).route);
  assert.equal(finalizeResult(step).status, 'pass');
  assert.equal(fapi.outside.length, 2);
});

test('a request in flight when teardown starts reports outside any step, not on the last step', async () => {
  const fapi = fapiTracker();
  const step = { name: 'last', status: 'pass', note: 'ok' };
  fapi.begin(step);
  // The fetch starts during the step and is still pending when end() runs;
  // browser.close() then makes it reject (twice, with the retry).
  const { route } = fakeRoute(ENV_URL, []);
  let rejectFetch;
  route.fetch = () =>
    new Promise((_, reject) => {
      rejectFetch = reject;
    });
  const pending = clerkFapiRoute(TOKEN, fapi.reporter, { timeout: 50 })(route);
  await Promise.resolve();
  fapi.end();
  rejectFetch(new Error('route.fetch: Target page, context or browser has been closed'));
  await new Promise((r) => setTimeout(r, 0));
  rejectFetch(new Error('route.fetch: Target page, context or browser has been closed'));
  await pending;
  assert.deepEqual(finalizeResult(step), { name: 'last', status: 'pass', note: 'ok' });
  assert.equal(fapi.outside.length, 2);
  assert.match(fapi.outside[1], /failed after a retry: .*has been closed/);
});

test('both attempts fit inside one step wait, so the note lands before the step ends', () => {
  const T = 30000; // auth-smoke.mjs's step wait
  assert.ok(attemptTimeout(T) > 0);
  assert.ok(attemptTimeout(T) * ATTEMPTS < T, `${ATTEMPTS} × ${attemptTimeout(T)} ms must be under ${T} ms`);
});

// Review of #127, point 2: the handler must not reject on any path.
test('a 4xx with a non-JSON body is passed through without parsing', async () => {
  const { route, calls } = fakeRoute(ENV_URL, [{ status: 403, body: 'html' }]);
  const { log, reporter } = recorder();
  await assert.doesNotReject(clerkFapiRoute(TOKEN, reporter, { timeout: 50 })(route));
  assert.equal(calls.fetch.length, 1, 'a 4xx is not retried');
  assert.equal(calls.fulfill.length, 1);
  assert.equal(calls.fulfill[0].json, undefined, 'the response goes through unedited');
  assert.equal(log.fail.length, 0);
});

test('a 200 with an unreadable body is reported and passed through', async () => {
  const { route, calls } = fakeRoute(ENV_URL, [{ status: 200, body: 'empty' }]);
  const { log, reporter } = recorder();
  await assert.doesNotReject(clerkFapiRoute(TOKEN, reporter, { timeout: 50 })(route));
  assert.equal(calls.fulfill.length, 1);
  assert.equal(calls.fulfill[0].json, undefined);
  assert.match(log.fail[0], /unreadable body/);
});

test('fulfill, abort and continue throwing (page gone) never reject the handler', async () => {
  const cases = [
    [ENV_URL, [200]], // fulfill
    [ENV_URL, ['hang', 'hang']], // abort
    ['https://x.clerk.accounts.dev/v1/client', []], // continue
  ];
  for (const [url, outcomes] of cases) {
    const { route } = fakeRoute(url, outcomes, { gone: true });
    const { log, reporter } = recorder();
    await assert.doesNotReject(clerkFapiRoute(TOKEN, reporter, { timeout: 50 })(route));
    assert.ok(log.note.some((m) => /could not be answered/.test(m)), JSON.stringify(log));
  }
});

test('a non-Error rejection from route.fetch never rejects the handler', async () => {
  const { route, calls } = fakeRoute(ENV_URL, ['throw', 'throw']);
  const { log, reporter } = recorder();
  await assert.doesNotReject(clerkFapiRoute(TOKEN, reporter, { timeout: 50 })(route));
  assert.equal(calls.abort.length, 1);
  assert.match(log.fail[0], /socket hang up/);
});

// Review of #127, point 3: the token is in the URL, URL-encoded.
test('notes never carry the testing token, raw or encoded', async () => {
  const url = new URL(ENV_URL);
  url.searchParams.set('__clerk_testing_token', TOKEN);
  const encodedUrl = url.toString();
  assert.ok(!encodedUrl.includes(TOKEN), 'the fixture URL carries the token encoded');
  const leaks = [TOKEN, encodeURIComponent(TOKEN), new URLSearchParams({ t: TOKEN }).toString().slice(2)];

  // An error whose first line (the part kept in notes) carries the URL.
  const { route } = fakeRoute(ENV_URL, []);
  route.fetch = async () => {
    throw new Error(`route.fetch: getaddrinfo ENOTFOUND for ${encodedUrl} (token ${TOKEN}, ${encodeURIComponent(TOKEN)})`);
  };
  const { log, reporter } = recorder();
  await clerkFapiRoute(TOKEN, reporter, { timeout: 50 })(route);
  const notes = [...log.note, ...log.fail];
  assert.equal(notes.length, 2);
  for (const note of notes) {
    assert.match(note, /ENOTFOUND/, 'the note keeps the error');
    for (const leak of leaks) assert.ok(!note.includes(leak), `"${note}" contains ${leak}`);
  }
  assert.equal(redactToken(`x ${encodedUrl}`, TOKEN).includes('REDACTED'), true);
});
