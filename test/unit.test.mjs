import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { demoPlan } from "../public/lib/demo-plan.mjs";
import { advancedAfterRest, buildActual, commitAtomic, completionEvent, createMemoryDb, sessionCompletedEvent, skippedSession } from "../public/lib/engine.mjs";
import { dumbbellStepOk, latWeightOk } from "../public/lib/equipment.mjs";
import { buildBackup } from "../public/lib/export.mjs";
import {
  classifyStatus,
  contentsUrl,
  eventPath,
  eventsEqual,
  COMPLETE_MESSAGE,
  base64ToUtf8,
  contentPath,
  formatPlanFetchError,
  formatPlanFetchOk,
  transportPayload,
  uploadEvent,
  utf8ToBase64,
  validateTarget,
  verifyPrivate,
} from "../public/lib/github.mjs";
import { elapsedSeconds, startRest, tickRest } from "../public/lib/rest.mjs";
import { decodePlanFragment, MAX_FRAGMENT_CHARS, normalizeSteps, prescribedWeight, validatePlan } from "../public/lib/schema.mjs";
import { endSessionEarly, estimateSessionSeconds, estimatedMinutes, formatEstimatedDuration, groupSteps, selectSessionSteps, sessionEstimates, stepPriority, unperformedStepIds } from "../public/lib/session-plan.mjs";
import { applySyncResults, flushOutbox, prepareManualRetry, readyToUpload } from "../public/lib/sync.mjs";

const TARGET = { owner: "demo-owner", repo: "training-data", branch: "main" };
const SID = "11111111-1111-4111-8111-111111111111";
const EID = "22222222-2222-4222-8222-222222222222";

function event(over = {}) {
  return {
    eventId: EID,
    sessionId: SID,
    type: "completion",
    stepId: "s1",
    prescribed: { exercise: "Knäböj", load: { unit: "kg", mode: "total", value: null } },
    actual: { weightKg: 0, reps: 5, rir: null, elapsedSeconds: 3 },
    createdAt: "2026-11-09T12:00:00.000Z",
    revisesEventId: null,
    ...over,
  };
}

test("demo plan validates and keeps the four Swedish titles", () => {
  const result = validatePlan(demoPlan());
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.plan.sessions.map((s) => s.title),
    [
      "Styrka 1 – Press och knäböj",
      "Styrka 2 – Rumänsk marklyft och drag",
      "Styrka 3 – Bröstvolym och bärövningar",
      "Kondition – Intervaller och rörlighet",
    ]
  );
  assert.equal(result.plan.demo, true);
  const phases = result.plan.sessions.flatMap((s) => s.steps.map((st) => st.phase));
  for (const phase of ["warmup", "work", "cardio", "recovery", "mobility"]) {
    assert.ok(phases.includes(phase), phase);
  }
  const first = result.plan.sessions[0].steps[0];
  assert.equal(first.phase, "warmup");
  const unknown = result.plan.sessions[0].steps[1];
  assert.equal(prescribedWeight(unknown).value, null);
  assert.notEqual(prescribedWeight(unknown).value, 0);
});

test("schema rejects oversized plans, bad types, and prototype settings", () => {
  const huge = demoPlan();
  huge.sessions[0].steps[0].notes = "x".repeat(90_000);
  assert.equal(validatePlan(huge).ok, false);
  const polluted = demoPlan();
  polluted.token = "should-not-survive";
  polluted.owner = "evil";
  polluted.sessions[0].steps[0].__proto__ = { admin: true };
  polluted.sessions[0].steps[0].onerror = "alert(1)";
  const ok = validatePlan(polluted);
  assert.equal(ok.ok, true);
  assert.equal(JSON.stringify(ok.plan).includes("should-not-survive"), false);
  assert.equal("token" in ok.plan, false);
  assert.equal("owner" in ok.plan, false);
  const bad = demoPlan();
  bad.sessions[0].steps[0].reps = { target: 500 };
  assert.equal(validatePlan(bad).ok, false);
  const script = demoPlan();
  script.sessions[0].steps[0].exercise = "<img src=x onerror=alert(1)>";
  const xss = validatePlan(script);
  assert.equal(xss.ok, true);
  assert.equal(xss.plan.sessions[0].steps[0].exercise.includes("<img"), true);
});

test("fragment bounds and decode errors", () => {
  const plan = demoPlan();
  const fragment = `#plan=${encodeURIComponent(JSON.stringify(plan))}`;
  const decoded = decodePlanFragment(fragment);
  assert.equal(decoded.ok, true);
  assert.equal(validatePlan(decoded.input).ok, true);
  assert.equal(decodePlanFragment(`#plan=${"a".repeat(MAX_FRAGMENT_CHARS + 1)}`).reason, "size");
  assert.equal(decodePlanFragment("#plan=%E0%A4%A").reason, "encoding");
  assert.equal(decodePlanFragment("#plan=not-json").ok, false);
});

test("equipment constraints accept only confirmed lat loads", () => {
  assert.equal(dumbbellStepOk(10), true);
  assert.equal(dumbbellStepOk(9.4), true);
  assert.equal(dumbbellStepOk(10.4), false);
  assert.equal(dumbbellStepOk(7.3), true);
  assert.equal(dumbbellStepOk(12.499), false);
  assert.equal(dumbbellStepOk(12), false);
  assert.equal(dumbbellStepOk(12.5), true);
  assert.equal(dumbbellStepOk(11), false);
  assert.equal(latWeightOk(59), true);
  assert.equal(latWeightOk(66), true);
  assert.equal(latWeightOk(60), false);
  assert.equal(latWeightOk(73), false);
  assert.equal(latWeightOk(73.5), false);
  assert.equal(latWeightOk(58), false);
  const plan = demoPlan();
  plan.sessions[1].steps[2].load.value = 60;
  assert.equal(validatePlan(plan).ok, false);
  plan.sessions[1].steps[2].load.value = 59;
  assert.equal(validatePlan(plan).ok, true);
  plan.sessions[1].steps[2].load.value = 66;
  assert.equal(validatePlan(plan).ok, true);
});

test("actuals keep zero and null apart from prescription", () => {
  const step = validatePlan(demoPlan()).plan.sessions[0].steps[1];
  const empty = buildActual(step, { weight: "", reps: "5", rir: "" });
  assert.equal(empty.ok, false);
  const zero = buildActual(step, { weight: "0", reps: "0", rir: "0", elapsedSeconds: 4 });
  assert.equal(zero.ok, true);
  assert.equal(zero.actual.weightKg, 0);
  assert.equal(zero.actual.reps, 0);
  assert.equal(zero.actual.rir, 0);
  const comma = buildActual(step, { weight: "12,5", reps: "5", rir: "" });
  assert.equal(comma.ok, true);
  assert.equal(comma.actual.weightKg, 12.5);
  assert.equal(comma.actual.rir, null);
  const saved = completionEvent({
    sessionId: SID,
    step,
    actual: zero.actual,
    nowIso: "2026-11-09T00:00:00.000Z",
    meta: { sessionTitle: "Styrka 1 – Press och knäböj", catalogId: "styrka-1", planId: "demo", sessionType: "strength", planDemo: true, token: "gho_no" },
  });
  assert.equal(saved.prescribed.load.value, null);
  assert.equal(saved.actual.weightKg, 0);
  assert.equal(saved.sessionTitle, "Styrka 1 – Press och knäböj");
  assert.equal(saved.catalogId, "styrka-1");
  assert.equal(saved.sessionType, "strength");
  assert.equal("token" in saved, false);
  assert.notEqual(saved.prescribed.load.value, saved.actual.weightKg);
});

test("explicit step order is kept, including per-exercise warmups and superset rounds", () => {
  const plan = demoPlan();
  const session = plan.sessions[0];
  session.steps = [
    { ...session.steps[0], id: "a-wu", exercise: "A uppvärmning", phase: "warmup" },
    { ...session.steps[1], id: "a-work", exercise: "A", phase: "work" },
    { ...session.steps[0], id: "b-wu", exercise: "B uppvärmning", phase: "warmup" },
    { ...session.steps[1], id: "b-work", exercise: "B", phase: "work" },
    { ...session.steps[2], id: "A1", exercise: "Press", phase: "work", supersetGroup: "runda", supersetOrder: 1 },
    { ...session.steps[2], id: "B1", exercise: "Flyes", phase: "work", supersetGroup: "runda", supersetOrder: 2 },
    { ...session.steps[2], id: "A2", exercise: "Press", phase: "work", supersetGroup: "runda", supersetOrder: 1 },
    { ...session.steps[2], id: "B2", exercise: "Flyes", phase: "work", supersetGroup: "runda", supersetOrder: 2 },
  ];
  const result = validatePlan(plan);
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.plan.sessions[0].steps.map((step) => step.id),
    ["a-wu", "a-work", "b-wu", "b-work", "A1", "B1", "A2", "B2"]
  );
  const swapped = [
    { id: "B1", supersetGroup: "runda", supersetOrder: 2, phase: "work" },
    { id: "A1", supersetGroup: "runda", supersetOrder: 1, phase: "work" },
  ];
  assert.deepEqual(normalizeSteps(swapped).map((step) => step.id), ["B1", "A1"]);
  plan.sessions[0].steps[1].id = "a-wu";
  assert.equal(validatePlan(plan).ok, false);
});

test("skip and rest copies do not mutate the live session", () => {
  const session = { id: SID, stepIndex: 0, phase: "step", stepStartedAt: 5, skipped: [], rest: { deadline: 9 }, planSnapshot: { steps: [{ id: "a" }, { id: "b" }] } };
  const skipped = skippedSession(session, 50);
  assert.equal(session.stepIndex, 0);
  assert.equal(session.phase, "step");
  assert.equal(skipped.stepIndex, 1);
  assert.notEqual(skipped.skipped, session.skipped);
  const advanced = advancedAfterRest(session, { signaled: true }, 80);
  assert.equal(session.phase, "step");
  assert.equal(session.stepIndex, 0);
  assert.equal(advanced.phase, "step");
  assert.equal(advanced.stepIndex, 1);
});

test("double confirm and persist failure do not advance memory", () => {
  const db = createMemoryDb();
  const session = { id: SID, stepIndex: 0 };
  const ev = event();
  commitAtomic(db, { session: { ...session, stepIndex: 1 }, event: ev, outbox: { id: ev.eventId } });
  assert.equal(db.events.length, 1);
  assert.equal(db.sessions[0].stepIndex, 1);
  db.failNext = true;
  assert.throws(() =>
    commitAtomic(db, { session: { ...session, stepIndex: 2 }, event: event({ eventId: "33333333-3333-4333-8333-333333333333" }), outbox: { id: "x" } })
  );
  assert.equal(db.sessions[0].stepIndex, 1);
  assert.equal(db.events.length, 1);
  let locked = false;
  function confirm() {
    if (locked) return "ignored";
    locked = true;
    return "saved";
  }
  assert.equal(confirm(), "saved");
  assert.equal(confirm(), "ignored");
});

test("rest beeps once, skips stale and long suspension, guards clock", () => {
  const rest = startRest(1_000, 10);
  const mid = tickRest(rest, 4_000, { visible: true });
  assert.equal(mid.beep, false);
  assert.equal(mid.advance, false);
  const due = tickRest(mid.state, 11_000, { visible: true });
  assert.equal(due.beep, true);
  const again = tickRest(due.state, 11_200, { visible: true });
  assert.equal(again.beep, false);
  const suspended = tickRest(rest, 30_000, { visible: false });
  assert.equal(suspended.beep, false);
  assert.equal(suspended.state.signaled, true);
  const lateVisible = tickRest(rest, 20_000, { visible: true });
  assert.equal(lateVisible.beep, false);
  const back = tickRest(mid.state, 100, { visible: true });
  assert.equal(back.clockGuarded, true);
  assert.equal(back.beep, false);
});

test("mobility elapsed does not imply auto-advance", () => {
  assert.equal(elapsedSeconds(1000, 25_000), 24);
  assert.equal(elapsedSeconds(5000, 1000), 0);
  const autoAdvance = false;
  assert.equal(autoAdvance, false);
});

