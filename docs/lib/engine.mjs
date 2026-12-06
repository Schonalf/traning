import { parseLooseNumber } from "./schema.mjs";
import { validateActualLoad } from "./equipment.mjs";

export function newId() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx".replace(/x/g, () =>
    Math.floor(Math.random() * 16).toString(16)
  );
}

export function buildActual(step, form) {
  const errors = [];
  let weightKg = null;
  if (step.load) {
    const parsed = parseLooseNumber(form.weight);
    if (parsed.empty || !parsed.ok) {
      errors.push("Ange vikt. Tomt fält blir inte 0.");
    } else {
      const checked = validateActualLoad(step, parsed.value);
      if (!checked.ok) errors.push(checked.message);
      else weightKg = checked.weightKg;
    }
  }
  let reps = null;
  if (step.reps) {
    const parsed = parseLooseNumber(form.reps);
    if (parsed.empty || !parsed.ok || !Number.isInteger(parsed.value)) errors.push("Ange hela reps.");
    else if (parsed.value < 0 || parsed.value > 100) errors.push("Reps utanför 0–100.");
    else reps = parsed.value;
  }
  let rir = null;
  // RIR is optional and only kept on strength work sets; never required to save.
  const rirOk = step.phase === "work" && Boolean(step.reps);
  if (rirOk && form.rir != null && String(form.rir).trim() !== "") {
    const parsed = parseLooseNumber(form.rir);
    if (!parsed.ok || !Number.isInteger(parsed.value) || parsed.value < 0 || parsed.value > 10) {
      errors.push("RIR måste vara heltal 0–10 eller tomt.");
    } else rir = parsed.value;
  }
  const elapsedSeconds = Number.isInteger(form.elapsedSeconds) ? Math.max(0, Math.min(7200, form.elapsedSeconds)) : 0;
  return {
    ok: errors.length === 0,
    errors,
    actual: { weightKg, reps, rir, elapsedSeconds },
  };
}

export function completionEvent({ sessionId, step, actual, nowIso, revisesEventId = null, meta = null }) {
  const record = {
    eventId: newId(),
    sessionId,
    type: revisesEventId ? "revision" : "completion",
    stepId: step.id,
    schemaVersion: 1,
    prescribed: {
      exercise: step.exercise,
      phase: step.phase,
      equipment: step.equipment,
      location: step.location,
      side: step.side,
      load: step.load ? { ...step.load } : null,
      reps: step.reps ? { ...step.reps } : null,
      rir: step.rir ?? null,
      durationSeconds: step.durationSeconds ?? null,
      restSeconds: step.restSeconds ?? 0,
      loadGroup: step.loadGroup || (step.exercise && step.location ? `${step.exercise}@${step.location}` : null),
    },
    actual: { ...actual },
    createdAt: nowIso,
    revisesEventId,
  };
  if (meta) {
    record.sessionTitle = meta.sessionTitle || "";
    record.catalogId = meta.catalogId || "";
    record.planId = meta.planId || "";
    record.sessionType = meta.sessionType || "";
    record.planDemo = Boolean(meta.planDemo);
  }
  return record;
}

/** End signal. Revisions added after this record are not written back into it. */
export function sessionCompletedEvent({ session, events, nowIso, eventId }) {
  const setEventIds = (events || [])
    .filter((item) => item.sessionId === session.id && (item.type === "completion" || item.type === "revision"))
    .map((item) => item.eventId);
  const skippedStepIds = [...(session.skipped || [])];
  const unperformed = [...(session.unperformedStepIds || [])];
  const record = {
    eventId,
    sessionId: session.id,
    type: "session_completed",
    schemaVersion: 1,
    sessionTitle: session.title || "",
    catalogId: session.catalogId || "",
    planId: session.planId || "",
    sessionType: session.sessionType || "",
    planDemo: Boolean(session.planDemo),
    ...(session.gymId ? { gymId: String(session.gymId) } : {}),
    completedAt: nowIso,
    outcome: skippedStepIds.length > 0 || setEventIds.length === 0 || unperformed.length > 0 ? "completed_with_skips" : "completed",
    setEventIds,
    skippedStepIds,
  };
  if (session.endedEarly) {
    record.endedEarly = true;
    record.endReason = session.endReason || "time_pressure";
    record.unperformedStepIds = unperformed;
  }
  if (session.mode === "base" || session.mode === "full" || session.mode === "quick") {
    record.mode = session.mode;
  }
  if (session.mode === "base" || session.mode === "quick") {
    record.omittedExercises = [...(session.omittedExercises || [])];
  }
  return record;

}