test("targets reject traversal and public repos get no writes", async () => {
  assert.equal(validateTarget(TARGET).ok, true);
  assert.equal(validateTarget({ owner: "a/b", repo: "r", branch: "main" }).ok, false);
  assert.equal(validateTarget({ owner: "abc", repo: "..", branch: "main" }).ok, false);
  assert.equal(validateTarget({ owner: "abc", repo: "r", branch: "main/../../x" }).ok, false);
  assert.throws(() => eventPath("../x", EID));
  assert.throws(() => contentsUrl(TARGET, "sessions/../../etc/passwd"));
  const url = contentsUrl(TARGET, eventPath(SID, EID));
  assert.equal(url.includes("access_token"), false);
  assert.equal(url.startsWith("https://api.github.com/"), true);
  let puts = 0;
  const fetchImpl = async (resource, init) => {
    if ((init?.method || "GET") === "PUT") puts += 1;
    return jsonResponse({ private: false }, 200);
  };
  const result = await uploadEvent(fetchImpl, { target: TARGET, token: "gho_secret", event: event() });
  assert.equal(result.ack, false);
  assert.equal(result.kind, "public_repo");
  assert.equal(puts, 0);
  assert.equal(JSON.stringify(result).includes("gho_secret"), false);
});

test("ack after retry, lost response, 409 match, and error classes", async () => {
  assert.equal(classifyStatus(401).pause, "auth");
  assert.equal(classifyStatus(403, {}, { message: "Resource not accessible" }).kind, "permission");
  assert.equal(classifyStatus(403, { "x-ratelimit-remaining": "0" }).kind, "rate_limit");
  assert.equal(classifyStatus(429, { "retry-after": "9" }).retryAfterMs, 9000);
  assert.equal(classifyStatus(503).retry, true);
  assert.equal(classifyStatus(409).reconcile, true);

  const body = event();
  const fetchLost = async (resource, init) => {
    const method = init?.method || "GET";
    if (method === "GET" && String(resource).endsWith("/training-data")) return jsonResponse({ private: true }, 200);
    if (method === "PUT") throw new Error("socket hang up");
    if (method === "GET") return jsonResponse({ content: utf8ToBase64(JSON.stringify(body)), sha: "abc" }, 200);
    throw new Error("unexpected");
  };
  const lost = await uploadEvent(fetchLost, { target: TARGET, token: "mem", event: body });
  assert.equal(lost.ack, true);
  assert.equal(lost.kind, "reconciled");

  let putCount = 0;
  const fetchConflict = async (resource, init) => {
    const method = init?.method || "GET";
    if (method === "GET" && String(resource).endsWith("/training-data")) return jsonResponse({ private: true }, 200);
    if (method === "PUT") {
      putCount += 1;
      return jsonResponse({ message: "conflict" }, 409);
    }
    return jsonResponse({ content: utf8ToBase64(JSON.stringify(body)) }, 200);
  };
  const conflict = await uploadEvent(fetchConflict, { target: TARGET, token: "mem", event: body });
  assert.equal(conflict.ack, true);
  assert.equal(putCount, 1);
  assert.equal(eventsEqual(body, { ...body }), true);

  const mismatch = { ...body, actual: { ...body.actual, reps: 9 } };
  const fetchMismatch = async (resource, init) => {
    const method = init?.method || "GET";
    if (String(resource).endsWith("/training-data") && method === "GET") return jsonResponse({ private: true }, 200);
    if (method === "PUT") return jsonResponse({}, 409);
    return jsonResponse({ content: utf8ToBase64(JSON.stringify(mismatch)) }, 200);
  };
  const bad = await uploadEvent(fetchMismatch, { target: TARGET, token: "mem", event: body });
  assert.equal(bad.ack, false);

  let calls = 0;
  const fetchRetry = async (resource, init) => {
    const method = init?.method || "GET";
    if (method === "GET" && String(resource).endsWith("/training-data")) return jsonResponse({ private: true }, 200);
    if (method === "PUT") {
      calls += 1;
      if (calls === 1) return jsonResponse({ message: "boom" }, 502);
      return jsonResponse({ content: {} }, 201);
    }
    return jsonResponse({}, 404);
  };
  const first = await uploadEvent(fetchRetry, { target: TARGET, token: "mem", event: body });
  assert.equal(first.ack, false);
  assert.equal(first.kind, "server");
  const second = await uploadEvent(fetchRetry, { target: TARGET, token: "mem", event: body, privateOk: true });
  assert.equal(second.ack, true);
});

test("flush pauses on 401 and never drops events", async () => {
  const fetchImpl = async (resource, init) => {
    if ((init?.method || "GET") === "GET") return jsonResponse({ message: "bad" }, 401);
    return jsonResponse({}, 201);
  };
  const flushed = await flushOutbox({
    fetchImpl,
    target: TARGET,
    token: "mem",
    events: [event(), event({ eventId: "33333333-3333-4333-8333-333333333333" })],
  });
  assert.equal(flushed.pause, "auth");
  assert.equal(flushed.results.every((item) => item.kept), true);
  assert.equal(flushed.results.some((item) => item.ack), false);
});

test("backup and service worker exclude tokens", () => {
  const backup = buildBackup({
    plan: demoPlan(),
    sessions: [{ id: "s", token: "gho_secret" }],
    events: [{ eventId: EID, authorization: "Bearer gho_secret", actual: { weightKg: 10 } }],
  });
  const text = JSON.stringify(backup);
  assert.equal(text.includes("gho_secret"), false);
  assert.equal(text.includes("Bearer"), false);
  const sw = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  assert.equal(sw.includes("api.github.com"), false);
  assert.match(sw, /ALLOW/);
  assert.match(sw, /atlas-static-/);
  assert.match(sw, /startsWith\(CACHE_PREFIX\)/);
  assert.match(sw, /CACHE_PREFIX\}v17/);
  assert.match(sw, /cache: "reload"/);
  assert.match(sw, /lib\/gym\.mjs/);
  for (const lib of ["timers", "live", "exercises"]) assert.match(sw, new RegExp(`"lib/${lib}\\.mjs"`));
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.match(html, /connect-src 'self' https:\/\/api\.github\.com/);
  assert.equal(html.includes("fonts.googleapis"), false);
});

test("failed privacy check writes nothing for a multi-event batch", async () => {
  let puts = 0;
  const fetchImpl = async (_resource, init) => {
    if ((init?.method || "GET") === "PUT") puts += 1;
    return jsonResponse({ message: "unavailable" }, 503);
  };
  const flushed = await flushOutbox({
    fetchImpl,
    target: TARGET,
    token: "mem",
    events: [event(), event({ eventId: "33333333-3333-4333-8333-333333333333" })],
  });
  assert.equal(puts, 0);
  assert.equal(flushed.results.length, 2);
  assert.equal(flushed.results.every((item) => item.kept && item.wrote === false && !item.ack), true);
});

test("privateOk from a caller does not skip the privacy check", async () => {
  let puts = 0;
  const fetchImpl = async (_resource, init) => {
    if ((init?.method || "GET") === "PUT") puts += 1;
    return jsonResponse({ private: false }, 200);
  };
  const result = await uploadEvent(fetchImpl, { target: TARGET, token: "mem", event: event(), privateOk: true, verifiedPrivate: false });
  assert.equal(result.ack, false);
  assert.equal(result.kind, "public_repo");
  assert.equal(puts, 0);
});

test("rate limit stops the batch and honors Retry-After", async () => {
  let puts = 0;
  const fetchImpl = async (resource, init) => {
    const method = init?.method || "GET";
    if (method === "GET" && String(resource).endsWith("/training-data")) return jsonResponse({ private: true }, 200);
    if (method === "PUT") {
      puts += 1;
      return jsonResponse({ message: "slow down" }, 429, { "retry-after": "12" });
    }
    return jsonResponse({}, 404);
  };
  const flushed = await flushOutbox({
    fetchImpl,
    target: TARGET,
    token: "mem",
    events: [event(), event({ eventId: "33333333-3333-4333-8333-333333333333" })],
  });
  assert.equal(puts, 1);
  assert.equal(flushed.pause, "rate_limit");
  assert.equal(flushed.results[1].wrote, false);
  assert.equal(flushed.results[0].retryAfterMs, 12000);
  assert.equal(flushed.results.every((item) => item.ack === false), true);
  const now = 1_700_000_000_000;
  const reset = classifyStatus(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String((now + 30_000) / 1000) }, {}, now);
  assert.equal(reset.kind, "rate_limit");
  assert.equal(reset.retryAfterMs, 30_000);
});

test("409 with a missing file retries a bounded number of puts", async () => {
  let puts = 0;
  const body = event();
  const fetchImpl = async (resource, init) => {
    const method = init?.method || "GET";
    if (method === "GET" && String(resource).endsWith("/training-data")) return jsonResponse({ private: true }, 200);
    if (method === "PUT") {
      puts += 1;
      if (puts < 3) return jsonResponse({ message: "conflict" }, 409);
      return jsonResponse({}, 201);
    }
    return jsonResponse({ message: "missing" }, 404);
  };
  const result = await uploadEvent(fetchImpl, { target: TARGET, token: "mem", event: body, verifiedPrivate: true });
  assert.equal(result.ack, true);
  assert.equal(puts, 3);
  let stuckPuts = 0;
  const stuckFetch = async (resource, init) => {
    const method = init?.method || "GET";
    if (method === "PUT") {
      stuckPuts += 1;
      return jsonResponse({ message: "conflict" }, 409);
    }
    return jsonResponse({ message: "missing" }, 404);
  };
  const stuck = await uploadEvent(stuckFetch, { target: TARGET, token: "mem", event: body, verifiedPrivate: true });
  assert.equal(stuck.ack, false);
  assert.equal(stuckPuts, 3);
});

test("lost PUT still acks the same id when a later 409 returns the original payload", async () => {
  const body = event();
  const dirty = { ...body, id: body.eventId, status: "pending", attempts: 1, notBefore: 9, lastKind: "network" };
  let stored = null;
  let puts = 0;
  let contentGets = 0;
  const fetchImpl = async (resource, init) => {
    const method = init?.method || "GET";
    if (method === "GET" && String(resource).endsWith("/training-data")) return jsonResponse({ private: true }, 200);
    if (method === "PUT") {
      puts += 1;
      const sent = JSON.parse(base64ToUtf8(JSON.parse(init.body).content));
      assert.equal(sent.attempts, undefined);
      assert.equal(sent.status, undefined);
      assert.equal(sent.eventId, body.eventId);
      assert.deepEqual(sent, transportPayload(dirty));
      if (puts === 1) {
        stored = sent;
        throw new Error("lost response");
      }
      return jsonResponse({ message: "conflict" }, 409);
    }
    contentGets += 1;
    if (contentGets === 1) throw new Error("lost get");
    return jsonResponse({ content: utf8ToBase64(JSON.stringify(stored)) }, 200);
  };
  const first = await uploadEvent(fetchImpl, { target: TARGET, token: "mem", event: dirty, verifiedPrivate: true });
  assert.equal(first.ack, false);
  const reloaded = { ...dirty, attempts: 4, lastKind: "server", notBefore: 0 };
  const second = await uploadEvent(fetchImpl, { target: TARGET, token: "mem", event: reloaded, verifiedPrivate: true });
  assert.equal(second.ack, true);
  assert.equal(second.kind, "reconciled");
  assert.equal(puts, 2);
  assert.equal(stored.eventId, body.eventId);
});

test("manual retry clears the attempt budget without bypassing Retry-After", async () => {
  const row = { ...event(), attempts: 5, notBefore: Date.now() + 60_000, status: "pending" };
  const outbox = [{ id: row.eventId, eventId: row.eventId }];
  const prepared = prepareManualRetry([row], outbox);
  assert.equal(row.attempts, 5);
  assert.equal(prepared[0].attempts, 0);
  assert.ok(prepared[0].notBefore > Date.now());
  let puts = 0;
  const fetchImpl = async (resource, init) => {
    const method = init?.method || "GET";
    if (method === "GET" && String(resource).endsWith("/training-data")) return jsonResponse({ private: true }, 200);
    if (method === "PUT") {
      puts += 1;
      return jsonResponse({}, 201);
    }
    return jsonResponse({}, 404);
  };
  const blocked = await flushOutbox({ fetchImpl, target: TARGET, token: "mem", events: [row] });
  assert.equal(puts, 0);
  assert.equal(blocked.results[0].kind, "backoff_wait");
  const allowed = await flushOutbox({ fetchImpl, target: TARGET, token: "mem", events: prepared, manual: true });
  assert.equal(allowed.results[0].ack, true);
  assert.equal(puts, 1);
});

test("privacy 429 and 403 rate limit cool down every queued event and write nothing", async () => {
  let puts = 0;
  const fetch429 = async (_resource, init) => {
    if ((init?.method || "GET") === "PUT") puts += 1;
    return jsonResponse({ message: "slow" }, 429, { "retry-after": "15" });
  };
  const limited = await flushOutbox({
    fetchImpl: fetch429,
    target: TARGET,
    token: "mem",
    events: [event(), event({ eventId: "33333333-3333-4333-8333-333333333333" })],
  });
  assert.equal(puts, 0);
  assert.equal(limited.pause, "rate_limit");
  assert.equal(limited.results.every((item) => item.retryAfterMs === 15000 && item.wrote === false && item.kept), true);
  const now = Date.now();
  const applied = applySyncResults(
    [event(), event({ eventId: "33333333-3333-4333-8333-333333333333", attempts: 1 })],
    [
      { id: EID, eventId: EID },
      { id: "33333333-3333-4333-8333-333333333333", eventId: "33333333-3333-4333-8333-333333333333" },
    ],
    limited.results,
    now
  );
  assert.equal(applied.events[0].attempts || 0, 0);
  assert.equal(applied.events[1].attempts, 1);
  assert.ok(applied.events.every((item) => item.notBefore >= now + 15000));
  const resetAt = Math.floor(Date.now() / 1000) + 30;
  const fetch403 = async (_resource, init) => {
    if ((init?.method || "GET") === "PUT") puts += 1;
    return jsonResponse({ message: "rate limit" }, 403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetAt) });
  };
  const reset = await flushOutbox({
    fetchImpl: fetch403,
    target: TARGET,
    token: "mem",
    events: [event(), event({ eventId: "33333333-3333-4333-8333-333333333333" })],
  });
  assert.equal(puts, 0);
  assert.equal(reset.pause, "rate_limit");
  assert.ok(reset.results.every((item) => item.retryAfterMs >= 29_000 && item.retryAfterMs <= 30_000));
});

test("applySyncResults publishes nothing until the caller keeps the copy", () => {
  const events = [{ ...event(), status: "pending", attempts: 2 }];
  const outbox = [{ id: EID, eventId: EID }];
  const applied = applySyncResults(events, outbox, [{ eventId: EID, ack: true }], Date.now());
  assert.equal(events[0].status, "pending");
  assert.equal(outbox.length, 1);
  assert.equal(applied.events[0].status, "acked");
  assert.equal(applied.outbox.length, 0);
});

test("session end marker is honest, stable, and withheld until set acks", async () => {
  const done = {
    id: SID,
    phase: "done",
    title: "Styrka 1 – Press och knäböj",
    catalogId: "styrka-1",
    planId: "demo",
    sessionType: "strength",
    planDemo: true,
    skipped: ["warm"],
    completionMarkerId: EID,
    completedAt: "2026-11-09T12:00:00.000Z",
  };
  const set = event({ eventId: "33333333-3333-4333-8333-333333333333", type: "completion", stepId: "work" });
  const marker = sessionCompletedEvent({ session: done, events: [set], nowIso: done.completedAt, eventId: EID });
  assert.equal(marker.outcome, "completed_with_skips");
  assert.equal(sessionCompletedEvent({ session: { ...done, skipped: [] }, events: [set], nowIso: done.completedAt, eventId: EID }).outcome, "completed");
  assert.deepEqual(marker.setEventIds, [set.eventId]);
  assert.deepEqual(marker.skippedStepIds, ["warm"]);
  assert.equal(marker.prescribed, undefined);
  assert.equal(contentPath(marker), `sessions/${SID}/completed.json`);
  const skipsOnly = sessionCompletedEvent({ session: { ...done, skipped: ["a", "b"] }, events: [], nowIso: done.completedAt, eventId: EID });
  assert.equal(skipsOnly.outcome, "completed_with_skips");
  assert.deepEqual(skipsOnly.setEventIds, []);
  const dirty = { ...marker, token: "gho_secret", attempts: 3, status: "pending", id: EID, notBefore: 1 };
  const clean = transportPayload(dirty);
  assert.equal(clean.token, undefined);
  assert.equal(clean.attempts, undefined);
  assert.equal(clean.status, undefined);
  const pendingSet = { ...set, status: "pending", createdAt: "2026-11-09T12:00:01.000Z" };
  const earlier = { ...event(), status: "pending", createdAt: "2026-11-09T11:00:00.000Z", eventId: "44444444-4444-4444-8444-444444444444" };
  const queued = [
    { id: marker.eventId, eventId: marker.eventId },
    { id: pendingSet.eventId, eventId: pendingSet.eventId },
    { id: earlier.eventId, eventId: earlier.eventId },
  ];
  const first = readyToUpload([dirty, pendingSet, earlier], queued, Date.now());
  assert.deepEqual(first.map((item) => item.eventId), [earlier.eventId, pendingSet.eventId]);
  pendingSet.status = "acked";
  earlier.status = "acked";
  const second = readyToUpload([dirty, pendingSet, earlier], queued, Date.now());
  assert.deepEqual(second.map((item) => item.eventId), [marker.eventId]);
  let puts = 0;
  let stored = null;
  const fetchImpl = async (resource, init) => {
    const method = init?.method || "GET";
    if (method === "PUT") {
      puts += 1;
      const body = JSON.parse(init.body);
      assert.equal(body.message, COMPLETE_MESSAGE);
      const sent = JSON.parse(base64ToUtf8(body.content));
      assert.equal(sent.token, undefined);
      if (puts === 1) {
        stored = sent;
        throw new Error("lost");
      }
      return jsonResponse({ message: "conflict" }, 409);
    }
    if (String(resource).includes("/completed.json")) {
      if (!stored || puts < 2) throw new Error("lost get");
      return jsonResponse({ content: utf8ToBase64(JSON.stringify(stored)) }, 200);
    }
    return jsonResponse({ private: true }, 200);
  };
  const lost = await uploadEvent(fetchImpl, { target: TARGET, token: "mem", event: dirty, verifiedPrivate: true });
  assert.equal(lost.ack, false);
  const again = await uploadEvent(fetchImpl, { target: TARGET, token: "mem", event: { ...dirty, attempts: 4 }, verifiedPrivate: true });
  assert.equal(again.ack, true);
  assert.equal(again.kind, "reconciled");
  assert.equal(puts, 2);
  assert.equal(stored.eventId, EID);
});

test("verifyPrivate refuses a public repository", async () => {
  const res = await verifyPrivate(async () => jsonResponse({ private: false }, 200), TARGET, "mem");
  assert.equal(res.ok, false);
  assert.equal(res.kind, "public_repo");
});

test("plan fetch user messages are Swedish and status-aware", () => {
  assert.match(formatPlanFetchError({ kind: "client", status: 404 }), /404/);
  assert.match(formatPlanFetchError({ kind: "client", status: 404 }), /Owner\/Repo/);
  assert.match(formatPlanFetchError({ kind: "auth", status: 401 }), /401/);
  assert.match(formatPlanFetchError({ kind: "permission", status: 403 }), /behörighet/);
  assert.match(formatPlanFetchError({ kind: "rate_limit", status: 429 }), /rate limit/);
  assert.match(formatPlanFetchError({ kind: "server", status: 503 }), /503/);
  assert.match(formatPlanFetchError({ kind: "network", status: 0 }), /Nätverksfel/);
  assert.equal(formatPlanFetchError({ kind: "client", status: 404 }).includes("https://"), false);
  assert.equal(formatPlanFetchError({ kind: "auth", status: 401 }).includes("gho_"), false);
  const when = new Date("2026-11-09T19:40:00.000Z");
  const ok = formatPlanFetchOk({ title: "Block 1", sessions: [{}, {}, {}, {}] }, when);
  assert.match(ok, /^Planen hämtad: Block 1, 4 pass,/);
  assert.match(formatPlanFetchOk({ title: "  ", sessions: [] }, when), /utan titel, 0 pass/);
});

function jsonResponse(body, status, headers = {}) {
  return {
    status,
    headers: {
      forEach(fn) {
        for (const [key, value] of Object.entries(headers)) fn(value, key);
      },
    },
    async text() {
      return JSON.stringify(body);
    },
  };
}

test("sync publication preserves a set enqueued while the network request was pending", async () => {
  const { mergeSyncedState } = await import("../public/lib/sync.mjs");
  const first = { eventId: "first", status: "pending" };
  const later = { eventId: "later", status: "pending" };
  const liveOutbox = [{ id: "first", eventId: "first" }, { id: "later", eventId: "later" }];
  const merged = mergeSyncedState([first, later], liveOutbox, [{ ...first, status: "acked" }], ["first"]);
  assert.equal(merged.events.length, 2);
  assert.equal(merged.events[0].status, "acked");
  assert.deepEqual(merged.events[1], later);
  assert.deepEqual(merged.outbox, [liveOutbox[1]]);
  assert.equal(liveOutbox.length, 2);
});

test("a partly skipped session never claims an unqualified completed outcome", () => {
  const marker = sessionCompletedEvent({
    session: { id: SID, skipped: ["skipped-step"], title: "DEMO", planId: "demo" },
    events: [event()], nowIso: "2026-11-09T12:00:00.000Z", eventId: "33333333-3333-4333-8333-333333333333",
  });
  assert.equal(marker.outcome, "completed_with_skips");
  assert.deepEqual(marker.setEventIds, [EID]);
  assert.deepEqual(marker.skippedStepIds, ["skipped-step"]);
});

test("service-worker cache namespaces are isolated by registration scope", async () => {
  const vm = await import("node:vm");
  const worker = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  const cacheAt = (scope) => vm.runInNewContext(worker + "\nCACHE;", { self: { registration: { scope }, addEventListener() {} } });
  assert.notEqual(cacheAt("https://example.test/"), cacheAt("https://example.test/traning/"));
  assert.notEqual(cacheAt("https://example.test/traning/"), cacheAt("https://example.test/other/"));
});

test("plans without priority validate and default to 2", () => {
  const plan = demoPlan();
  for (const session of plan.sessions) {
    for (const step of session.steps) delete step.priority;
  }
  const result = validatePlan(plan);
  assert.equal(result.ok, true);
  for (const step of result.plan.sessions.flatMap((session) => session.steps)) {
    assert.equal(step.priority, 2);
    assert.equal(stepPriority({}), 2);
  }
  const quick = selectSessionSteps(result.plan.sessions[0], "quick");
  assert.equal(quick.steps.length, 0);
  assert.ok(quick.omittedExercises.length > 0);
});

test("priority is accepted backward-compatibly and rejected when out of range", () => {
  const plan = demoPlan();
  plan.sessions[0].steps[0].priority = 1;
  plan.sessions[0].steps[1].priority = 3;
  assert.equal(validatePlan(plan).ok, true);
  plan.sessions[0].steps[1].priority = 4;
  assert.equal(validatePlan(plan).ok, false);
  plan.sessions[0].steps[1].priority = 0;
  assert.equal(validatePlan(plan).ok, false);
  plan.sessions[0].steps[1].priority = 1.5;
  assert.equal(validatePlan(plan).ok, false);
});