/** Lead-in before a timed work step (holds, intervals, mobility timers). */
export const COUNTDOWN_MS = 5000;

/** Start time for a step: timed holds start after a 5 s countdown, others at once. */
export function stepStartTime(step, now) {
  return timerKind(step) ? now + COUNTDOWN_MS : now;
}

/** Whole seconds left of the lead-in countdown (5…1), or 0 when the work timer runs. */
export function countdownLeft(session, step, now) {
  if (!session || !timerKind(step) || typeof session.stepStartedAt !== "number") return 0;
  const ms = session.stepStartedAt - now;
  if (ms <= 0) return 0;
  return Math.min(Math.ceil(COUNTDOWN_MS / 1000), Math.ceil(ms / 1000));
}

const STRETCH_RE = /rörlighet|stretch|töj/i;

/**
 * How a timed step ends.
 * - "overtime": stretch/mobility holds may run past zero ("Över tid") until Klar.
 * - "auto": timed work without weight or reps (intervals, 4×4 parts, hangs, planks,
 *   easy warmups) stops at zero, signals and saves itself, then moves on.
 * - "stop": timed holds with a weight but no reps (carries) stop at 00:00 and
 *   wait for Klar so the weight can be confirmed.
 * - null: no timer. Every set counted in reps has no set timer, even when the
 *   plan carries a durationSeconds (that is only a time estimate for the pass).
 *   Only the rest between sets is timed.
 */
export function timerKind(step) {
  if (!step || step.durationSeconds == null) return null;
  if (step.reps) return null;
  if (step.phase === "mobility" || STRETCH_RE.test(String(step.exercise || ""))) return "overtime";
  if (!step.load && !step.reps) return "auto";
  return "stop";
}

/** Seconds of work left (never below 0 unless overtime is allowed). */
export function workSecondsLeft(session, step, now) {
  if (!timerKind(step) || typeof session?.stepStartedAt !== "number") return null;
  const elapsed = now < session.stepStartedAt ? 0 : Math.floor((now - session.stepStartedAt) / 1000);
  const left = step.durationSeconds - Math.min(7200, elapsed);
  return timerKind(step) === "overtime" ? left : Math.max(0, left);
}

export function skippedSession(session, now) {
  const step = session.planSnapshot.steps[session.stepIndex];
  const next = session.stepIndex + 1;
  const done = next >= session.planSnapshot.steps.length;
  return {
    ...session,
    skipped: [...(session.skipped || []), step.id],
    phase: done ? "done" : "step",
    stepIndex: done ? session.stepIndex : next,
    stepStartedAt: done ? session.stepStartedAt : stepStartTime(session.planSnapshot.steps[next], now),
    rest: null,
  };
}

export function advancedAfterRest(session, restState, now) {
  return {
    ...session,
    stepIndex: session.stepIndex + 1,
    phase: "step",
    rest: restState,
    stepStartedAt: stepStartTime(session.planSnapshot.steps[session.stepIndex + 1], now),
  };
}

export function nextIndex(steps, index) {
  const n = index + 1;
  return n >= steps.length ? null : n;
}

/** In-memory atomic stand-in used by the app transaction wrapper and unit tests. */
export function commitAtomic(db, { session, event, outbox }) {
  if (db.failNext) {
    db.failNext = false;
    const error = new Error("persist-failed");
    error.code = "PERSIST";
    throw error;
  }
  if (db.sessions.some((s) => s.id === session.id)) {
    db.sessions = db.sessions.map((s) => (s.id === session.id ? session : s));
  } else db.sessions.push(session);
  db.events.push(event);
  db.outbox.push(outbox);
  return { session, event, outbox };
}

export function createMemoryDb() {
  return { sessions: [], events: [], outbox: [], plans: [], settings: [], failNext: false };
}