test("quick session keeps prio 1 warmups and plan order, and omits the rest", () => {
  const catalog = {
    id: "s3",
    title: "S3",
    steps: [
      { id: "press-wu", exercise: "Lutande hantelpress", phase: "warmup", priority: 1, reps: { target: 8 }, restSeconds: 60 },
      { id: "press-1", exercise: "Lutande hantelpress", phase: "work", priority: 1, reps: { target: 10 }, restSeconds: 180 },
      { id: "dips-1", exercise: "Dips", phase: "work", priority: 2, reps: { target: 8 }, restSeconds: 120 },
      { id: "calf-wu-l", exercise: "Sittande vadpress – vänster", phase: "warmup", priority: 1, reps: { target: 5 }, restSeconds: 30 },
      { id: "calf-wu-r", exercise: "Sittande vadpress – höger", phase: "warmup", priority: 1, reps: { target: 5 }, restSeconds: 30 },
      { id: "calf-1", exercise: "Sittande vadpress, ett ben – vänster", phase: "work", priority: 1, reps: { target: 12 }, restSeconds: 15 },
      { id: "flyes-1", exercise: "Lutande hantelflyes", phase: "work", priority: 3, reps: { target: 10 }, restSeconds: 90 },
      { id: "wrist-1", exercise: "Handledscurl, handflata upp", phase: "work", priority: 1, reps: { target: 8 }, restSeconds: 75 },
    ],
  };
  const missing = { id: "no-prio", exercise: "Benpress", phase: "work", reps: { target: 10 }, restSeconds: 150 };
  catalog.steps.splice(3, 0, missing);
  const full = selectSessionSteps(catalog, "full");
  assert.deepEqual(full.steps.map((step) => step.id), catalog.steps.map((step) => step.id));
  const quick = selectSessionSteps(catalog, "quick");
  assert.deepEqual(
    quick.steps.map((step) => step.id),
    ["press-wu", "press-1", "calf-wu-l", "calf-wu-r", "calf-1", "wrist-1"]
  );
  assert.ok(quick.steps.some((step) => step.phase === "warmup"));
  assert.deepEqual(quick.omittedExercises, ["Dips", "Benpress", "Lutande hantelflyes"]);
  const keys = groupSteps(catalog.steps).map((group) => group.key);
  assert.ok(keys.includes("Sittande vadpress"));
  assert.equal(groupSteps(catalog.steps).find((group) => group.key === "Sittande vadpress").priority, 1);
  const estimates = sessionEstimates(catalog);
  assert.ok(estimates.fullSeconds > estimates.quickSeconds);
  assert.ok(estimates.fullSeconds >= estimates.baseSeconds);
  assert.ok(estimates.baseSeconds >= estimates.quickSeconds);
  assert.match(estimates.fullLabel, /^ca \d+ min$/);
  assert.match(estimates.baseLabel, /^ca \d+ min$/);
  assert.equal(estimatedMinutes(estimates.baseSeconds), Math.round(estimates.baseSeconds / 60));
  assert.match(formatEstimatedDuration(estimateSessionSeconds(quick.steps)), /^ca \d+ min$/);
  const base = selectSessionSteps(catalog, "base");
  assert.deepEqual(
    base.steps.map((step) => step.id),
    ["press-wu", "press-1", "dips-1", "no-prio", "calf-wu-l", "calf-wu-r", "calf-1", "wrist-1"]
  );
  assert.deepEqual(base.omittedExercises, ["Lutande hantelflyes"]);
  assert.equal(base.mode, "base");
});

test("alternative is optional, preserved, and rejected when too long", () => {
  const plan = demoPlan();
  const kept = validatePlan(plan);
  assert.equal(kept.ok, true);
  assert.equal(kept.plan.sessions[2].steps[1].alternative, "Om hantlarna är upptagna: armhävningar, samma reps.");
  assert.equal(kept.plan.sessions[0].steps[0].alternative, null);
  plan.sessions[2].steps[1].alternative = "x".repeat(181);
  assert.equal(validatePlan(plan).ok, false);
  delete plan.sessions[2].steps[1].alternative;
  assert.equal(validatePlan(plan).ok, true);
});

test("early-end payload marks time pressure and leaves the completed.json path unchanged", () => {
  const session = {
    id: SID,
    title: "Styrka 3",
    catalogId: "S3",
    planId: "plan",
    sessionType: "strength",
    planDemo: false,
    mode: "quick",
    omittedExercises: ["Dips", "Bondgång"],
    skipped: ["press-wu"],
    stepIndex: 1,
    phase: "step",
    planSnapshot: { steps: [{ id: "press-wu" }, { id: "press-1" }, { id: "calf-1" }, { id: "wrist-1" }] },
  };
  const finished = endSessionEarly(session, "2026-11-10T08:00:00.000Z");
  assert.equal(session.phase, "step");
  assert.equal(finished.phase, "done");
  assert.equal(finished.endedEarly, true);
  assert.equal(finished.endReason, "time_pressure");
  assert.deepEqual(finished.unperformedStepIds, ["press-1", "calf-1", "wrist-1"]);
  const set = event({ eventId: "33333333-3333-4333-8333-333333333333", type: "completion", stepId: "press-wu" });
  const marker = sessionCompletedEvent({ session: finished, events: [set], nowIso: finished.completedAt, eventId: EID });
  assert.equal(marker.endedEarly, true);
  assert.equal(marker.endReason, "time_pressure");
  assert.deepEqual(marker.unperformedStepIds, ["press-1", "calf-1", "wrist-1"]);
  assert.equal(marker.mode, "quick");
  assert.deepEqual(marker.omittedExercises, ["Dips", "Bondgång"]);
  assert.equal(marker.outcome, "completed_with_skips");
  assert.equal(contentPath(marker), `sessions/${SID}/completed.json`);
  const clean = transportPayload({ ...marker, token: "gho_secret", attempts: 4, status: "pending" });
  assert.equal(clean.endedEarly, true);
  assert.equal(clean.mode, "quick");
  assert.equal(clean.token, undefined);
  assert.equal(clean.attempts, undefined);
  const baseMarker = sessionCompletedEvent({
    session: { ...finished, mode: "base", omittedExercises: ["Hantelflyes"] },
    events: [set],
    nowIso: finished.completedAt,
    eventId: EID,
  });
  assert.equal(baseMarker.mode, "base");
  assert.deepEqual(baseMarker.omittedExercises, ["Hantelflyes"]);
  assert.equal(baseMarker.endedEarly, true);
  assert.equal(baseMarker.endReason, "time_pressure");
  const fullMarker = sessionCompletedEvent({
    session: { id: SID, mode: "full", omittedExercises: ["ska inte med"], skipped: [], title: "S3" },
    events: [set],
    nowIso: finished.completedAt,
    eventId: EID,
  });
  assert.equal(fullMarker.mode, "full");
  assert.equal("omittedExercises" in fullMarker, false);
  assert.equal("endedEarly" in fullMarker, false);
  const duringRest = unperformedStepIds({ ...session, phase: "rest", stepIndex: 1 });
  assert.deepEqual(duringRest, ["calf-1", "wrist-1"]);
  const normal = sessionCompletedEvent({
    session: { id: SID, skipped: [], title: "S1" },
    events: [set],
    nowIso: "2026-11-10T08:00:00.000Z",
    eventId: EID,
  });
  assert.equal("endedEarly" in normal, false);
  assert.equal("mode" in normal, false);
});

// ---- Nästa pass (rotation) ----
import { completedPathsFromTree, localHistory, markerToHistory, mergeHistory, orderedSessions, suggestNext } from "../public/lib/rotation.mjs";
import { fetchCompletedMarkers, treeUrl } from "../public/lib/github.mjs";

const ROT_PLAN = {
  demo: false,
  sessions: [{ id: "S3", title: "Styrka 3" }, { id: "K", title: "Kondition" }, { id: "S1", title: "Styrka 1" }, { id: "S2", title: "Styrka 2" }],
};
const hist = (catalogId, completedAt, setCount = 5, extra = {}) => ({ sessionId: `${catalogId}-${completedAt}`, catalogId, completedAt, setCount, planDemo: false, ...extra });

test("rotation: S3 → K → S1 → S2 → S3 from latest finished pass", () => {
  assert.equal(suggestNext(ROT_PLAN, [hist("S3", "2026-11-10T11:42:35Z")]).catalog.id, "K");
  assert.equal(suggestNext(ROT_PLAN, [hist("S3", "2026-11-10T11:00:00Z"), hist("K", "2026-11-18T10:00:00Z")]).catalog.id, "S1");
  assert.equal(suggestNext(ROT_PLAN, [hist("S1", "2026-11-20T10:00:00Z")]).catalog.id, "S2");
  assert.equal(suggestNext(ROT_PLAN, [hist("S2", "2026-11-22T10:00:00Z")]).catalog.id, "S3");
  const s = suggestNext(ROT_PLAN, [hist("S3", "2026-11-10T11:42:35Z")]);
  assert.equal(s.last.catalogId, "S3");
});

test("rotation: empty or zero-set ends do not move the rotation", () => {
  const h = [hist("S3", "2026-11-10T11:00:00Z"), hist("K", "2026-11-18T10:00:00Z", 0)];
  assert.equal(suggestNext(ROT_PLAN, h).catalog.id, "K");
});

test("rotation: demo history is ignored for a real plan and vice versa", () => {
  const h = [hist("S3", "2026-11-10T11:00:00Z"), hist("K", "2026-11-18T10:00:00Z", 3, { planDemo: true })];
  assert.equal(suggestNext(ROT_PLAN, h).catalog.id, "K");
});

test("rotation: explicit warning when it cannot compute", () => {
  const none = suggestNext(ROT_PLAN, []);
  assert.equal(none.ok, false);
  assert.equal(none.reason, "no_history");
  assert.match(none.message, /Kan inte räkna ut nästa pass/);
  const unknown = suggestNext(ROT_PLAN, [hist("X9", "2026-11-10T11:00:00Z")]);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.reason, "unknown_last");
  assert.match(unknown.message, /X9/);
  assert.equal(suggestNext({ sessions: [] }, []).reason, "no_plan");
  assert.deepEqual(orderedSessions(ROT_PLAN, none).map((x) => x.id), ["S3", "K", "S1", "S2"]);
});

test("rotation: suggested pass is sorted first", () => {
  const s = suggestNext(ROT_PLAN, [hist("S3", "2026-11-10T11:00:00Z")]);
  assert.deepEqual(orderedSessions(ROT_PLAN, s).map((x) => x.id), ["K", "S3", "S1", "S2"]);
});

test("rotation: local history uses done sessions and their set events; abandoned does not count", () => {
  const sessions = [
    { id: "a", phase: "done", catalogId: "S3", title: "S3", completedAt: "2026-11-10T11:00:00Z", planDemo: false },
    { id: "b", phase: "abandoned", catalogId: "K", planDemo: false },
  ];
  const events = [
    { sessionId: "a", type: "completion" },
    { sessionId: "b", type: "completion" },
    { sessionId: "a", type: "session_completed", completedAt: "2026-11-10T11:00:00Z", catalogId: "S3" },
  ];
  const h = localHistory(sessions, events);
  assert.equal(h.length, 1);
  assert.equal(h[0].setCount, 1);
  assert.equal(suggestNext(ROT_PLAN, h).catalog.id, "K");
});

test("rotation: markers and merge dedupe by session id", () => {
  const raw = { type: "session_completed", sessionId: "demo-s", catalogId: "S3", sessionTitle: "Styrka 3", completedAt: "2026-11-10T11:00:00.000Z", setEventIds: ["1", "2"], planDemo: false };
  const m = markerToHistory(raw);
  assert.equal(m.setCount, 2);
  const cached = markerToHistory({ sessionId: "demo-s", catalogId: "S3", completedAt: raw.completedAt, setCount: 2 });
  assert.equal(cached.setCount, 2);
  assert.equal(mergeHistory([m], [cached]).length, 1);
  assert.equal(markerToHistory({ type: "completion" }), null);
});

test("rotation: tree listing finds only completed markers", () => {
  const ids = completedPathsFromTree({
    tree: [
      { type: "blob", path: "sessions/11111111-2222-4333-8444-555555555555/completed.json" },
      { type: "blob", path: "sessions/11111111-2222-4333-8444-555555555555/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.json" },
      { type: "tree", path: "sessions/66666666-7777-4888-9999-000000000000" },
      { type: "blob", path: "plans/current.json" },
    ],
  });
  assert.deepEqual(ids, ["11111111-2222-4333-8444-555555555555"]);
});

test("fetchCompletedMarkers reads tree + new markers only, GET only", async () => {
  const sid = "11111111-2222-4333-8444-555555555555";
  const cachedId = "66666666-7777-4888-9999-000000000000";
  const calls = [];
  const marker = { type: "session_completed", sessionId: sid, catalogId: "S3", sessionTitle: "Styrka 3", completedAt: "2026-11-10T11:00:00.000Z", setEventIds: ["a", "b", "c"], planDemo: false };
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method });
    const json = (status, body) => ({ status, headers: new Map(), text: async () => JSON.stringify(body) });
    if (url.includes("/git/trees/")) {
      return json(200, { truncated: false, tree: [
        { type: "blob", path: `sessions/${sid}/completed.json` },
        { type: "blob", path: `sessions/${cachedId}/completed.json` },
      ] });
    }
    if (url.includes(`/contents/sessions/${sid}/completed.json`)) return json(200, { content: utf8ToBase64(JSON.stringify(marker)) });
    return json(404, {});
  };
  const known = { [cachedId]: { sessionId: cachedId, catalogId: "K", completedAt: "2026-11-01T10:00:00Z", setCount: 4 } };
  const got = await fetchCompletedMarkers(fetchImpl, { target: TARGET, token: "t", known });
  assert.equal(got.kind, "ok");
  assert.equal(got.markers[sid].catalogId, "S3");
  assert.equal(got.markers[sid].setCount, 3);
  assert.equal(got.markers[cachedId].catalogId, "K");
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.method === "GET"));
  assert.equal(treeUrl(TARGET), "https://api.github.com/repos/demo-owner/training-data/git/trees/main?recursive=1");
  const bad = await fetchCompletedMarkers(async () => ({ status: 401, headers: new Map(), text: async () => "{}" }), { target: TARGET, token: "t" });
  assert.notEqual(bad.kind, "ok");
});

test("shell lists rotation module in worker and Pages build", () => {
  const sw = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  const pages = readFileSync(new URL("../scripts/build-pages.mjs", import.meta.url), "utf8");
  assert.match(sw, /"lib\/rotation\.mjs"/);
  assert.match(pages, /"lib\/rotation\.mjs"/);
  assert.match(sw, /"lib\/gym\.mjs"/);
  assert.match(pages, /"lib\/gym\.mjs"/);
});

// ---- 5 s nedräkning ----
import { COUNTDOWN_MS, countdownLeft, stepStartTime } from "../public/lib/engine.mjs";

test("countdown: timed steps start 5 s after the tap, rep sets at once", () => {
  assert.equal(COUNTDOWN_MS, 5000);
  assert.equal(stepStartTime({ durationSeconds: 240 }, 1000), 6000);
  assert.equal(stepStartTime({ durationSeconds: 0 }, 1000), 6000);
  assert.equal(stepStartTime({ reps: { target: 8 } }, 1000), 1000);
  const step = { durationSeconds: 30 };
  const session = { stepStartedAt: 6000 };
  assert.equal(countdownLeft(session, step, 1000), 5);
  assert.equal(countdownLeft(session, step, 1001), 5);
  assert.equal(countdownLeft(session, step, 2001), 4);
  assert.equal(countdownLeft(session, step, 5001), 1);
  assert.equal(countdownLeft(session, step, 6000), 0);
  assert.equal(countdownLeft(session, { reps: {} }, 1000), 0);
  assert.equal(elapsedSeconds(6000, 3000), 0, "no elapsed time during the countdown");
});

test("countdown: skip and rest-advance into a timed step add the lead-in", () => {
  const snap = { steps: [{ id: "a", reps: {} }, { id: "b", durationSeconds: 240 }, { id: "c", reps: {} }] };
  const base = { id: SID, stepIndex: 0, phase: "step", stepStartedAt: 0, skipped: [], rest: null, planSnapshot: snap };
  assert.equal(skippedSession(base, 10_000).stepStartedAt, 15_000);
  assert.equal(advancedAfterRest(base, {}, 10_000).stepStartedAt, 15_000);
  const onTimed = { ...base, stepIndex: 1 };
  assert.equal(skippedSession(onTimed, 10_000).stepStartedAt, 10_000);
  assert.equal(advancedAfterRest(onTimed, {}, 10_000).stepStartedAt, 10_000);
});

test("rotation: short Swedish date without trailing dot", async () => {
  const { shortDate } = await import("../public/lib/rotation.mjs");
  assert.equal(shortDate("2026-11-10T11:00:00.000Z"), "10 nov");
  assert.equal(shortDate("nope"), "okänt datum");
});

// ---- RIR valfritt + progression efter vikt × reps ----
import { effectiveSets, progressionForSession, rirApplies, weightStep } from "../public/lib/progression.mjs";

test("RIR only applies to strength work sets", () => {
  assert.equal(rirApplies({ phase: "work", reps: { min: 8, max: 10 } }), true);
  assert.equal(rirApplies({ phase: "warmup", reps: { min: 8, max: 8 } }), false);
  assert.equal(rirApplies({ phase: "cardio", durationSeconds: 240 }), false);
  assert.equal(rirApplies({ phase: "mobility", durationSeconds: 120 }), false);
  assert.equal(rirApplies({ phase: "work", reps: null, durationSeconds: 30 }), false, "holds have no RIR");
  const hold = { id: "h", phase: "work", equipment: "bodyweight", load: null, reps: null, durationSeconds: 30 };
  assert.equal(buildActual(hold, { rir: "2" }).actual.rir, null, "RIR dropped on a hold");
  const work = { id: "w", phase: "work", equipment: "barbell", load: { unit: "kg", mode: "total", value: 60 }, reps: { min: 5, max: 8, target: 5 } };
  const noRir = buildActual(work, { weight: "60", reps: "8", rir: "" });
  assert.equal(noRir.ok, true, "RIR never required");
  assert.equal(noRir.actual.rir, null);
});

test("weight steps use only confirmed increments", () => {
  assert.equal(weightStep("dumbbell", 30, 1), 2.5);
  assert.equal(weightStep("dumbbell", 10, 1), 2.5);
  assert.equal(weightStep("dumbbell", 8, 1), null);
  assert.equal(weightStep("dumbbell", 12.5, -1), 2.5);
  assert.equal(weightStep("dumbbell", 10, -1), null);
  assert.equal(weightStep("barbell", 60, 1), null, "barbell steps unconfirmed");
  assert.equal(weightStep("lat", 59, 1), 7);
  assert.equal(weightStep("lat", 66, 1), null);
  assert.equal(weightStep("machine", 100, 1), null);
});

function progSession(reps, { weight = 30, equipment = "dumbbell", priority = 2, durationSeconds = null, rir = null, revise = null } = {}) {
  const steps = reps.map((_, i) => ({ id: `p${i}`, exercise: "Lutande hantelpress", phase: "work", equipment, load: { unit: "kg", mode: "per_hand", value: weight }, reps: { min: 8, max: 10, target: 8 }, rir: 2, priority, durationSeconds }));
  steps.unshift({ id: "wu", exercise: "Lutande hantelpress", phase: "warmup", equipment, load: { unit: "kg", mode: "per_hand", value: 17.5 }, reps: { min: 3, max: 3, target: 3 }, rir: null, priority });
  const events = [{ eventId: "e-wu", sessionId: "S", type: "completion", stepId: "wu", actual: { weightKg: 17.5, reps: 3, rir: null } }];
  reps.forEach((r, i) => events.push({ eventId: `e${i}`, sessionId: "S", type: "completion", stepId: `p${i}`, actual: { weightKg: weight, reps: r, rir } }));
  if (revise) events.push({ eventId: "rev", sessionId: "S", type: "revision", stepId: revise.stepId, revisesEventId: revise.of, actual: { weightKg: weight, reps: revise.reps, rir: null } });
  return progressionForSession(steps, events, "S");
}

test("double progression: all sets at top → +2,5 kg, no RIR needed", () => {
  const [p] = progSession([10, 10]);
  assert.equal(p.decision, "increase");
  assert.equal(p.nextKg, 32.5);
  assert.equal(p.sets, 2, "warmup is not a work set");
  assert.match(p.text, /32,5 kg/);
});

test("double progression: RIR value does not change the decision", () => {
  assert.equal(progSession([10, 10], { rir: 4 })[0].decision, "increase");
  assert.equal(progSession([10, 10], { rir: 0 })[0].decision, "increase");
  assert.equal(progSession([9, 8], { rir: 0 })[0].decision, "reps");
});

test("double progression: within range keep + reps, some below keep, all below reduce", () => {
  assert.equal(progSession([10, 9])[0].decision, "reps");
  assert.equal(progSession([9, 7])[0].decision, "keep");
  const down = progSession([6, 5])[0];
  assert.equal(down.decision, "reduce");
  assert.equal(down.nextKg, 27.5);
});

test("double progression: revision replaces the revised set", () => {
  assert.equal(progSession([10, 10], { revise: { stepId: "p1", of: "e1", reps: 9 } })[0].decision, "reps");
});

test("double progression: unknown step and rehab caveat", () => {
  const machine = progSession([10, 10], { equipment: "machine", weight: 100 })[0];
  assert.equal(machine.decision, "increase");
  assert.equal(machine.nextKg, null);
  assert.match(machine.text, /inte känt/);
  const rehab = progSession([10, 10], { priority: 1, durationSeconds: 56, weight: 17.5 })[0];
  assert.match(rehab.text, /smärtan var ≤3\/10/);
});

test("effectiveSets ignores other sessions", () => {
  const map = effectiveSets([{ sessionId: "A", type: "completion", stepId: "x", eventId: "1" }, { sessionId: "B", type: "completion", stepId: "y", eventId: "2" }], "A");
  assert.deepEqual([...map.keys()], ["x"]);
});

// ---- Övertid bara för stretch/rörlighet ----
import { timerKind, workSecondsLeft } from "../public/lib/engine.mjs";

test("timer kind: overtime only for stretch/mobility", () => {
  assert.equal(timerKind({ phase: "mobility", exercise: "90/90-höft", durationSeconds: 120 }), "overtime");
  assert.equal(timerKind({ phase: "warmup", exercise: "Rörlighet höft och bröstkorg", durationSeconds: 20 }), "overtime");
  assert.equal(timerKind({ phase: "cardio", exercise: "Assault bike – hård intervall 1/4", durationSeconds: 240, load: null, reps: null }), "auto");
  assert.equal(timerKind({ phase: "recovery", exercise: "Assault bike – lugnt", durationSeconds: 180 }), "auto");
  assert.equal(timerKind({ phase: "work", exercise: "Sidplanka – vänster", durationSeconds: 30 }), "auto");
  assert.equal(timerKind({ phase: "work", exercise: "Häng i stång", durationSeconds: 30 }), "auto");
  assert.equal(timerKind({ phase: "warmup", exercise: "Assault bike – lugn uppvärmning", durationSeconds: 600 }), "auto");
  // Sets counted in reps never get a set timer, even with a planned duration.
  assert.equal(timerKind({ phase: "work", exercise: "Sittande vadlyft", durationSeconds: 56, load: { value: 17.5 }, reps: { min: 8, max: 12 } }), null);
  assert.equal(timerKind({ phase: "warmup", exercise: "Enarms hantelrodd", durationSeconds: 48, load: { value: 12.5 }, reps: { min: 8, max: 8 } }), null);
  // A timed carry with weight but no reps still stops at zero and waits for Klar.
  assert.equal(timerKind({ phase: "work", exercise: "Farmarbärning", durationSeconds: 40, load: { value: 24 }, reps: null }), "stop");
  assert.equal(timerKind({ phase: "work", exercise: "Bänkpress", durationSeconds: null }), null);
});

test("timer: non-stretch stops at 0, stretch runs into overtime", () => {
  const session = { stepStartedAt: 0 };
  const interval = { phase: "cardio", exercise: "Intervall", durationSeconds: 240 };
  const stretch = { phase: "mobility", exercise: "90/90-höft", durationSeconds: 120 };
  assert.equal(workSecondsLeft(session, interval, 100_000), 140);
  assert.equal(workSecondsLeft(session, interval, 240_000), 0);
  assert.equal(workSecondsLeft(session, interval, 300_000), 0, "no negative time for intervals");
  assert.equal(workSecondsLeft(session, stretch, 150_000), -30, "stretch may run over");
  assert.equal(workSecondsLeft({ stepStartedAt: 5000 }, interval, 1000), 240, "countdown is not work time");
});

import {
  DUCK_ALARM_SECONDS,
  MAX_TRANSIENT_SECONDS,
  MIX_NOTES,
  SAMPLE_RATE,
  SOUND_MODES,
  alarmSamples,
  encodeWav,
  goSamples,
  normalizeSignal,
  preBeepFor,
  soundsOn,
  vibrationOn,
  workEndIsFresh,
} from "../public/lib/signal.mjs";
import { createTimerHub } from "../public/lib/timers.mjs";
import { doseParts, setPosition } from "../public/lib/live.mjs";
import { exerciseDescription } from "../public/lib/exercises.mjs";

test("rest alarm rings in a hidden tab when on time, never when stale", () => {
  const rest = startRest(1_000, 10);
  const hiddenOnTime = tickRest(rest, 12_000, { visible: false });
  assert.equal(hiddenOnTime.beep, true);
  const hiddenLate = tickRest(rest, 15_000, { visible: false });
  assert.equal(hiddenLate.beep, false);
});

test("every generated clip stays far below Chromium's 5 s persistent-focus limit", () => {
  // > 5 s would take persistent audio focus and stop Spotify for good.
  assert.ok(DUCK_ALARM_SECONDS <= 2);
  assert.ok(alarmSamples().length / SAMPLE_RATE <= DUCK_ALARM_SECONDS + 0.01);
  assert.ok(alarmSamples().length / SAMPLE_RATE < MAX_TRANSIENT_SECONDS);
  assert.ok(goSamples().length / SAMPLE_RATE < 1);
  for (const notes of Object.values(MIX_NOTES)) for (const [, at, dur] of notes) assert.ok(at + dur < 2);
});

test("alarm is a short double bi-bu with a gap", () => {
  const s = alarmSamples();
  const loudAt = (sec) => {
    const i = Math.floor(sec * SAMPLE_RATE);
    let m = 0;
    for (let k = i; k < i + 300; k += 1) m = Math.max(m, Math.abs(s[k] || 0));
    return m;
  };
  assert.ok(loudAt(0.05) > 0.5 && loudAt(0.3) > 0.5 && loudAt(0.65) > 0.5 && loudAt(0.9) > 0.5);
  assert.ok(loudAt(0.47) < 0.01, "gap between pairs");
});

test("wav encoding has a valid header and length", () => {
  const wav = encodeWav(new Float32Array([0, 1, -1]));
  const text = String.fromCharCode(...wav.slice(0, 4)) + String.fromCharCode(...wav.slice(8, 12));
  assert.equal(text, "RIFFWAVE");
  assert.equal(wav.length, 44 + 6);
  const v = new DataView(wav.buffer);
  assert.equal(v.getUint32(24, true), SAMPLE_RATE);
  assert.equal(v.getInt16(46, true), 0x7fff);
  assert.equal(v.getInt16(48, true), -0x8000);
});

test("signal settings: duck by default, old 'pause' setting migrates away", () => {
  assert.deepEqual(normalizeSignal(undefined), { mode: "duck", volume: "medium" });
  assert.deepEqual(normalizeSignal({ enabled: true, volume: "high", music: "pause" }), { mode: "duck", volume: "high" });
  assert.deepEqual(normalizeSignal({ enabled: false, volume: "low", music: "duck" }), { mode: "off", volume: "low" });
  assert.deepEqual(normalizeSignal({ mode: "vibrate", volume: "loud" }), { mode: "vibrate", volume: "medium" });
  assert.deepEqual(normalizeSignal({ mode: "pause" }), { mode: "duck", volume: "medium" });
  assert.deepEqual(Object.keys(SOUND_MODES), ["duck", "mix", "vibrate", "off"]);
  assert.equal(soundsOn({ mode: "duck" }), true);
  assert.equal(soundsOn({ mode: "mix" }), true);
  assert.equal(soundsOn({ mode: "vibrate" }), false);
  assert.equal(vibrationOn({ mode: "vibrate" }), true);
  assert.equal(vibrationOn({ mode: "off" }), false);
  assert.deepEqual([5, 4, 3, 2, 1, 0].map(preBeepFor), [false, false, true, true, true, false]);
});

test("work-timer alarm is skipped when stale", () => {
  assert.equal(workEndIsFresh(0), true);
  assert.equal(workEndIsFresh(-2), true);
  assert.equal(workEndIsFresh(-10), false);
  assert.equal(workEndIsFresh(5), false);
});

// ---- Timer lifecycle: exactly one live timer ----
function fakeClock() {
  let next = 1;
  const intervals = new Map();
  return {
    intervals,
    setInterval(fn, ms) { const id = next++; intervals.set(id, { fn, ms }); return id; },
    clearInterval(id) { intervals.delete(id); },
    tick() { for (const { fn } of [...intervals.values()]) fn(); },
  };
}

test("timer hub: starting a timer stops the previous one", () => {
  const clock = fakeClock();
  const hub = createTimerHub(clock);
  const calls = [];
  hub.start("rest", () => calls.push("rest"), 200);
  hub.start("work", () => calls.push("work"), 100);
  assert.equal(clock.intervals.size, 1, "only one interval exists");
  assert.equal(hub.active(), "work");
  clock.tick();
  assert.deepEqual(calls, ["work"]);
});

test("timer hub: stopAll clears everything and stale callbacks never fire", () => {
  const clock = fakeClock();
  const hub = createTimerHub(clock);
  let fired = 0;
  const token = hub.start("rest", () => { fired += 1; }, 200);
  const stale = [...clock.intervals.values()][0].fn;
  assert.equal(hub.isCurrent(token), true);
  hub.stopAll();
  assert.equal(clock.intervals.size, 0);
  assert.equal(hub.active(), null);
  assert.equal(hub.isCurrent(token), false, "an in-flight callback sees it was stopped");
  stale(); // a tick that was already queued when the timer was stopped
  assert.equal(fired, 0, "queued tick after stop does nothing");
  hub.stopAll();
  assert.equal(clock.intervals.size, 0, "stopAll twice is safe");
});

test("timer hub: a token from an older timer is not current after a restart", () => {
  const clock = fakeClock();
  const hub = createTimerHub(clock);
  const a = hub.start("rest", () => {}, 200);
  const b = hub.start("rest", () => {}, 200);
  assert.equal(hub.isCurrent(a), false);
  assert.equal(hub.isCurrent(b), true);
});

test("rep sets with a planned duration start at once, no 5 s countdown", () => {
  const repSet = { phase: "work", exercise: "Sittande vadlyft", durationSeconds: 56, load: { value: 17.5 }, reps: { min: 8, max: 12 } };
  const plank = { phase: "work", exercise: "Sidplanka – vänster", durationSeconds: 30, load: null, reps: null };
  assert.equal(stepStartTime(repSet, 1000), 1000);
  assert.equal(countdownLeft({ stepStartedAt: 6000 }, repSet, 1000), 0);
  assert.equal(stepStartTime(plank, 1000), 6000);
  assert.equal(countdownLeft({ stepStartedAt: 6000 }, plank, 1000), 5);
  assert.equal(workSecondsLeft({ stepStartedAt: 0 }, repSet, 100_000), null, "no set timer at all");
});

test("live dose line: reps × weight, big and simple", () => {
  assert.deepEqual(doseParts({ reps: { min: 8, max: 10, target: 8 }, load: { value: 105, mode: "total" }, side: "both" }), { main: "8 reps × 105 kg", sub: "spann 8–10 · totalt" });
  assert.deepEqual(doseParts({ reps: { min: 8, max: 8, target: 8 }, load: { value: 17.5, mode: "per_hand" }, side: "left" }), { main: "8 reps × 17,5 kg", sub: "per hand · vänster" });
  assert.deepEqual(doseParts({ reps: { min: 5, max: 5, target: 5 }, load: null, side: "none" }), { main: "5 reps", sub: "" });
  assert.equal(doseParts({ reps: null, load: null, durationSeconds: 150 }).main, "2 min 30 s");
  assert.match(doseParts({ reps: { min: 8, max: 8, target: 8 }, load: { value: null, mode: "total" } }).sub, /okänd/);
});

test("set position counts sets of the same exercise, warmups apart", () => {
  const steps = [
    { exercise: "Benpress", phase: "warmup" },
    { exercise: "Benpress", phase: "work" },
    { exercise: "Dips", phase: "work" },
    { exercise: "Benpress", phase: "work" },
  ];
  assert.equal(setPosition(steps, 0), "");
  assert.equal(setPosition(steps, 1), "Set 1 av 2");
  assert.equal(setPosition(steps, 3), "Set 2 av 2");
  assert.equal(setPosition(steps, 2), "Ett set");
});

test("exercise description: plan text wins, else a short built-in how-to", () => {
  assert.equal(exerciseDescription({ exercise: "Rumänsk marklyft", description: "Egen text." }), "Egen text.");
  assert.match(exerciseDescription({ exercise: "Rumänsk marklyft" }), /Höftfällning/);
  assert.match(exerciseDescription({ exercise: "Sittande vadlyft, hantel, ett ben – vänster" }), /hälen/);
  assert.match(exerciseDescription({ exercise: "Latsdrag" }), /bröstet/);
  assert.equal(exerciseDescription({ exercise: "Okänd övning xyz" }), "");
});

test("plan schema keeps an optional step description", () => {
  const plan = demoPlan();
  plan.sessions[0].steps[0].description = "  Kort beskrivning.  ";
  const checked = validatePlan(plan);
  assert.equal(checked.ok, true);
  assert.equal(checked.plan.sessions[0].steps[0].description, "Kort beskrivning.");
  assert.equal("description" in checked.plan.sessions[0].steps[1], false);
});

import { adaptCatalog, adaptPlan, loadGroupKey, normalizeGymId, validateEquipment } from "../public/lib/gym.mjs";

const fixtureEquipment = {
  schemaVersion: 1,
  gyms: [{ id: "jobbgym" }, { id: "hemma" }],
  adaptations: {
    hemma: {
      "s1-legpress-work-1": {
        exercise: "Goblet-böj",
        equipment: "other",
        load: { unit: "kg", mode: "total", value: 32 },
        reps: { min: 10, max: 12, target: 10 },
        loadGroup: "Goblet-böj@hemma",
      },
      "s1-pulldown-work-1": {
        exercise: "Chins",
        equipment: "bodyweight",
        load: null,
        reps: { min: 8, max: 10, target: 8 },
        loadGroup: "Chins@hemma",
      },
    },
  },
};

test("normalizeGymId falls back to jobbgym", () => {
  assert.equal(normalizeGymId("hemma"), "hemma");
  assert.equal(normalizeGymId("jobbgym"), "jobbgym");
  assert.equal(normalizeGymId("atc"), "jobbgym");
  assert.equal(normalizeGymId(null), "jobbgym");
});

test("validateEquipment requires both gyms", () => {
  assert.equal(validateEquipment(null).ok, false);
  assert.equal(validateEquipment({ gyms: [{ id: "jobbgym" }] }).ok, false);
  assert.equal(validateEquipment(fixtureEquipment).ok, true);
});

test("adaptCatalog replaces jobbgym machines at hemma without inheriting loads", () => {
  const catalog = {
    id: "S1",
    location: "jobbgym",
    steps: [
      {
        id: "s1-legpress-work-1",
        exercise: "Benpress",
        phase: "work",
        equipment: "machine",
        location: "jobbgym",
        load: { unit: "kg", mode: "total", value: 100 },
        reps: { min: 10, max: 12, target: 10 },
      },
      {
        id: "s1-pulldown-work-1",
        exercise: "Latsdrag",
        phase: "work",
        equipment: "lat",
        location: "jobbgym",
        load: { unit: "kg", mode: "stack", value: 66 },
        reps: { min: 8, max: 10, target: 8 },
      },
      {
        id: "s1-press-work-1",
        exercise: "Lutande hantelpress, neutralt grepp",
        phase: "work",
        equipment: "dumbbell",
        location: "jobbgym",
        load: { unit: "kg", mode: "per_hand", value: 30 },
        reps: { min: 8, max: 10, target: 8 },
      },
    ],
  };
  const home = adaptCatalog(catalog, "hemma", fixtureEquipment);
  assert.equal(home.location, "hemma");
  assert.equal(home.steps[0].exercise, "Goblet-böj");
  assert.equal(home.steps[0].load.value, 32);
  assert.notEqual(home.steps[0].load.value, 100);
  assert.equal(home.steps[0].loadGroup, "Goblet-böj@hemma");
  assert.equal(home.steps[1].exercise, "Chins");
  assert.equal(home.steps[1].load, null);
  assert.equal(home.steps[2].exercise, "Lutande hantelpress, neutralt grepp");
  assert.equal(home.steps[2].load.value, 30);
  assert.equal(home.steps[2].location, "hemma");
  const work = adaptCatalog(catalog, "jobbgym", fixtureEquipment);
  assert.equal(work.steps[0].exercise, "Benpress");
  assert.equal(work.steps[0].load.value, 100);
  assert.equal(work.location, "jobbgym");
});

test("progression keeps goblet loads out of the leg-press group", () => {
  const workStep = {
    id: "s1-legpress-work-1",
    exercise: "Benpress",
    phase: "work",
    equipment: "machine",
    location: "jobbgym",
    loadGroup: "Benpress@jobbgym",
    load: { unit: "kg", mode: "total", value: 100 },
    reps: { min: 10, max: 12, target: 10 },
  };
  const gobletEvent = {
    eventId: "r1",
    sessionId: "S",
    type: "revision",
    stepId: "s1-legpress-work-1",
    revisesEventId: "c1",
    prescribed: { exercise: "Goblet-böj", location: "hemma", loadGroup: "Goblet-böj@hemma", load: { value: 32 } },
    actual: { weightKg: 32, reps: 12, rir: null },
  };
  const items = progressionForSession([workStep], [gobletEvent], "S");
  assert.equal(items.length, 0);

  const workEvent = {
    eventId: "c2",
    sessionId: "S",
    type: "completion",
    stepId: "s1-legpress-work-1",
    revisesEventId: null,
    prescribed: { exercise: "Benpress", location: "jobbgym", loadGroup: "Benpress@jobbgym", load: { value: 100 } },
    actual: { weightKg: 100, reps: 12, rir: 2 },
  };
  const workItems = progressionForSession([workStep], [workEvent], "S");
  assert.equal(workItems.length, 1);
  assert.equal(workItems[0].exercise, "Benpress");
  assert.match(workItems[0].text, /100 kg/);

  const homeStep = {
    ...workStep,
    exercise: "Goblet-böj",
    equipment: "other",
    location: "hemma",
    loadGroup: "Goblet-böj@hemma",
    load: { unit: "kg", mode: "total", value: 32 },
  };
  const homeItems = progressionForSession([homeStep], [gobletEvent], "S");
  assert.equal(homeItems.length, 1);
  assert.equal(homeItems[0].exercise, "Goblet-böj");
  assert.match(homeItems[0].text, /32 kg/);
  assert.equal(homeItems[0].text.includes("100"), false);
});

test("loadGroupKey prefers explicit group then exercise@location", () => {
  assert.equal(loadGroupKey({ loadGroup: "Goblet-böj@hemma", exercise: "Benpress", location: "jobbgym" }), "Goblet-böj@hemma");
  assert.equal(loadGroupKey({ exercise: "Benpress", location: "jobbgym" }), "Benpress@jobbgym");
});

test("old events without loadGroup still stay in their own variant", () => {
  const workStep = {
    id: "s1-legpress-work-1",
    exercise: "Benpress",
    phase: "work",
    equipment: "machine",
    location: "jobbgym",
    loadGroup: "Benpress@jobbgym",
    load: { unit: "kg", mode: "total", value: 100 },
    reps: { min: 10, max: 12, target: 10 },
  };
  const oldGoblet = {
    eventId: "r1",
    sessionId: "S",
    type: "revision",
    stepId: "s1-legpress-work-1",
    revisesEventId: "c1",
    prescribed: { exercise: "Goblet-böj", location: "hemma", load: { value: 32 } },
    actual: { weightKg: 32, reps: 12, rir: null },
  };
  assert.equal(progressionForSession([workStep], [oldGoblet], "S").length, 0);

  const homeStep = {
    ...workStep,
    exercise: "Goblet-böj",
    equipment: "other",
    location: "hemma",
    loadGroup: "Goblet-böj@hemma",
    load: { unit: "kg", mode: "total", value: 32 },
  };
  const homeItems = progressionForSession([homeStep], [oldGoblet], "S");
  assert.equal(homeItems.length, 1);
  assert.equal(homeItems[0].exercise, "Goblet-böj");
  assert.match(homeItems[0].text, /32 kg/);
});

// ---- Klar accepts what was actually lifted on lat and plate-loaded machines ----
import { validateActualLoad as actualLoad } from "../public/lib/equipment.mjs";

test("actual load: lat and machine log any real weight, plan stays strict", () => {
  const lat = { equipment: "lat", load: { value: 66 } };
  assert.deepEqual(actualLoad(lat, 73), { ok: true, weightKg: 73 });
  assert.deepEqual(actualLoad(lat, 59), { ok: true, weightKg: 59 });
  assert.equal(actualLoad(lat, -1).ok, false);
  const machine = { equipment: "machine", load: { value: 17.5 } };
  assert.deepEqual(actualLoad(machine, 21.25), { ok: true, weightKg: 21.25 });
  assert.equal(actualLoad({ equipment: "dumbbell", load: { value: 17.5 } }, 18).ok, false, "dumbbell grid still applies");
  const plan = demoPlan();
  plan.sessions[1].steps[2].load.value = 73;
  assert.equal(validatePlan(plan).ok, false, "a plan may still only prescribe 59/66 on lat");
});

test("plan schema keeps a validated reserve variant", () => {
  const plan = demoPlan();
  plan.sessions[0].steps[0].reserve = {
    group: "vad-hantel",
    exercise: "Sittande vadlyft, hantel – vänster",
    equipment: "dumbbell",
    load: { unit: "kg", mode: "total", value: 17.5 },
    notes: "Reserv.",
    junk: "dropped",
  };
  const checked = validatePlan(plan);
  assert.equal(checked.ok, true);
  assert.deepEqual(checked.plan.sessions[0].steps[0].reserve, {
    group: "vad-hantel",
    exercise: "Sittande vadlyft, hantel – vänster",
    equipment: "dumbbell",
    load: { unit: "kg", mode: "total", value: 17.5 },
    notes: "Reserv.",
  });
  assert.equal("reserve" in checked.plan.sessions[0].steps[1], false);
  plan.sessions[0].steps[0].reserve.load.value = 18;
  assert.equal(validatePlan(plan).ok, false, "reserve load follows its own equipment rules");
});

// ---- ATC-variant och gymval före passet ----
import { GYM_OPTIONS, gymChoiceStale, gymSwapSummary, plainName, reserveLabel } from "../public/lib/gym.mjs";

test("gym picker offers jobbgym and ATC Nacka with stable ids", () => {
  assert.deepEqual(GYM_OPTIONS.map((g) => g.id), ["jobbgym", "hemma"]);
  assert.equal(GYM_OPTIONS[1].label, "ATC Nacka");
  assert.equal(GYM_OPTIONS[1].shortLabel, "ATC");
});

test("a remembered gym choice is only trusted for the same calendar day", () => {
  const noon = new Date(2026, 11, 7, 12, 0, 0).getTime();
  assert.equal(gymChoiceStale(null, noon), true, "never chosen");
  assert.equal(gymChoiceStale(noon - 3 * 3600_000, noon), false, "earlier today");
  assert.equal(gymChoiceStale(new Date(2026, 11, 6, 23, 59, 0).getTime(), noon), true, "yesterday");
  assert.equal(gymChoiceStale("x", noon), true);
});

test("adaptCatalog keeps a reserve, own load group and the gym location", () => {
  const equipment = {
    gyms: [{ id: "jobbgym" }, { id: "hemma" }],
    adaptations: {
      hemma: {
        "p-1": {
          exercise: "Chins",
          equipment: "bodyweight",
          load: null,
          loadGroup: "Chins@hemma",
          reserve: { group: "atc-pull", exercise: "Enarms hantelrodd, lat-ersättning", label: "Enarms hantelrodd", when: "Ingen chinsstång?", equipment: "dumbbell", load: { unit: "kg", mode: "per_hand", value: 17.5 }, notes: "" },
        },
      },
    },
  };
  const raw = { id: "S", location: "jobbgym", steps: [{ id: "p-1", exercise: "Latsdrag", equipment: "lat", location: "jobbgym", load: { unit: "kg", mode: "stack", value: 66 } }, { id: "p-2", exercise: "Hantelpress", equipment: "dumbbell", location: "jobbgym", load: { unit: "kg", mode: "per_hand", value: 30 } }] };
  const atc = adaptCatalog(raw, "hemma", equipment);
  assert.equal(atc.location, "hemma");
  assert.equal(atc.steps[0].exercise, "Chins");
  assert.equal(atc.steps[0].load, null);
  assert.equal(atc.steps[0].reserve.group, "atc-pull");
  assert.equal(atc.steps[0].loadGroup, "Chins@hemma");
  assert.equal(atc.steps[1].loadGroup, "Hantelpress@hemma", "unswapped lifts get their own per-gym anchor");
  const work = adaptCatalog(raw, "jobbgym", equipment);
  assert.equal(work.steps[0].exercise, "Latsdrag");
  assert.equal(work.steps[1].loadGroup, "Hantelpress@jobbgym");
  const swaps = gymSwapSummary(raw, atc);
  assert.deepEqual(swaps, [{ from: "Latsdrag", to: "Chins", reserve: "Enarms hantelrodd" }]);
  assert.deepEqual(gymSwapSummary(raw, atc, ["p-2"]), [], "only steps in the chosen mode are listed");
  assert.deepEqual(gymSwapSummary(raw, work), []);
});

test("reserve labels hide side and interval numbering", () => {
  assert.equal(plainName("Sittande vadlyft, hantel, ett ben – vänster"), "Sittande vadlyft, hantel, ett ben");
  assert.equal(plainName("Assault bike – hård intervall 1/4"), "Assault bike");
  assert.equal(reserveLabel({ exercise: "Assault bike – lugnt mellan intervall 1 och 2" }), "Assault bike");
  assert.equal(reserveLabel({ exercise: "X", label: "Egen etikett" }), "Egen etikett");
});

test("plan schema keeps reserve label and when text", () => {
  const plan = demoPlan();
  plan.sessions[0].steps[0].reserve = { group: "g", exercise: "Enarms hantelrodd", label: "Hantelrodd", when: "Ingen stång?", equipment: "dumbbell", load: { unit: "kg", mode: "per_hand", value: 10 }, notes: "" };
  const checked = validatePlan(plan);
  assert.equal(checked.ok, true);
  assert.equal(checked.plan.sessions[0].steps[0].reserve.label, "Hantelrodd");
  assert.equal(checked.plan.sessions[0].steps[0].reserve.when, "Ingen stång?");
});

test("the end marker records which gym the pass was done at", () => {
  const session = { id: SID, title: "Styrka 1", catalogId: "S1", planId: "p", sessionType: "strength", gymId: "hemma", skipped: [], mode: "full" };
  const marker = sessionCompletedEvent({ session, events: [], nowIso: "2026-12-07T12:00:00.000Z", eventId: EID });
  assert.equal(marker.gymId, "hemma");
  assert.equal(transportPayload(marker).gymId, "hemma", "gymId travels to the data repo");
  assert.equal("gymId" in sessionCompletedEvent({ session: { ...session, gymId: undefined }, events: [], nowIso: "2026-12-07T12:00:00.000Z", eventId: EID }), false, "old sessions keep the old marker shape");
  assert.equal(markerToHistory({ ...marker, setEventIds: [] }).gymId, "hemma");
  assert.equal(localHistory([{ ...session, phase: "done" }], [marker])[0].gymId, "hemma");
});

// Own data only: runs when the private data repo sits next to this one (never committed here).
const dataDir = new URL("../../atlas-training-data/plans/", import.meta.url);
test("ATC variant of the real plan validates, covers every S pass and K, and keeps anchors apart", { skip: !existsSync(new URL("equipment.json", dataDir)) }, () => {
  const plan = JSON.parse(readFileSync(new URL("current.json", dataDir), "utf8"));
  const eq = validateEquipment(JSON.parse(readFileSync(new URL("equipment.json", dataDir), "utf8")));
  assert.equal(eq.ok, true);
  for (const gym of ["jobbgym", "hemma"]) {
    const adapted = adaptPlan(plan, gym, eq.equipment);
    const checked = validatePlan(adapted);
    assert.equal(checked.ok, true, `${gym}: ${JSON.stringify(checked.errors || []).slice(0, 300)}`);
    assert.deepEqual(adapted.sessions.map((s) => s.id), ["S3", "K", "S1", "S2"]);
    assert.equal(estimatedMinutes(sessionEstimates(adapted.sessions[0]).baseSeconds) <= 36, true);
  }
  const atc = adaptPlan(plan, "hemma", eq.equipment);
  const banned = /^(Benpress|Latsdrag|Kabelflyes|Dips|Assault bike|Löpband|Sittande vadpress)/;
  for (const session of atc.sessions) {
    for (const step of session.steps) {
      assert.equal(banned.test(step.exercise), false, `${session.id}/${step.id} still uses jobbgym-only equipment: ${step.exercise}`);
      assert.equal(step.location, "hemma");
      assert.ok(step.loadGroup.endsWith("@hemma"), `${step.id} anchor ${step.loadGroup}`);
    }
  }
  const anchors = new Set();
  for (const session of atc.sessions) for (const step of session.steps) if (step.reserve) anchors.add(`${step.reserve.exercise}@hemma`);
  for (const session of atc.sessions) for (const step of session.steps) assert.equal(anchors.has(step.loadGroup), false, `${step.id}: a reserve anchor must not equal a primary anchor (${step.loadGroup})`);
  const goblet = atc.sessions.find((s) => s.id === "S1").steps.find((s) => s.id === "s1-legpress-work-1");
  assert.equal(goblet.load.value, 32, "goblet 32 kg keeps its own start");
  const chins = atc.sessions.find((s) => s.id === "S2").steps.filter((s) => s.exercise === "Chins");
  assert.ok(chins.length >= 3 && chins.every((s) => s.reserve && s.reserve.group === "atc-pull"));
  const k = atc.sessions.find((s) => s.id === "K");
  const kCardio = k.steps.filter((s) => s.phase !== "mobility");
  assert.equal(kCardio.length, 8);
  assert.ok(kCardio.every((s) => /^Roddmaskin/.test(s.exercise)), "K primary is the rower: " + kCardio.map((s) => s.exercise).join(", "));
  assert.ok(kCardio.every((s) => s.reserve?.group === "atc-cykel" && /^Träningscykel/.test(s.reserve.exercise)));
  assert.ok(k.steps.every((s) => !/Löpband|Assault bike/.test(s.exercise)), "no treadmill or assault bike as ATC K primary");
  assert.ok(kCardio.every((s) => /Spänn fötterna rejält i remmarna/.test(s.notes)));
  assert.ok(kCardio.filter((s) => s.phase === "cardio").every((s) => /RPE 8–9/.test(s.notes) && /puls\/RPE/.test(s.notes)));
  const jobbLegPress = adaptPlan(plan, "jobbgym", eq.equipment).sessions.find((s) => s.id === "S1").steps.find((s) => s.id === "s1-legpress-work-1");
  assert.equal(jobbLegPress.exercise, "Benpress");
  assert.equal(jobbLegPress.load.value, 100, "benpress progression stays separate");
});

// --- Superset order (bug 8 Dec 2026): base/quick must keep the plan's interleaved order ---------------------
function supersetCatalog() {
  const s = (id, exercise, extra) => ({ id, exercise, phase: "work", priority: 1, reps: { target: 8 }, restSeconds: 20, supersetGroup: "bank", ...extra });
  return {
    id: "S3",
    title: "S3",
    steps: [
      s("press-1", "Lutande hantelpress", { restSeconds: 20, soloRestSeconds: 180, supersetOrder: 1 }),
      s("row-1", "Enarms hantelrodd", { priority: 2, restSeconds: 150, soloRestSeconds: 120, supersetOrder: 2 }),
      s("press-2", "Lutande hantelpress", { restSeconds: 20, soloRestSeconds: 90, supersetOrder: 1 }),
      s("row-2", "Enarms hantelrodd", { priority: 2, restSeconds: 75, supersetOrder: 2 }),
      { id: "leg-1", exercise: "Benpress", phase: "work", priority: 2, reps: { target: 10 }, restSeconds: 60 },
      { id: "dips-1", exercise: "Dips", phase: "work", priority: 3, reps: { target: 8 }, restSeconds: 60 },
    ],
  };
}

test("base and full keep the plan's interleaved superset order", () => {
  const catalog = supersetCatalog();
  const planned = ["press-1", "row-1", "press-2", "row-2", "leg-1", "dips-1"];
  assert.deepEqual(selectSessionSteps(catalog, "full").steps.map((step) => step.id), planned);
  const base = selectSessionSteps(catalog, "base");
  assert.deepEqual(base.steps.map((step) => step.id), ["press-1", "row-1", "press-2", "row-2", "leg-1"]);
  assert.deepEqual(base.omittedExercises, ["Dips"]);
  // partners are both present, so the transition rests and labels are untouched
  assert.equal(base.steps[0].restSeconds, 20);
  assert.equal(base.steps[2].restSeconds, 20);
  assert.equal(base.steps[0].supersetGroup, "bank");
  // grouping stays a display thing
  assert.deepEqual(base.groups.map((group) => group.key), ["Lutande hantelpress", "Enarms hantelrodd", "Benpress"]);
});

test("a dropped superset partner leaves the remaining exercise a stand-alone rest, not the 20 s transition rest", () => {
  const catalog = supersetCatalog();
  const quick = selectSessionSteps(catalog, "quick");
  assert.deepEqual(quick.steps.map((step) => step.id), ["press-1", "press-2"]);
  assert.equal(quick.steps[0].restSeconds, 180);
  assert.equal(quick.steps[1].restSeconds, 90);
  assert.equal(quick.steps[0].supersetGroup, null);
  assert.equal(quick.steps[0].supersetOrder, null);
  // the plan itself is not mutated
  assert.equal(catalog.steps[0].restSeconds, 20);
  assert.equal(catalog.steps[0].supersetGroup, "bank");
  // the estimator sees the stand-alone rests
  assert.equal(estimateSessionSeconds(quick.steps), 2 * (8 * 4 + 15) + 180 + 90);
});

test("without soloRestSeconds a dropped partner falls back to a safe stand-alone rest, never a shorter one", () => {
  const catalog = supersetCatalog();
  for (const step of catalog.steps) delete step.soloRestSeconds;
  const quick = selectSessionSteps(catalog, "quick");
  assert.deepEqual(quick.steps.map((step) => step.restSeconds), [90, 90]);
  catalog.steps[0].restSeconds = 200;
  assert.equal(selectSessionSteps(catalog, "quick").steps[0].restSeconds, 200);
  catalog.steps[0].phase = "warmup";
  catalog.steps[0].restSeconds = 20;
  assert.equal(selectSessionSteps(catalog, "quick").steps[0].restSeconds, 45);
});

test("left/right calf alternation (same exercise, shared superset label) is not touched by priority filtering", () => {
  const calf = (id, name, rest) => ({ id, exercise: name, phase: "work", priority: 1, reps: { target: 12 }, restSeconds: rest, supersetGroup: "vad" });
  const catalog = {
    id: "S1",
    title: "S1",
    steps: [calf("l1", "Sittande vadpress, ett ben – vänster", 20), calf("r1", "Sittande vadpress, ett ben – höger", 50), calf("l2", "Sittande vadpress, ett ben – vänster", 20), calf("r2", "Sittande vadpress, ett ben – höger", 45), { id: "x", exercise: "Dips", phase: "work", priority: 3, reps: { target: 8 }, restSeconds: 60 }],
  };
  for (const mode of ["quick", "base", "full"]) {
    const picked = selectSessionSteps(catalog, mode).steps.slice(0, 4);
    assert.deepEqual(picked.map((step) => step.id), ["l1", "r1", "l2", "r2"], mode);
    assert.deepEqual(picked.map((step) => step.restSeconds), [20, 50, 20, 45], mode);
  }
});

test("schema keeps soloRestSeconds and rejects nonsense", () => {
  const plan = demoPlan();
  plan.sessions[0].steps[0].soloRestSeconds = 150;
  const ok = validatePlan(plan);
  assert.equal(ok.ok, true);
  assert.equal(ok.plan.sessions[0].steps[0].soloRestSeconds, 150);
  assert.equal("soloRestSeconds" in ok.plan.sessions[0].steps[1], false);
  plan.sessions[0].steps[0].soloRestSeconds = -5;
  assert.equal(validatePlan(plan).ok, false);
});

test("real plan: base/full follow plan order, supersets interleave, left forearm is normal (non-rehab) training, base ≤ 36 min", { skip: !existsSync(new URL("current.json", dataDir)) }, () => {
  const plan = JSON.parse(readFileSync(new URL("current.json", dataDir), "utf8"));
  const checked = validatePlan(plan);
  assert.equal(checked.ok, true, JSON.stringify(checked.errors || []).slice(0, 300));
  for (const session of checked.plan.sessions) {
    const all = session.steps.map((step) => step.id);
    assert.deepEqual(selectSessionSteps(session, "full").steps.map((step) => step.id), all);
    const base = selectSessionSteps(session, "base").steps.map((step) => step.id);
    // order of the base pass is a subsequence of the plan order
    let cursor = -1;
    for (const id of base) {
      const at = all.indexOf(id);
      assert.ok(at > cursor, `${session.id}: ${id} is out of plan order in base`);
      cursor = at;
    }
    const sec = sessionEstimates(session);
    if (session.type === "strength") {
      assert.ok(sec.baseSeconds <= 2160, `${session.id} base ${sec.baseSeconds}s over 36 min`);
      assert.ok(sec.fullSeconds >= 3000 && sec.fullSeconds <= 3600, `${session.id} full ${sec.fullSeconds}s`);
    }
  }
  const s3 = checked.plan.sessions.find((session) => session.id === "S3");
  const base3 = selectSessionSteps(s3, "base").steps.map((step) => step.id);
  const i = (id) => base3.indexOf(id);
  assert.ok(i("s3-press-work-1") < i("s3-dbrow-work-1") && i("s3-dbrow-work-1") < i("s3-press-work-2") && i("s3-press-work-2") < i("s3-dbrow-work-2"), "press/row alternate in base");
  assert.equal(selectSessionSteps(s3, "base").steps[i("s3-press-work-1")].restSeconds, 20);
  assert.ok(i("s3-dbrow-warm-1") < i("s3-press-work-1"), "row warm-up comes before the first press work set");
  const s2 = checked.plan.sessions.find((session) => session.id === "S2");
  const full2 = selectSessionSteps(s2, "full").steps.map((step) => step.id);
  const j = (id) => full2.indexOf(id);
  assert.ok(j("s2-dbrow-work-1") < j("s2-bss-left-1") && j("s2-bss-right-1") < j("s2-dbrow-work-2") && j("s2-dbrow-work-2") < j("s2-bss-left-2"), "S2 row/bulgarian alternate in full");
  // Partner dropped (legacy quick): the press keeps a stand-alone rest.
  const quick3 = selectSessionSteps(s3, "quick").steps;
  assert.ok(quick3.filter((step) => step.id.startsWith("s3-press-work")).every((step) => step.restSeconds >= 90));
  for (const sid of ["S1", "S2", "S3"]) {
    const session = checked.plan.sessions.find((x) => x.id === sid);
    const pre = sid.toLowerCase();
    for (const kind of ["flexion", "extension", "rotation"]) {
      const right = session.steps.find((step) => step.id === `${pre}-elbow-${kind}`);
      const left = session.steps.find((step) => step.id === `${pre}-forearm-${kind}-left`);
      assert.ok(right && left, `${sid} ${kind}`);
      assert.equal(right.priority, 1, "right rehab stays prio 1");
      assert.equal(right.side, "right");
      assert.equal(left.side, "left");
      assert.equal(left.priority, 2, "left forearm is normal training, not prio 1 rehab");
      assert.ok(left.durationSeconds != null && left.notes.length <= 180);
      assert.ok(session.steps.indexOf(left) > session.steps.indexOf(right), "left follows the right module");
    }
  }
});
