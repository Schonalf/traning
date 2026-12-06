import { demoPlan } from "./lib/demo-plan.mjs";
import { loadModeLabel, sideLabel } from "./lib/equipment.mjs";
import { buildBackup } from "./lib/export.mjs";
import { COUNTDOWN_MS, advancedAfterRest, buildActual, completionEvent, countdownLeft, newId, sessionCompletedEvent, skippedSession, stepStartTime, timerKind, workSecondsLeft } from "./lib/engine.mjs";
import { fetchCompletedMarkers, formatPlanFetchError, formatPlanFetchOk, getContentJson, planPath, validateTarget } from "./lib/github.mjs";
import { DEFAULT_GYM_ID, GYM_OPTIONS, adaptCatalog, adaptPlan, equipmentPath, gymChoiceStale, gymLabel, gymShortLabel, gymSwapSummary, normalizeGymId, plainName, reserveLabel, validateEquipment } from "./lib/gym.mjs";
import { progressionForSession, rirApplies } from "./lib/progression.mjs";
import { localHistory, markerToHistory, mergeHistory, orderedSessions, shortDate, suggestNext } from "./lib/rotation.mjs";
import { elapsedSeconds, formatClock, startRest, tickRest } from "./lib/rest.mjs";
import { DEFAULT_SIGNAL, MIX_NOTES, SOUND_MODES, SOUND_MODE_NOTES, VIBRATE, VOLUME_LABELS, VOLUME_LEVELS, alarmSamples, encodeWav, goSamples, normalizeSignal, preBeepFor, soundsOn, vibrationOn, workEndIsFresh } from "./lib/signal.mjs";
import { createTimerHub } from "./lib/timers.mjs";
import { doseParts, setPosition } from "./lib/live.mjs";
import { exerciseDescription } from "./lib/exercises.mjs";
import { decodePlanFragment, validatePlan } from "./lib/schema.mjs";
import {
  PRIORITY_LABELS,
  endSessionEarly,
  estimatedMinutes,
  prepareSessionSnapshot,
  selectSessionSteps,
  sessionEstimates,
} from "./lib/session-plan.mjs";
import { applySyncResults, flushOutbox, mergeSyncedState, prepareManualRetry, readyToUpload } from "./lib/sync.mjs";

const DB_NAME = "atlas-training-guided";
const app = document.querySelector("#app");

const state = {
  plan: null,
  planMeta: null,
  sessions: [],
  events: [],
  outbox: [],
  active: null,
  token: "",
  tokenSaved: false,
  target: { owner: "", repo: "", branch: "main" },
  view: "home",
  previousView: "home",
  preview: null,
  pause: null,
  persistError: "",
  formError: "",
  settingsError: "",
  settingsOk: "",
  saving: false,
  audio: null,
  signal: { ...DEFAULT_SIGNAL },
  signalOk: "",
  wake: null,
  wakeNote: "",
  fragmentNote: "",
  syncing: false,
  remote: { markers: {}, fetchedAt: null, targetKey: "" },
  remoteStatus: "idle",
  gym: DEFAULT_GYM_ID,
  gymChosenAt: null,
  equipment: null,
};

const APP_VERSION = "2026-12-06-atc-k-rodd";

/** Exactly one live timer (rest or timed hold) at a time. */
const timers = createTimerHub();
globalThis.__atlasActiveTimer = () => timers.active(); // read-only probe for tests

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "class") node.className = value;
    else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value);
    else if (value === true) node.setAttribute(key, "");
    else if (value !== false && value != null) node.setAttribute(key, String(value));
  }
  for (const child of children) {
    if (child == null) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}

function text(tag, value, attrs = {}) {
  return el(tag, attrs, [value]);
}

function kgText(value) {
  if (value == null) return "okänd";
  return String(value).replace(".", ",");
}

function weightLine(step) {
  if (!step.load) return "Ingen yttre vikt";
  return `${kgText(step.load.value)} kg, ${loadModeLabel(step.load.mode)}, ${sideLabel(step.side)}`;
}

function repsLine(step) {
  if (!step.reps) return "Inga reps";
  const { min, max, target } = step.reps;
  return `Reps ${min ?? "–"}–${max ?? "–"}, mål ${target ?? "–"}`;
}

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of ["sessions", "events", "outbox", "plans", "settings"]) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("idb-open"));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error("persist-failed"));
    tx.onerror = () => reject(tx.error || new Error("persist-failed"));
  });
}

async function withDb(storeNames, mode, fn) {
  if (globalThis.__ATLAS_FORCE_PERSIST_FAIL && mode === "readwrite") {
    throw new Error("persist-failed");
  }
  if (globalThis.__ATLAS_FAIL_SYNC_PERSIST && mode === "readwrite" && storeNames.includes("outbox")) {
    throw new Error("persist-failed");
  }
  const db = await openDb();
  const tx = db.transaction(storeNames, mode);
  const stores = Object.fromEntries(storeNames.map((name) => [name, tx.objectStore(name)]));
  await fn(stores);
  await txDone(tx);
}

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function loadAll() {
  const db = await openDb();
  const tx = db.transaction(["sessions", "events", "outbox", "plans", "settings"], "readonly");
  const [sessions, events, outbox, plans, settings] = await Promise.all([
    reqToPromise(tx.objectStore("sessions").getAll()),
    reqToPromise(tx.objectStore("events").getAll()),
    reqToPromise(tx.objectStore("outbox").getAll()),
    reqToPromise(tx.objectStore("plans").getAll()),
    reqToPromise(tx.objectStore("settings").getAll()),
  ]);
  await txDone(tx);
  state.sessions = sessions || [];
  state.events = events || [];
  state.outbox = outbox || [];
  const cached = (plans || []).find((item) => item.id === "current");
  if (cached?.plan) {
    const checked = validatePlan(cached.plan);
    if (checked.ok) {
      state.plan = checked.plan;
      state.planMeta = { validatedAt: cached.validatedAt, source: cached.source || "cache" };
    }
  }
  const tokenRow = (settings || []).find((item) => item.id === "token");
  const targetRow = (settings || []).find((item) => item.id === "target");
  if (tokenRow?.value) {
    state.token = String(tokenRow.value);
    state.tokenSaved = true;
  }
  if (targetRow?.value) state.target = { ...state.target, ...targetRow.value };
  const signalRow = (settings || []).find((item) => item.id === "signal");
  state.signal = normalizeSignal(signalRow?.value);
  const gymRow = (settings || []).find((item) => item.id === "gym");
  state.gym = normalizeGymId(gymRow?.value);
  state.gymChosenAt = typeof gymRow?.chosenAt === "number" ? gymRow.chosenAt : null;
  const cachedEquipment = (plans || []).find((item) => item.id === "equipment");
  if (cachedEquipment?.equipment) {
    const checkedEq = validateEquipment(cachedEquipment.equipment);
    if (checkedEq.ok) state.equipment = checkedEq.equipment;
  }
  const remoteRow = (settings || []).find((item) => item.id === "remoteHistory");
  if (remoteRow?.value?.markers && remoteRow.value.targetKey === targetKey()) state.remote = remoteRow.value;
  state.active = state.sessions.find((item) => item.phase === "step" || item.phase === "rest") || null;
  if (!state.plan) {
    const demo = validatePlan(demoPlan());
    state.plan = demo.plan;
    state.planMeta = { validatedAt: null, source: "demo" };
  }
}

async function saveSession(session) {
  await withDb(["sessions"], "readwrite", async (stores) => {
    stores.sessions.put(session);
  });
  state.active = session.phase === "step" || session.phase === "rest" ? session : null;
  if (session.phase === "done") state.focusId = session.id;
  state.sessions = state.sessions.filter((item) => item.id !== session.id).concat(session);
}

async function atomicWrite(session, events) {
  const list = (Array.isArray(events) ? events : [events]).filter(Boolean);
  const records = list.map((event) => ({ ...event, id: event.eventId, status: "pending", attempts: 0, notBefore: 0 }));
  await withDb(["sessions", "events", "outbox"], "readwrite", async (stores) => {
    stores.sessions.put(session);
    for (const record of records) {
      stores.events.put(record);
      stores.outbox.put({ id: record.eventId, eventId: record.eventId, sessionId: record.sessionId });
    }
  });
  const ids = new Set(records.map((record) => record.id));
  state.events = state.events.filter((item) => !ids.has(item.id)).concat(records);
  state.outbox = state.outbox.filter((item) => !ids.has(item.id)).concat(
    records.map((record) => ({ id: record.eventId, eventId: record.eventId, sessionId: record.sessionId }))
  );
  state.sessions = state.sessions.filter((item) => item.id !== session.id).concat(session);
  state.active = session.phase === "step" || session.phase === "rest" ? session : null;
  if (session.phase === "done") state.focusId = session.id;
}

function markerForFinish(session, extraEvents) {
  if (session.phase !== "done") return null;
  if (state.events.some((item) => item.type === "session_completed" && item.sessionId === session.id)) return null;
  const eventId = session.completionMarkerId || newId();
  session.completionMarkerId = eventId;
  const completedAt = session.completedAt || new Date().toISOString();
  session.completedAt = completedAt;
  return sessionCompletedEvent({
    session,
    events: state.events.concat(extraEvents || []),
    nowIso: completedAt,
    eventId,
  });
}

function currentStep(session = state.active) {
  if (!session) return null;
  return session.planSnapshot.steps[session.stepIndex] || null;
}

function statusMessage() {
  const saved = state.events.length;
  const pending = state.outbox.length;
  const acked = state.events.filter((item) => item.status === "acked").length;
  const offline = typeof navigator !== "undefined" && navigator.onLine === false ? "Offline. Kö finns bara på telefonen. " : "";
  let pause = "";
  if (state.pause === "auth") pause = " Pausad: 401 autentisering.";
  if (state.pause === "permission") pause = " Pausad: 403 behörighet, inte hastighetsgräns.";
  if (state.pause === "public") pause = " Inga skrivningar: målet är inte ett privat repo.";
  if (state.pause === "rate") pause = " Väntar efter hastighetsgräns.";
  const note = state.syncNote ? ` ${state.syncNote}` : "";
  return `${offline}Sparat på telefonen: ${saved}. Väntar på server: ${pending}. Bekräftat av servern: ${acked}.${pause}${note}`;
}

function rirLine(step) {
  if (!rirApplies(step)) return null;
  return text("p", `RIR (valfritt): ${step.rir == null ? "–" : step.rir}`, { class: "muted small", "data-testid": "rir-line" });
}

function phaseLabel(phase) {
  return { warmup: "Uppvärmning", work: "Arbetsset", cardio: "Intervall", recovery: "Återhämtning", mobility: "Rörlighet" }[phase] || phase;
}

function equipmentLabel(equipment) {
  return { barbell: "Skivstång", dumbbell: "Hantel", lat: "Latsdrag", machine: "Maskin", bodyweight: "Kroppsvikt", other: "Annan" }[equipment] || equipment;
}

/*
 * Signals (see lib/signal.mjs for what a web page can do on Android).
 * - "duck": one short (~1.2 s) <audio> clip. Chromium asks Android for
 *   transient, may-duck audio focus, so the music is lowered for about a
 *   second and comes back by itself. Nothing longer than 5 s is ever played.
 * - "mix": Web Audio oscillator, no audio focus: the music is not touched.
 * - "vibrate": navigator.vibrate only. "off": nothing.
 * No MediaSession metadata is set and nothing is played muted to "unlock"
 * audio, so starting a pass never touches the music.
 */
const sounds = { urls: {}, players: {} };

function soundUrl(kind) {
  if (!sounds.urls[kind]) {
    const samples = kind === "alarm" ? alarmSamples() : goSamples();
    sounds.urls[kind] = URL.createObjectURL(new Blob([encodeWav(samples)], { type: "audio/wav" }));
  }
  return sounds.urls[kind];
}

function player(kind) {
  if (typeof globalThis.Audio !== "function" || typeof URL.createObjectURL !== "function") return null;
  let node = sounds.players[kind];
  if (!node) {
    node = new Audio();
    node.preload = "auto";
    node.src = soundUrl(kind);
    node.dataset.sound = kind;
    sounds.players[kind] = node;
  }
  return node;
}

/** Called inside taps: prepares the chosen sound path without playing anything. */
function unlockAudio() {
  if (state.signal.mode === "duck") {
    for (const kind of ["alarm", "go"]) {
      try {
        player(kind);
      } catch {
        /* no <audio> support: fall back to Web Audio when ringing */
      }
    }
  }
  if (state.signal.mode !== "mix") return;
  const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!AC) return;
  try {
    if (!state.audio) state.audio = new AC();
    state.audio.resume?.()?.catch?.(() => {});
  } catch {
    /* Web Audio unavailable */
  }
}

function showAudioNote(message) {
  state.audioNote = message;
  const note = document.querySelector("[data-testid=audio-note]");
  if (note) note.textContent = message;
  else document.querySelector("[data-testid=step-view], [data-testid=rest-view]")?.append(text("p", message, { class: "warn small", "data-testid": "audio-note" }));
}

/** Web Audio notes, scheduled on the audio clock (no setTimeout to leak). */
function mixBeep(kind) {
  unlockAudio();
  const ctx = state.audio;
  if (!ctx) return false;
  try {
    ctx.resume?.()?.catch?.(() => {});
    const peak = 0.5 * (VOLUME_LEVELS[state.signal.volume] ?? 0.65);
    for (const [freq, at, dur] of MIX_NOTES[kind] || MIX_NOTES.go) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const t0 = ctx.currentTime + at;
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(peak, t0 + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + dur + 0.02);
    }
    return true;
  } catch {
    return false;
  }
}

/** kind: "alarm" | "go". */
function playSound(kind) {
  const mode = state.signal.mode;
  if (mode === "mix") {
    globalThis.__signalLog?.push({ sound: `mix-${kind}`, at: Date.now() });
    mixBeep(kind);
    return;
  }
  if (mode !== "duck") return;
  const node = player(kind);
  if (!node) return;
  globalThis.__signalLog?.push({ sound: `duck-${kind}`, at: Date.now() });
  try {
    node.volume = VOLUME_LEVELS[state.signal.volume] ?? 0.65;
    node.currentTime = 0;
    const pending = node.play();
    pending?.catch?.(() => showAudioNote("Webbläsaren stoppade pipet. Tryck en gång på skärmen, eller Testa signal i Inställningar."));
  } catch {
    /* nothing more to try */
  }
}

function vibrate(pattern) {
  if (!vibrationOn(state.signal)) return;
  try {
    if (typeof navigator.vibrate === "function") navigator.vibrate(pattern);
  } catch {
    /* unsupported */
  }
}

/** Timer end: short beep (per mode) plus vibration. */
function ringAlarm(title) {
  globalThis.__signalLog?.push({ kind: "alarm", title, at: Date.now() });
  vibrate(VIBRATE.alarm);
  if (soundsOn(state.signal)) playSound("alarm");
}

function stopAlarm() {
  const node = sounds.players.alarm;
  if (node && !node.paused) {
    node.pause();
    try {
      node.currentTime = 0;
    } catch {
      /* ignore */
    }
  }
}

/** Get-ready 3-2-1: vibration ticks only (ducking music every second is worse). "go" also beeps. */
function tickSignal(kind) {
  globalThis.__signalLog?.push({ kind, at: Date.now() });
  vibrate(kind === "go" ? VIBRATE.go : VIBRATE.tick);
  if (kind === "go" && soundsOn(state.signal)) playSound("go");
  else if (kind === "tick" && state.signal.mode === "mix") mixBeep("tick");
}

async function requestWake() {
  if (!("wakeLock" in navigator) || typeof navigator.wakeLock?.request !== "function") {
    state.wakeNote = "Skärmlås stöds inte. Håll skärmen tänd manuellt under passet.";
    return;
  }
  try {
    const sentinel = await navigator.wakeLock.request("screen");
    state.wake = sentinel;
    state.wakeNote = "";
    sentinel.addEventListener?.("release", () => {
      if (state.wake !== sentinel) return;
      state.wake = null;
      if (state.active && (state.active.phase === "step" || state.active.phase === "rest")) {
        state.wakeNote = "Skärmlåset släpptes. Håll skärmen tänd manuellt tills passet är slut.";
        const node = document.querySelector("[data-testid=wake-note]");
        if (node) node.textContent = state.wakeNote;
      }
    });
  } catch {
    state.wakeNote = "Skärmlås kunde inte begäras. Håll skärmen tänd manuellt.";
  }
}

async function releaseWake() {
  try {
    await state.wake?.release();
  } catch {
    /* already released */
  }
  state.wake = null;
}

function applyFragment() {
  const hash = location.hash || "";
  if (!hash.startsWith("#plan=")) return;
  const clean = `${location.pathname}${location.search}`;
  history.replaceState(null, "", clean);
  const decoded = decodePlanFragment(hash);
  if (!decoded.ok) {
    state.fragmentNote = "Fragmentet avvisades och togs bort.";
    return;
  }
  const checked = validatePlan(decoded.input);
  if (!checked.ok) {
    state.fragmentNote = "Fragmentet avvisades och togs bort.";
    return;
  }
  if (state.active) {
    state.fragmentNote = "Fragmentet validerades men det pågående passet är fastnålat.";
    return;
  }
  state.plan = checked.plan;
  state.planMeta = { validatedAt: new Date().toISOString(), source: "fragment" };
  state.fragmentNote = "Plan från fragment används. Den är inte en personlig rekommendation om den är märkt DEMO.";
}

async function boot() {
  try {
    await loadAll();
  } catch {
    state.persistError = "Lokal lagring gick inte att läsa. Passet kan inte återupptas säkert.";
  }
  applyFragment();
  if (state.active?.phase === "step" && !state.active.stepStartedAt) {
    state.active.stepStartedAt = Date.now();
  }
  // Any tap silences a ringing alarm (Klar included) and keeps audio unlocked,
  // also after a reload in the middle of a pass.
  document.addEventListener("pointerdown", () => {
    stopAlarm();
    unlockAudio();
  }, { capture: true });
  if ("serviceWorker" in navigator) {
    const scopeUrl = new URL("./", import.meta.url);
    navigator.serviceWorker.register(new URL("sw.js", scopeUrl), { scope: scopeUrl.href }).then((reg) => reg.update?.()).catch(() => {});
    // A new version took over: reload once to use it, but never in the middle of a pass.
    const hadController = Boolean(navigator.serviceWorker.controller);
    let reloaded = false;
    navigator.serviceWorker.addEventListener?.("controllerchange", () => {
      if (!hadController || reloaded || state.active) return;
      reloaded = true;
      location.reload();
    });
  }
  render();
  window.addEventListener("hashchange", () => {
    applyFragment();
    if (!state.active) render();
  });
  document.addEventListener("visibilitychange", async () => {
    if (document.visibilityState === "visible" && state.active && state.active.phase !== "done" && state.active.phase !== "abandoned") {
      await requestWake();
    }
    if (document.visibilityState === "visible") flush().catch(() => {});
    render();
  });
  window.addEventListener("online", () => {
    flush().catch(() => {});
    render();
  });
  window.addEventListener("offline", () => render());
  schedule();
  flush().catch(() => {});
  refreshRemoteHistory().catch(() => {});
}

function schedule() {
  const wait = 8000 + Math.floor(Math.random() * 1500);
  setTimeout(async () => {
    if (!document.hidden && state.outbox.length && state.pause !== "auth" && state.pause !== "permission" && state.pause !== "public") {
      await flush().catch(() => {});
    }
    schedule();
  }, wait);
}

function showPersistBanner() {
  let node = document.querySelector("[data-testid=persist-error]");
  if (!node) {
    node = text("p", state.persistError, { class: "warn", "data-testid": "persist-error" });
    app.prepend(node);
    return;
  }
  node.textContent = state.persistError;
}

function targetKey() {
  const t = state.target || {};
  return `${t.owner || ""}/${t.repo || ""}@${t.branch || ""}`;
}

function currentHistory() {
  const remote = Object.values(state.remote?.markers || {}).map(markerToHistory).filter(Boolean);
  return mergeHistory(localHistory(state.sessions, state.events), remote);
}

function currentSuggestion() {
  return suggestNext(state.plan, currentHistory(), { demo: Boolean(state.plan?.demo) });
}

function gymPlan() {
  return adaptPlan(state.plan, state.gym, state.equipment);
}

function gymCatalog(catalog) {
  return adaptCatalog(catalog, state.gym, state.equipment);
}

async function setGym(gymId) {
  if (state.active) return;
  const next = normalizeGymId(gymId);
  state.gym = next;
  state.gymChosenAt = Date.now();
  try {
    await withDb(["settings"], "readwrite", async (stores) => stores.settings.put({ id: "gym", value: next, chosenAt: state.gymChosenAt }));
  } catch {
    state.persistError = "Gymvalet sparades inte lokalt, men gäller tills appen stängs.";
  }
  render();
}

/** Big one-tap picker shown on home and again before Start. Remembers the last choice but asks again each new day. */
function renderGymToggle() {
  const locked = Boolean(state.active);
  const stale = !locked && gymChoiceStale(state.gymChosenAt);
  const buttons = GYM_OPTIONS.map((opt) =>
    el("button", {
      type: "button",
      class: "ghost gym-choice",
      "data-testid": `gym-${opt.id}`,
      "aria-pressed": state.gym === opt.id ? "true" : "false",
      disabled: locked && state.gym !== opt.id,
      onclick: () => setGym(opt.id),
    }, [
      el("strong", { class: "gym-choice-name" }, [opt.label]),
      el("span", { class: "gym-choice-sub" }, [opt.sub || ""]),
    ])
  );
  const note = locked
    ? text("p", `Pågående pass är låst till ${gymLabel(state.active.planSnapshot?.location || state.gym)}. Byter du gym gäller det nästa pass.`, { class: "muted", "data-testid": "gym-locked-note" })
    : stale
      ? text("p", `Senast valt: ${gymLabel(state.gym)}${state.gymChosenAt ? "" : " (standard)"}. Tryck på gymmet du är på nu.`, { class: "warn", "data-testid": "gym-stale" })
      : text("p", state.equipment
        ? `Övningarna följer ${gymLabel(state.gym)}. Vikter ärvs inte mellan gymmen.`
        : "Hämta planen för att få rätt övningar per gym.", { class: "muted", "data-testid": "gym-hint" });
  return el("section", { class: "card gym-toggle-card", "data-testid": "gym-toggle", "data-stale": stale ? "true" : "false" }, [
    text("p", "Var tränar du?", { class: "gym-heading" }),
    el("div", { class: "mode-toggle gym-toggle", role: "group", "aria-label": "Gym" }, buttons),
    note,
  ]);
}

/** Read finished-session markers from the data repo (read-only) and cache them on the phone. */
async function refreshRemoteHistory() {
  if (!state.token || !validateTarget(state.target).ok) return;
  if (state.remoteStatus === "loading") return;
  state.remoteStatus = "loading";
  const key = targetKey();
  const known = state.remote?.targetKey === key ? state.remote.markers || {} : {};
  const got = await fetchCompletedMarkers(fetch, { target: validateTarget(state.target).target, token: state.token, known });
  if (got.kind !== "ok") {
    state.remoteStatus = got.kind === "network" ? "network" : `fel-${got.status || got.kind}`;
  } else {
    state.remote = { markers: got.markers, fetchedAt: new Date().toISOString(), targetKey: key };
    state.remoteStatus = got.failed ? "partial" : "ok";
    try {
      await withDb(["settings"], "readwrite", async (stores) => stores.settings.put({ id: "remoteHistory", value: state.remote }));
    } catch {
      /* cache is optional */
    }
  }
  if (!state.active && state.view === "home" && !state.focusId && !document.querySelector("dialog[open]")) render();
}

function remoteNote() {
  const connected = state.token && validateTarget(state.target).ok;
  const when = state.remote?.fetchedAt ? shortDate(state.remote.fetchedAt) : null;
  if (state.remoteStatus === "loading") return { warn: false, text: "Läser avslutade pass från GitHub …" };
  if (state.remoteStatus === "network") return { warn: true, text: `GitHub nåddes inte. Förslaget bygger på telefonens historik${when ? ` och GitHub-läsning ${when}` : ""}.` };
  if (state.remoteStatus.startsWith("fel-")) return { warn: true, text: `GitHub-historiken kunde inte läsas (${state.remoteStatus.slice(4)}). Förslaget bygger på telefonens historik.` };
  if (state.remoteStatus === "partial") return { warn: true, text: "Några avslutade pass på GitHub kunde inte läsas. Förslaget kan vara fel." };
  if (!connected && !when) return { warn: false, text: "Bygger på telefonens historik. Lägg in token under Inställningar för att även läsa GitHub." };
  if (!connected) return { warn: false, text: `Bygger på telefonens historik och GitHub-läsning ${when}.` };
  return { warn: false, text: `Bygger på telefonens historik och GitHub${when ? ` (läst ${when})` : ""}.` };
}

function renderNextHero(suggestion) {
  const note = remoteNote();
  const demoWarn = state.planMeta?.source === "demo"
    ? text("p", "Obs: DEMO-planen visas. Hämta din riktiga plan under Inställningar.", { class: "warn", "data-testid": "next-demo-warn" })
    : null;
  if (!suggestion.ok) {
    return el("section", { class: "card next-hero next-missing", "data-testid": "next-hero" }, [
      text("p", "Nästa pass", { class: "next-label" }),
      text("p", suggestion.message, { class: "warn", "data-testid": "next-warning" }),
      text("p", "Välj själv i listan nedan. Rotationen är planens ordning.", { class: "muted" }),
      demoWarn,
      text("p", note.text, { class: note.warn ? "warn" : "muted", "data-testid": "next-source" }),
    ]);
  }
  const { catalog, last } = suggestion;
  return el("section", { class: "card next-hero", "data-testid": "next-hero", "data-next": catalog.id }, [
    text("p", "Nästa pass", { class: "next-label" }),
    el("h2", { class: "next-title", "data-testid": "next-title" }, [text("span", catalog.id, { class: "next-id" }), ` ${catalog.title}`]),
    text("p", `Senast avslutat: ${last.title || last.catalogId}, ${shortDate(last.completedAt).replace(/\.$/, "")}.`, { class: "muted", "data-testid": "next-last" }),
    el("button", { class: "klar next-start", type: "button", "data-testid": "next-start", onclick: () => openPreview(catalog) }, [`Starta ${catalog.id}`]),
    text("p", "Öppnar passet. Inget startas förrän du trycker Start.", { class: "muted" }),
    demoWarn,
    note.warn ? text("p", note.text, { class: "warn", "data-testid": "next-source" }) : text("p", note.text, { class: "muted small", "data-testid": "next-source" }),
  ]);
}

function headingTitle() {
  if (state.active?.title) return state.active.title;
  if (state.view === "preview" && state.preview?.catalog?.title) return state.preview.catalog.title;
  const done = state.sessions.find((item) => item.id === state.focusId && item.phase === "done");
  if (done?.title) return done.title;
  return "Atlas träning";
}

function render() {
  timers.stopAll();
  setLivePhase("");
  app.replaceChildren();
  app.append(
    el("header", { class: "top" }, [
      text("h1", headingTitle(), { "data-testid": "title" }),
      el("button", { class: "ghost", type: "button", "data-testid": "nav-settings", onclick: toggleSettings }, [
        state.view === "settings" ? "Stäng" : "Inställningar",
      ]),
    ]),
    text("p", statusMessage(), { class: "status", "data-testid": "sync-status" })
  );
  if (state.persistError) app.append(text("p", state.persistError, { class: "warn", "data-testid": "persist-error" }));
  if (state.view === "settings") return renderSettings();
  if (state.active) return renderSession();
  if (state.view === "preview" && state.preview) return renderPreview();
  if (state.focusId) {
    const done = state.sessions.find((item) => item.id === state.focusId && item.phase === "done");
    if (done) return renderDone(done);
  }
  return renderHome();
}

function toggleSettings() {
  if (state.view === "settings") {
    state.view = state.previousView || "home";
  } else {
    state.previousView = state.view;
    state.view = "settings";
  }
  render();
}

function renderHome() {
  const when = state.planMeta?.validatedAt ? new Date(state.planMeta.validatedAt).toLocaleString("sv-SE") : "inte hämtad";
  const suggestion = currentSuggestion();
  app.append(renderNextHero(suggestion));
  app.append(renderGymToggle());
  app.append(
    el("section", { class: "card" }, [
      text("p", state.plan?.disclaimer || "", { class: "demo-flag", "data-testid": "disclaimer" }),
      text("p", `Källa: ${state.planMeta?.source || "demo"}. Validerad: ${when}.`, { class: "muted", "data-testid": "plan-date" }),
      state.fragmentNote ? text("p", state.fragmentNote, { class: "muted" }) : null,
      text("p", "Låst skärm: ett pip är inte garanterat. Webbläsaren kan tysta ljud när skärmen är låst.", { class: "muted" }),
    ])
  );
  app.append(text("h3", suggestion.ok ? "Alla pass (nästa först)" : "Alla pass", { class: "list-heading" }));
  const adapted = gymPlan();
  for (const session of orderedSessions(adapted, suggestion)) {
    const raw = (state.plan.sessions || []).find((item) => item.id === session.id) || session;
    const isNext = suggestion.ok && suggestion.catalog.id === session.id;
    app.append(
      el("button", {
        class: isNext ? "session-btn is-next" : "session-btn is-other",
        type: "button",
        "data-testid": `start-${session.id}`,
        "data-next": isNext ? "true" : "false",
        onclick: () => openPreview(raw),
      }, [
        el("strong", {}, [
          isNext ? text("span", "Nästa", { class: "next-badge", "data-testid": "next-badge" }) : null,
          session.title,
        ]),
        text("div", `${gymShortLabel(session.location)} · ${session.steps.length} steg · ${isNext ? "tryck för att se passet" : "inte på tur"}`, { class: "muted" }),
      ])
    );
  }
  app.append(text("p", `Version ${APP_VERSION}`, { class: "muted small", "data-testid": "app-version" }));
}

let starting = false;
function openPreview(catalog) {
  if (state.active) return;
  state.preview = { catalog, mode: "base" };
  state.view = "preview";
  state.persistError = "";
  render();
}

function closePreview() {
  state.preview = null;
  state.view = "home";
  render();
}

function setPreviewMode(mode) {
  if (!state.preview) return;
  state.preview = { ...state.preview, mode };
  render();
}

function previewMode(value) {
  if (value === "base" || value === "full" || value === "quick") return value;
  return "base";
}

function stepExtraLines(step) {
  const lines = [];
  if (step.supersetGroup) {
    const part = step.supersetOrder ? ` del ${step.supersetOrder}` : "";
    lines.push(text("p", `Superset${part}. Vila enligt steget och byt inte station mitt i varvet.`, { class: "muted", "data-testid": "step-superset" }));
  }
  if (step.alternative) {
    lines.push(text("p", `Alternativ: ${step.alternative}`, { class: "muted", "data-testid": "step-alternative" }));
  }
  return lines;
}

function previewStepLines(step) {
  const rest = step.restSeconds ? `Vila ${step.restSeconds} s` : "Ingen vila";
  const duration = timerKind(step) ? `Tid ${step.durationSeconds} s` : null;
  return el("div", { class: "step-line", "data-testid": `preview-step-${step.id}` }, [
    text("p", `${phaseLabel(step.phase)}: ${weightLine(step)}. ${duration || repsLine(step)}. ${rest}`),
    step.notes ? text("p", step.notes, { class: "muted" }) : null,
    ...stepExtraLines(step),
  ]);
}

function previewNextLine(catalog) {
  const suggestion = currentSuggestion();
  if (suggestion.ok && suggestion.catalog.id === catalog.id) {
    return text("p", "Nästa pass i rotationen ✓", { class: "ok", "data-testid": "preview-is-next" });
  }
  if (suggestion.ok) {
    return text("p", `Obs: inte nästa pass. Nästa på tur är ${suggestion.catalog.id} ${suggestion.catalog.title}.`, { class: "warn", "data-testid": "preview-not-next" });
  }
  return null;
}

function renderGymSwaps(swaps) {
  if (!swaps.length) return null;
  return el("div", { class: "gym-swaps", "data-testid": "gym-swaps" }, [
    text("p", `Byten på ${gymLabel(state.gym)}`, { class: "gym-swaps-title" }),
    el("ul", {}, swaps.map((swap) => el("li", {}, [`${swap.from} → ${swap.to}${swap.reserve ? ` (reserv: ${swap.reserve})` : ""}`]))),
  ]);
}

function renderPreview() {
  const catalog = gymCatalog(state.preview.catalog);
  const mode = previewMode(state.preview.mode);
  const estimates = sessionEstimates(catalog);
  const selected = selectSessionSteps(catalog, mode);
  const groups = selected.groups;
  const list = el("div", { "data-testid": "preview-exercises" });
  if (!groups.length) {
    const empty = mode === "quick"
      ? "Det äldre snabbpasset har inga kärnövningar i den här planen."
      : mode === "base"
        ? "Baspasset har inga steg med prioritet 1 eller 2."
        : "Passet har inga steg.";
    list.append(text("p", empty, { class: "warn", "data-testid": "preview-empty" }));
  }
  for (const group of groups) {
    const badge = text("span", PRIORITY_LABELS[group.priority] || PRIORITY_LABELS[2], { class: `prio prio-${group.priority}` });
    const block = el("div", { class: "exercise-block", "data-testid": `preview-exercise-${group.key}` }, [
      el("h3", {}, [group.title, badge]),
    ]);
    for (const step of group.steps) block.append(previewStepLines(step));
    list.append(block);
  }
  if ((mode === "base" || mode === "quick") && selected.omittedExercises.length) {
    const label = mode === "quick" ? "Hoppas över" : "Bara i fullpass";
    list.append(
      text(
        "p",
        `${label}: ${selected.omittedExercises.join(", ")}.`,
        { class: "muted", "data-testid": "preview-omitted" }
      )
    );
  }
  const swaps = gymSwapSummary(state.preview.catalog, catalog, selected.steps.map((step) => step.id));
  const canStart = selected.steps.length > 0;
  const startButton = canStart
    ? el("button", { class: "klar", type: "button", "data-testid": "confirm-start", onclick: () => startSession(gymCatalog(state.preview.catalog), { mode }) }, ["Start"])
    : text("p", "Välj ett läge som har steg för att kunna starta.", { class: "warn" });
  const backButton = el("button", { class: "ghost", type: "button", "data-testid": "preview-back", onclick: closePreview }, ["Tillbaka"]);
  const baseLabel = `Baspass (~${estimatedMinutes(estimates.baseSeconds)} min)`;
  const fullLabel = `Fullpass (~${estimatedMinutes(estimates.fullSeconds)} min)`;
  app.append(
    el("section", { class: "card", "data-testid": "preview-view" }, [
      previewNextLine(catalog),
      renderGymToggle(),
      text("p", `Tränar på ${gymLabel(catalog.location)}`, { class: "gym-banner", "data-testid": "preview-gym" }),
      renderGymSwaps(swaps),
      text("p", `${gymLabel(catalog.location)} · ${selected.steps.length} steg i valt läge`, { class: "muted", "data-testid": "preview-meta" }),
      text("p", "Inget pass startas förrän du trycker Start.", { class: "muted" }),
      el("div", { class: "mode-toggle", role: "group", "aria-label": "Passläge" }, [
        el("button", {
          type: "button",
          class: "ghost",
          "data-testid": "mode-base",
          "aria-pressed": mode === "base" ? "true" : "false",
          onclick: () => setPreviewMode("base"),
        }, [baseLabel]),
        el("button", {
          type: "button",
          class: "ghost",
          "data-testid": "mode-full",
          "aria-pressed": mode === "full" ? "true" : "false",
          onclick: () => setPreviewMode("full"),
        }, [fullLabel]),
      ]),
      el("div", { class: "stack preview-actions" }, [startButton, backButton]),
      list,
    ])
  );
}

async function startSession(catalog, { mode = "full" } = {}) {
  if (starting || state.active) return;
  const prepared = prepareSessionSnapshot(catalog, mode);
  if (!prepared.catalog.steps.length) {
    state.persistError = "Inga steg att starta i valt läge.";
    render();
    return;
  }
  starting = true;
  unlockAudio();
  try {
  await requestWake();
  const session = {
    id: newId(),
    catalogId: catalog.id,
    title: catalog.title,
    sessionType: catalog.type,
    planId: state.plan.id,
    planDemo: Boolean(state.plan.demo),
    planSnapshot: structuredClone(prepared.catalog),
    gymId: normalizeGymId(catalog.location),
    stepIndex: 0,
    phase: "step",
    rest: null,
    drafts: {},
    skipped: [],
    stepStartedAt: stepStartTime(prepared.catalog.steps[0], Date.now()),
    revisions: {},
    mode: prepared.mode,
    omittedExercises: prepared.omittedExercises,
  };
  try {
    await saveSession(session);
    state.persistError = "";
    state.preview = null;
    state.view = "home";
  } catch {
    state.persistError = "Kunde inte spara passet lokalt. Inget startades.";
    state.active = null;
  }
  } finally {
    starting = false;
  }
  render();
}

/** Full-screen colour for the live view: "work" (green), "ready" (amber), "rest" (blue), "" (normal). */
function setLivePhase(phase) {
  if (document.body.dataset.phase !== phase) document.body.dataset.phase = phase;
}

function moreActions(buttons) {
  return el("details", { class: "more-actions", "data-testid": "more-actions" }, [
    text("summary", "Fler val"),
    el("div", { class: "stack" }, buttons),
  ]);
}

function planNotes(step, { withAlternative = true } = {}) {
  const lines = [
    step.notes ? text("p", step.notes, { "data-testid": "step-notes" }) : null,
    rirLine(step),
    step.supersetGroup ? text("p", `Superset${step.supersetOrder ? ` del ${step.supersetOrder}` : ""}. Byt inte station mitt i varvet.`, { "data-testid": "step-superset" }) : null,
    withAlternative && step.alternative ? text("p", `Alternativ: ${step.alternative}`, { "data-testid": "step-alternative" }) : null,
    text("p", `Plats: ${step.location ? (normalizeGymId(step.location) === step.location ? gymLabel(step.location) : step.location) : "–"}. Vikt: ${weightLine(step)}. ${repsLine(step)}.`, { "data-testid": "prescribed" }),
  ].filter(Boolean);
  return el("details", { class: "plan-notes", "data-testid": "plan-notes" }, [text("summary", "Planens anteckningar"), ...lines]);
}

function liveMeta(session, step) {
  const steps = session.planSnapshot.steps;
  return el("p", { class: "live-meta", "data-testid": "live-meta" }, [
    text("span", phaseLabel(step.phase), { class: "chip", "data-testid": "phase-chip" }),
    ` ${[setPosition(steps, session.stepIndex), equipmentLabel(step.equipment), `steg ${session.stepIndex + 1}/${steps.length}`].filter(Boolean).join(" · ")}`,
  ]);
}

/**
 * Reserve variant (e.g. the seated calf machine is taken: dumbbell on the knee).
 * Swaps this and every later step of the same reserve group in the pass
 * snapshot. The swapped steps log under their own exercise name, so their
 * load history (progression anchor) never mixes with the main variant.
 */
function reserveSwap(fromIndex, toReserve) {
  const session = state.active;
  const steps = session.planSnapshot.steps;
  const first = steps[fromIndex];
  const group = toReserve ? first?.reserve?.group : first?.reserveOf?.group;
  if (!group) return null;
  const next = steps.map((step, i) => {
    if (i < fromIndex) return step;
    if (toReserve && step.reserve?.group === group) {
      const { reserve, ...main } = step;
      return {
        ...main,
        exercise: reserve.exercise,
        equipment: reserve.equipment,
        load: reserve.load ? { ...reserve.load } : null,
        notes: reserve.notes || main.notes,
        alternative: null,
        description: "",
        loadGroup: `${reserve.exercise}@${main.location}`,
        reserveOf: { group, step },
      };
    }
    if (!toReserve && step.reserveOf?.group === group) return step.reserveOf.step;
    return step;
  });
  const drafts = { ...session.drafts };
  for (let i = fromIndex; i < steps.length; i += 1) if (next[i] !== steps[i]) delete drafts[steps[i].id];
  return { ...session, drafts, planSnapshot: { ...session.planSnapshot, steps: next } };
}

async function toggleReserve(fromIndex, toReserve) {
  if (!state.active || state.saving) return;
  const candidate = reserveSwap(fromIndex, toReserve);
  if (!candidate) return;
  try {
    await saveSession(candidate);
  } catch {
    state.persistError = "Kunde inte byta variant. Passet är oförändrat.";
  }
  render();
}

function reserveButton(step, index) {
  if (step?.reserve) {
    return el("button", { class: "ghost reserve-btn", type: "button", "data-testid": "use-reserve", onclick: () => toggleReserve(index, true) }, [`${step.reserve.when || "Upptagen?"} Kör reserv: ${reserveLabel(step.reserve)}`]);
  }
  if (step?.reserveOf) {
    return el("button", { class: "ghost reserve-btn", type: "button", "data-testid": "undo-reserve", onclick: () => toggleReserve(index, false) }, [`Tillbaka till ${plainName(step.reserveOf.step.exercise)}`]);
  }
  return null;
}

function renderSession() {
  const session = state.active;
  if (session.phase === "rest") return renderRest();
  const step = currentStep(session);
  if (!step) return renderDone();
  const kind = timerKind(step);
  const left = kind ? countdownLeft(session, step, Date.now()) : 0;
  setLivePhase(left ? "ready" : "work");
  const dose = doseParts(step);
  const description = exerciseDescription(step);
  const card = el("section", { class: "live live-work", "data-testid": "step-view" }, [
    text("p", left ? "GÖR DIG REDO" : "TRÄNA", { class: "phase-banner", "data-testid": "phase-banner" }),
    liveMeta(session, step),
    text("h2", step.exercise, { class: "live-exercise", "data-testid": "exercise" }),
    text("p", dose.main, { class: "live-dose", "data-testid": "dose" }),
    dose.sub ? text("p", dose.sub, { class: "live-dose-sub", "data-testid": "dose-sub" }) : null,
  ]);
  if (kind) {
    card.append(
      text("p", left ? "Tiden startar om" : "Tiden går", { class: "countdown-label", "data-testid": "countdown-label" }),
      text("p", left ? String(left) : liveDurationText(session, step), { class: left ? "clock countdown" : "clock", "data-testid": "duration-clock", "data-countdown": String(left) })
    );
  }
  card.append(el("button", { class: "klar live-klar", type: "button", "data-testid": "klar", onclick: () => openDialog() }, ["KLAR"]));
  if (description) card.append(text("p", description, { class: "live-desc", "data-testid": "exercise-description" }));
  if (step.reserveOf) card.append(text("p", "Reserv – eget ankare, huvudövningens kilo gäller inte.", { class: "small reserve-note", "data-testid": "reserve-active" }));
  const reserve = reserveButton(step, session.stepIndex);
  if (reserve) card.append(reserve);
  card.append(planNotes(step));
  if (kind) {
    const hint = kind === "overtime"
      ? "Stretch: tiden får gå över. Tryck Klar när du är färdig."
      : kind === "auto"
        ? "Vid noll sparas steget och appen går vidare själv. Klar avslutar tidigare."
        : "Tiden stannar på noll. Tryck Klar och bekräfta vikten.";
    card.append(text("p", hint, { class: "muted small", "data-testid": "timer-hint", "data-kind": kind }));
  }
  card.append(moreActions([
    kind ? el("button", { class: "ghost", type: "button", "data-testid": "restart-countdown", onclick: restartCountdown }, ["Starta om tiden (5 s nedräkning)"]) : null,
    el("button", { class: "ghost", type: "button", "data-testid": "skip", onclick: skipStep }, ["Hoppa över utan att markera klar"]),
    el("button", { class: "ghost", type: "button", "data-testid": "abandon", onclick: abandon }, ["Avbryt pass"]),
    el("button", { class: "ghost end-early", type: "button", "data-testid": "end-early", onclick: openEndEarlyDialog }, ["Avsluta passet nu (tidsnöd)"]),
  ]));
  if (state.wakeNote) card.append(text("p", state.wakeNote, { class: "warn small", "data-testid": "wake-note" }));
  if (state.audioNote) card.append(text("p", state.audioNote, { class: "warn small", "data-testid": "audio-note" }));
  app.append(card);
  if (kind) armDuration();
}

/** Timed holds only (planks, intervals, stretches). Sets counted in reps have no set timer. */
function armDuration() {
  let shown = countdownLeft(state.active, currentStep(), Date.now());
  timers.start("work", () => {
    const node = document.querySelector("[data-testid=duration-clock]");
    const label = document.querySelector("[data-testid=countdown-label]");
    const banner = document.querySelector("[data-testid=phase-banner]");
    const step = currentStep();
    if (!node || !step || !state.active || state.active.phase !== "step" || !timerKind(step)) {
      timers.stopAll();
      return;
    }
    const left = countdownLeft(state.active, step, Date.now());
    if (left !== shown) {
      const previous = shown;
      shown = left;
      if (left > 0 && preBeepFor(left) && previous > left) tickSignal("tick");
      else if (left === 0 && previous > 0) tickSignal("go");
    }
    setLivePhase(left ? "ready" : "work");
    if (banner) banner.textContent = left ? "GÖR DIG REDO" : "TRÄNA";
    node.dataset.countdown = String(left);
    node.className = left ? "clock countdown" : "clock";
    node.textContent = left ? String(left) : liveDurationText(state.active, step);
    const remaining = left ? null : workSecondsLeft(state.active, step, Date.now());
    if (remaining != null && remaining <= 0) {
      node.dataset.ended = "true";
      onWorkTimerZero(state.active, step);
      return;
    }
    if (label) label.textContent = left ? "Tiden startar om" : "Tiden går";
  }, 100);
}

async function restartCountdown() {
  if (!state.active || state.active.phase !== "step") return;
  unlockAudio();
  const session = { ...state.active, stepStartedAt: Date.now() + COUNTDOWN_MS };
  try {
    await saveSession(session);
  } catch {
    state.persistError = "Kunde inte spara omstarten. Tiden är oförändrad.";
  }
  render();
}

function liveDurationText(session, step) {
  const left = workSecondsLeft(session, step, Date.now());
  if (left >= 0) return formatClock(left * 1000);
  return `Över tid ${formatClock(-left * 1000)}`;
}

let endSignaledFor = "";
function timerEndKey(session) {
  return `${session.id}:${session.stepIndex}:${session.stepStartedAt}`;
}

/** Called by the step timer once the work time reaches zero. */
function onWorkTimerZero(session, step) {
  const key = timerEndKey(session);
  if (endSignaledFor === key) return;
  endSignaledFor = key;
  const kind = timerKind(step);
  if (workEndIsFresh(workSecondsLeft(session, step, Date.now()))) {
    ringAlarm(kind === "auto" ? "Tiden är slut – går vidare" : kind === "stop" ? "Tiden är slut – tryck Klar" : "Tiden är nådd");
  }
  const label = document.querySelector("[data-testid=countdown-label]");
  if (kind === "auto") {
    if (label) label.textContent = "Tiden är slut – går vidare";
    autoCompleteTimed(step).catch(() => {});
  } else if (kind === "stop") {
    if (label) {
      label.textContent = "Tiden är slut – tryck Klar";
      label.className = "countdown-label done";
    }
  } else if (label) {
    label.textContent = "Övertid – förläng gärna stretchen";
  }
}

/** Save an auto-ending timed step (no weight, no reps) and move on, like Klar. */
async function autoCompleteTimed(step) {
  if (state.saving || !state.active || state.active.phase !== "step" || currentStep() !== step) return;
  if (document.querySelector("dialog[open]")) return; // the Klar dialog wins
  state.saving = true;
  const built = buildActual(step, { weight: "", reps: "", rir: "", elapsedSeconds: step.durationSeconds });
  if (!built.ok) {
    state.saving = false;
    return;
  }
  const event = completionEvent({
    sessionId: state.active.id,
    step,
    actual: built.actual,
    nowIso: new Date().toISOString(),
    meta: {
      sessionTitle: state.active.title,
      catalogId: state.active.catalogId,
      planId: state.active.planId,
      sessionType: state.active.sessionType,
      planDemo: state.active.planDemo,
    },
  });
  const next = state.active.stepIndex + 1;
  const hasNext = next < state.active.planSnapshot.steps.length;
  const useRest = hasNext && (step.restSeconds || 0) > 0;
  const session = {
    ...state.active,
    phase: useRest ? "rest" : hasNext ? "step" : "done",
    stepIndex: useRest ? state.active.stepIndex : hasNext ? next : state.active.stepIndex,
    rest: useRest ? startRest(Date.now(), step.restSeconds) : null,
    stepStartedAt: useRest ? state.active.stepStartedAt : hasNext ? stepStartTime(state.active.planSnapshot.steps[next], Date.now()) : Date.now(),
    revisions: { ...state.active.revisions, [step.id]: event.eventId },
  };
  const bundle = [event];
  if (session.phase === "done") {
    const marker = markerForFinish(session, [event]);
    if (marker) bundle.push(marker);
  }
  try {
    await atomicWrite(session, bundle);
    state.persistError = "";
    if (session.phase === "done") await releaseWake();
  } catch {
    state.persistError = "Steget kunde inte sparas automatiskt. Tryck Klar.";
  } finally {
    state.saving = false;
  }
  render();
  flush().catch(() => {});
}

function prefill(step) {
  const revision = state.revisionOf?.step?.id === step.id ? state.revisionOf.event.actual : null;
  if (revision) {
    return {
      weight: revision.weightKg == null ? "" : kgText(revision.weightKg),
      reps: revision.reps == null ? "" : String(revision.reps),
      rir: revision.rir == null ? "" : String(revision.rir),
    };
  }
  const draft = state.active.drafts?.[step.id] || {};
  const weight = draft.weight != null ? draft.weight : step.load?.value == null ? "" : kgText(step.load.value);
  const reps = draft.reps != null ? draft.reps : step.reps?.target == null ? "" : String(step.reps.target);
  // RIR is never prefilled from the plan: an empty field means "not estimated".
  const rir = draft.rir != null ? draft.rir : "";
  return { weight, reps, rir };
}

function openDialog(forcedStep = null, forcedSession = null) {
  const step = forcedStep || currentStep();
  if (forcedSession) state.active = forcedSession;
  if (!step || state.saving) return;
  // While the Klar dialog covers the screen no timer may run behind it.
  timers.stopAll();
  state.formError = "";
  const values = prefill(step);
  const dialog = el("dialog", { "data-testid": "klar-dialog" });
  const weight = el("input", { id: "actual-weight", "data-testid": "actual-weight", type: "text", inputmode: "decimal", value: values.weight, autocomplete: "off" });
  const reps = el("input", { id: "actual-reps", "data-testid": "actual-reps", type: "text", inputmode: "numeric", value: values.reps, autocomplete: "off" });
  const rir = el("input", { id: "actual-rir", "data-testid": "actual-rir", type: "text", inputmode: "numeric", value: values.rir, autocomplete: "off" });
  const error = text("p", "", { class: "warn", "data-testid": "form-error" });
  const elapsed = elapsedSeconds(state.active.stepStartedAt, Date.now());
  dialog.append(...[
    text("h2", `Utfört – ${step.exercise}`),
    text("p", `Föreskrivet: ${weightLine(step)}. ${repsLine(step)}.`, { class: "muted small" }),
    step.load ? el("label", {}, ["Utförd vikt (kg)", weight]) : text("p", "Ingen vikt på det här steget."),
    step.reps ? el("label", {}, ["Utförda reps", el("div", { class: "stepper" }, [
      el("button", { class: "ghost step-btn", type: "button", "data-testid": "reps-minus", "aria-label": "En rep färre", onclick: () => bumpReps(reps, -1) }, ["−"]),
      reps,
      el("button", { class: "ghost step-btn", type: "button", "data-testid": "reps-plus", "aria-label": "En rep till", onclick: () => bumpReps(reps, 1) }, ["+"]),
    ])]) : null,
    rirApplies(step)
      ? el("details", { class: "rir-details", "data-testid": "rir-details" }, [
          text("summary", "RIR (valfritt, behövs inte)"),
          el("label", {}, ["Utförd RIR", rir]),
        ])
      : null,
    error,
    el("button", { class: "confirm", type: "button", "data-testid": "confirm", onclick: () => confirmDialog(dialog, { weight, reps, rir }) }, ["Spara"]),
    el("button", { class: "ghost", type: "button", "data-testid": "dialog-cancel", onclick: () => dialog.close() }, ["Stäng utan att spara"]),
    text("p", `Förfluten tid: ${elapsed} s. Okänd vikt lämnas tom, inte 0. Komma fungerar som decimal.`, { class: "muted small", "data-testid": "elapsed" })
  ].filter(Boolean));
  document.body.append(dialog);
  dialog.showModal();
  const persistDraft = () => {
    if (state.revisionOf) return;
    state.active.drafts = {
      ...state.active.drafts,
      [step.id]: { weight: weight.value, reps: reps.value, rir: rir.value },
    };
    saveSession(state.active).catch(() => {
      state.persistError = "Utkastet kunde inte sparas.";
      render();
    });
  };
  weight.addEventListener("input", persistDraft);
  reps.addEventListener("input", persistDraft);
  rir.addEventListener("input", persistDraft);
  dialog.addEventListener("close", () => {
    dialog.remove();
    if (!state.revisionOf) {
      if (state.active) render(); // re-arm the visible view (and its timer, if any)
      return;
    }
    state.revisionOf = null;
    state.saving = false;
    if (state.active && state.active.phase !== "step" && state.active.phase !== "rest") {
      state.focusId = state.active.id;
      state.active = null;
    }
    render();
  });
}

async function confirmDialog(dialog, fields) {
  if (state.saving) return;
  state.saving = true;
  const button = dialog.querySelector("[data-testid=confirm]");
  button.disabled = true;
  const revising = Boolean(state.revisionOf);
  const step = revising ? state.revisionOf.step : currentStep();
  const elapsed = revising ? state.revisionOf.event.actual?.elapsedSeconds || 0 : elapsedSeconds(state.active.stepStartedAt, Date.now());
  const built = buildActual(step, {
    weight: fields.weight.value,
    reps: fields.reps.value,
    rir: fields.rir.value,
    elapsedSeconds: elapsed,
  });
  if (!built.ok) {
    dialog.querySelector("[data-testid=form-error]").textContent = built.errors.join(" ");
    state.saving = false;
    button.disabled = false;
    return;
  }
  const revises = revising ? state.revisionOf.event.eventId : null;
  const event = completionEvent({
    sessionId: state.active.id,
    step,
    actual: built.actual,
    nowIso: new Date().toISOString(),
    revisesEventId: revises,
    meta: {
      sessionTitle: state.active.title,
      catalogId: state.active.catalogId,
      planId: state.active.planId,
      sessionType: state.active.sessionType,
      planDemo: state.active.planDemo,
    },
  });
  const next = state.active.stepIndex + 1;
  const hasNext = next < state.active.planSnapshot.steps.length;
  const useRest = !revising && hasNext && (step.restSeconds || 0) > 0;
  const drafts = { ...state.active.drafts };
  delete drafts[step.id];
  const session = revising
    ? { ...state.active, revisions: { ...state.active.revisions, [step.id]: event.eventId } }
    : {
        ...state.active,
        drafts,
        phase: useRest ? "rest" : hasNext ? "step" : "done",
        stepIndex: useRest ? state.active.stepIndex : hasNext ? next : state.active.stepIndex,
        rest: useRest ? startRest(Date.now(), step.restSeconds) : null,
        stepStartedAt: useRest ? state.active.stepStartedAt : hasNext ? stepStartTime(state.active.planSnapshot.steps[next], Date.now()) : Date.now(),
        revisions: { ...state.active.revisions, [step.id]: event.eventId },
      };
  const bundle = [event];
  if (!revising && session.phase === "done") {
    const marker = markerForFinish(session, [event]);
    if (marker) bundle.push(marker);
  }
  try {
    await atomicWrite(session, bundle);
    state.persistError = "";
    state.saving = false;
    state.revisionOf = null;
    if (session.phase === "done") await releaseWake();
    dialog.close();
    render();
    flush().catch(() => {});
  } catch {
    state.saving = false;
    button.disabled = false;
    state.persistError = "Sparningen misslyckades. Steget är kvar och inget räknades som klart.";
    dialog.querySelector("[data-testid=form-error]").textContent = state.persistError;
  }
}

async function skipStep() {
  if (state.saving) return;
  state.saving = true;
  const next = skippedSession(state.active, Date.now());
  try {
    if (next.phase === "done") {
      const marker = markerForFinish(next, []);
      await atomicWrite(next, marker ? [marker] : []);
      await releaseWake();
    } else {
      await saveSession(next);
    }
    state.persistError = "";
  } catch {
    state.persistError = "Kunde inte spara överhoppningen. Steget är oförändrat.";
  } finally {
    state.saving = false;
  }
  render();
}

async function abandon() {
  const next = { ...state.active, phase: "abandoned" };
  try {
    await saveSession(next);
    await releaseWake();
    state.active = null;
    state.persistError = "";
  } catch {
    state.persistError = "Kunde inte spara avbrottet. Passet är kvar.";
  }
  render();
}

function bumpReps(input, delta) {
  const current = Number.parseInt(input.value, 10);
  const next = Math.max(0, Math.min(100, (Number.isFinite(current) ? current : 0) + delta));
  input.value = String(next);
  input.dispatchEvent(new Event("input"));
}

function openEndEarlyDialog() {
  if (!state.active || state.saving) return;
  timers.stopAll();
  const dialog = el("dialog", { "data-testid": "end-early-dialog" });
  dialog.append(
    text("h2", "Avsluta passet nu?"),
    text("p", "Det räknas som tidsnöd. Utförda set sparas och resten markeras som inte utförda.", { class: "muted" }),
    el("button", { class: "end-early", type: "button", "data-testid": "confirm-end-early", onclick: () => confirmEndEarly(dialog) }, ["Avsluta nu"]),
    el("button", { class: "ghost", type: "button", "data-testid": "cancel-end-early", onclick: () => dialog.close() }, ["Fortsätt passet"])
  );
  document.body.append(dialog);
  dialog.addEventListener("close", () => {
    dialog.remove();
    render();
  });
  dialog.showModal();
}

async function confirmEndEarly(dialog) {
  if (!state.active || state.saving) return;
  state.saving = true;
  const button = dialog.querySelector("[data-testid=confirm-end-early]");
  if (button) button.disabled = true;
  const next = endSessionEarly(state.active, new Date().toISOString());
  const marker = markerForFinish(next, []);
  try {
    await atomicWrite(next, marker ? [marker] : []);
    await releaseWake();
    state.persistError = "";
    state.saving = false;
    dialog.close();
    render();
    flush().catch(() => {});
  } catch {
    state.saving = false;
    if (button) button.disabled = false;
    state.persistError = "Kunde inte avsluta passet. Det är kvar.";
    render();
  }
}

const REST_SOON_MS = 5000;
let restBusy = false;
function renderRest() {
  const session = state.active;
  const nextStep = session.planSnapshot.steps[session.stepIndex + 1];
  setLivePhase("rest");
  const clock = text("p", "", { class: "rest-clock", "data-testid": "rest-clock" });
  const fill = el("div", { class: "rest-bar-fill", "data-testid": "rest-bar" });
  const banner = text("p", "VILA", { class: "phase-banner", "data-testid": "phase-banner" });
  const dose = doseParts(nextStep);
  const description = exerciseDescription(nextStep);
  const card = el("section", { class: "live live-rest", "data-testid": "rest-view" }, [
    banner,
    clock,
    el("div", { class: "rest-bar" }, [fill]),
    el("div", { class: "rest-next", "data-testid": "rest-next" }, [
      text("p", ["Nästa", phaseLabel(nextStep.phase), setPosition(session.planSnapshot.steps, session.stepIndex + 1)].filter(Boolean).join(" · "), { class: "rest-next-label" }),
      text("h3", nextStep.exercise, { class: "rest-next-exercise", "data-testid": "next-exercise" }),
      text("p", dose.main, { class: "rest-next-dose", "data-testid": "next-dose" }),
      dose.sub ? text("p", dose.sub, { class: "small" }) : null,
      description ? text("p", description, { class: "live-desc", "data-testid": "next-description" }) : null,
      nextStep.alternative ? text("p", `Alternativ: ${nextStep.alternative}`, { class: "small", "data-testid": "step-alternative" }) : null,
      reserveButton(nextStep, session.stepIndex + 1),
    ]),
    moreActions([
      el("button", { class: "ghost end-early", type: "button", "data-testid": "end-early", onclick: openEndEarlyDialog }, ["Avsluta passet nu (tidsnöd)"]),
    ]),
    state.audioNote ? text("p", state.audioNote, { class: "warn small", "data-testid": "audio-note" }) : null,
  ]);
  app.append(card);
  const paint = async (token) => {
    if (restBusy || !timers.isCurrent(token) || !state.active || state.active.phase !== "rest") return;
    restBusy = true;
    try {
      const before = state.active.rest;
      const decision = tickRest(before, Date.now(), { visible: document.visibilityState === "visible" });
      clock.textContent = formatClock(decision.displayMs);
      const total = before?.durationMs || 0;
      fill.style.width = total > 0 ? `${Math.max(0, Math.min(100, (decision.displayMs / total) * 100))}%` : "0%";
      const soon = !decision.advance && decision.displayMs <= REST_SOON_MS;
      card.classList.toggle("rest-soon", soon);
      banner.textContent = soon ? "GÖR DIG REDO" : "VILA";
      const changed = decision.state.deadline !== before.deadline || decision.state.signaled !== before.signaled;
      if (changed && !decision.advance) {
        try {
          await saveSession({ ...state.active, rest: decision.state });
        } catch {
          state.persistError = "Kunde inte spara vilan. Timern stannar tills lagringen fungerar.";
          showPersistBanner();
          return;
        }
      }
      if (decision.advance) {
        if (!timers.isCurrent(token)) return;
        timers.stopAll(); // this rest is over: nothing may tick or ring for it again
        try {
          await saveSession(advancedAfterRest(state.active, decision.state, Date.now()));
        } catch {
          state.persistError = "Kunde inte gå vidare efter vilan. Steget är oförändrat.";
          showPersistBanner();
          render();
          return;
        }
        if (decision.beep) ringAlarm("Vilan är slut");
        render();
      }
    } finally {
      restBusy = false;
    }
  };
  const token = timers.start("rest", (t) => paint(t), 200);
  paint(token);
}

function doneNextLine() {
  const suggestion = currentSuggestion();
  if (!suggestion.ok) return null;
  return text("p", `Nästa gång: ${suggestion.catalog.id} ${suggestion.catalog.title}`, { class: "ok", "data-testid": "done-next" });
}

function progressionBlock(session) {
  if (!session?.planSnapshot) return null;
  const items = progressionForSession(session.planSnapshot.steps, state.events, session.id);
  if (!items.length) return null;
  const list = el("ul", { "data-testid": "progression-list" });
  for (const item of items) {
    list.append(el("li", { "data-decision": item.decision, "data-testid": "progression-row" }, [text("strong", item.exercise), ` – ${item.text}`]));
  }
  return el("div", { class: "progression", "data-testid": "progression" }, [
    text("h3", "Nästa gång (efter vikt × reps)"),
    text("p", "Bygger på utförda reps och vikt, inte på RIR.", { class: "muted small" }),
    list,
  ]);
}

function renderDone(session) {
  const events = state.events.filter((item) => item.sessionId === session?.id && (item.type === "completion" || item.type === "revision"));
  const list = el("ul", { "data-testid": "done-list" });
  for (const event of events) {
    const item = el("li", {
      "data-testid": "event-row",
      "data-type": event.type,
      "data-step": event.stepId,
      "data-event": event.eventId,
      "data-revises": event.revisesEventId || "",
    }, [
      `${event.prescribed.exercise}: utfört ${event.actual.weightKg ?? "–"} kg / ${event.actual.reps ?? "–"} reps. Föreskrivet vikt ${event.prescribed.load?.value ?? "okänd"}.`,
    ]);
    const button = el("button", { class: "ghost", type: "button", "data-testid": `revise-${event.eventId}`, onclick: () => openRevision(event) }, ["Korrigera"]);
    item.append(button);
    list.append(item);
  }
  app.append(
    el("section", { class: "card", "data-testid": "done-view" }, [
      text("h2", "Passet är klart"),
      text("p", session?.title || ""),
      doneNextLine(),
      progressionBlock(session),
      text("p", "Korrektioner sparas som nya händelser. Gamla rader ändras inte.", { class: "muted" }),
      list,
      el("button", { class: "klar", type: "button", "data-testid": "back-home", onclick: async () => { await releaseWake(); state.active = null; state.focusId = null; render(); } }, ["Tillbaka"]),
    ])
  );
}

function openRevision(previous) {
  const session = state.sessions.find((item) => item.id === previous.sessionId);
  const step = session?.planSnapshot?.steps?.find((item) => item.id === previous.stepId);
  if (!step || !session) return;
  state.revisionOf = {
    event: previous,
    step,
    stepIndex: session.stepIndex,
    phase: session.phase,
    stepStartedAt: session.stepStartedAt,
  };
  state.active = session;
  openDialog(step, session);
}

function renderSettings() {
  const owner = el("input", { "data-testid": "owner", type: "text", value: state.target.owner, autocomplete: "off" });
  const repo = el("input", { "data-testid": "repo", type: "text", value: state.target.repo, autocomplete: "off" });
  const branch = el("input", { "data-testid": "branch", type: "text", value: state.target.branch, autocomplete: "off" });
  const token = el("input", { "data-testid": "token", type: "password", value: "", autocomplete: "off", placeholder: state.token ? "Token finns, visas inte" : "Klistra in token" });
  const persist = el("input", { "data-testid": "persist-token", type: "checkbox" });
  persist.checked = state.tokenSaved;
  app.append(
    renderSignalSettings(),
    el("section", { class: "card stack", "data-testid": "settings" }, [
      text("h2", "Privat datarepo"),
      text("p", "Token skrivs bara här, av dig. Den läggs aldrig i adressen, exporten eller cachen. Standard är minnet. Att spara den lokalt ökar risken vid XSS.", { class: "muted" }),
      el("label", {}, ["Owner", owner]),
      el("label", {}, ["Repo", repo]),
      el("label", {}, ["Branch", branch]),
      el("label", {}, ["Token", token]),
      el("label", {}, [persist, "Spara token i den här webbläsaren (avstängt som standard)"]),
      state.settingsError ? text("p", state.settingsError, { class: "warn", "data-testid": "settings-error" }) : null,
      state.settingsOk ? text("p", state.settingsOk, { class: "ok", "data-testid": "settings-ok" }) : null,
      text("p", state.token ? (state.tokenSaved ? "Token sparad lokalt." : "Token finns bara i minnet.") : "Ingen token.", { "data-testid": "token-state" }),
      el("button", { class: "ghost", type: "button", "data-testid": "save-settings", onclick: () => saveSettings({ owner, repo, branch, token, persist }) }, ["Spara inställningar"]),
      el("button", { class: "ghost", type: "button", "data-testid": "forget-token", onclick: forgetToken }, ["Glöm token"]),
      el("button", { class: "ghost", type: "button", "data-testid": "fetch-plan", onclick: fetchPlan }, ["Hämta plan"]),
      el("button", { class: "ghost", type: "button", "data-testid": "sync-now", onclick: () => flush({ manual: true }) }, ["Synka kö"]),
      el("button", { class: "ghost", type: "button", "data-testid": "export", onclick: exportBackup }, ["Exportera JSON"]),
    ])
  );
}

function renderSignalSettings() {
  const mode = el("div", { class: "stack", role: "radiogroup", "data-testid": "signal-mode" }, Object.entries(SOUND_MODES).map(([value, label]) => {
    const input = el("input", { type: "radio", name: "signal-mode", value, "data-testid": `signal-mode-${value}` });
    input.checked = state.signal.mode === value;
    input.addEventListener("change", () => saveSignal({ ...state.signal, mode: value }));
    return el("label", { class: "radio" }, [input, label]);
  }));
  const volume = el("select", { "data-testid": "signal-volume" }, Object.entries(VOLUME_LABELS).map(([value, label]) => el("option", { value }, [label])));
  volume.value = state.signal.volume;
  volume.addEventListener("change", () => saveSignal({ ...state.signal, volume: volume.value }));
  return el("section", { class: "card stack", "data-testid": "signal-settings" }, [
    text("h2", "Signal när vilan är slut"),
    text("p", "Bara vilan har timer. Välj hur appen säger till. En webbsida kan inte styra Spotifys volym själv; det är Android som sänker musiken en kort stund medan pipet hörs.", { class: "muted" }),
    mode,
    text("p", SOUND_MODE_NOTES[state.signal.mode], { class: "muted small", "data-testid": "signal-mode-note" }),
    soundsOn(state.signal) ? el("label", {}, ["Pipets volym (inom telefonens medievolym)", volume]) : null,
    el("button", { class: "ghost", type: "button", "data-testid": "test-signal", onclick: () => { unlockAudio(); ringAlarm("Testsignal"); } }, ["Testa signal"]),
    state.signalOk ? text("p", state.signalOk, { class: "ok", "data-testid": "signal-ok" }) : null,
  ]);
}

async function saveSignal(raw) {
  state.signal = normalizeSignal(raw);
  try {
    await withDb(["settings"], "readwrite", async (stores) => stores.settings.put({ id: "signal", value: state.signal }));
    state.signalOk = "Signalinställningen är sparad.";
  } catch {
    state.signalOk = "";
    state.settingsError = "Signalinställningen kunde inte sparas lokalt. Den gäller tills appen stängs.";
  }
  render();
}

async function saveSettings(fields) {
  const checked = validateTarget({ owner: fields.owner.value, repo: fields.repo.value, branch: fields.branch.value });
  if (!checked.ok) {
    state.settingsError = checked.error;
    state.settingsOk = "";
    render();
    return;
  }
  state.target = checked.target;
  if (fields.token.value.trim()) state.token = fields.token.value.trim();
  state.tokenSaved = fields.persist.checked && Boolean(state.token);
  try {
    await withDb(["settings"], "readwrite", async (stores) => {
      stores.settings.put({ id: "target", value: state.target });
      if (state.tokenSaved) stores.settings.put({ id: "token", value: state.token });
      else stores.settings.delete("token");
    });
    state.settingsError = "";
    state.settingsOk = "";
    state.pause = null;
  } catch {
    state.settingsError = "Inställningarna kunde inte sparas lokalt.";
    state.settingsOk = "";
  }
  render();
  if (state.remote?.targetKey !== targetKey()) state.remote = { markers: {}, fetchedAt: null, targetKey: "" };
  refreshRemoteHistory().catch(() => {});
}

async function forgetToken() {
  state.token = "";
  state.tokenSaved = false;
  try {
    await withDb(["settings"], "readwrite", async (stores) => {
      stores.settings.delete("token");
    });
  } catch {
    state.settingsError = "Token kunde inte tas bort lokalt.";
  }
  render();
}

async function fetchPlan() {
  const checked = validateTarget(state.target);
  if (!checked.ok || !state.token) {
    state.settingsError = "Ange mål och token innan hämtning.";
    state.settingsOk = "";
    render();
    return;
  }
  const [got, gotEq] = await Promise.all([
    getContentJson(fetch, { target: checked.target, token: state.token, path: planPath() }),
    getContentJson(fetch, { target: checked.target, token: state.token, path: equipmentPath() }),
  ]);
  if (got.kind !== "ok") {
    state.settingsError = formatPlanFetchError(got);
    state.settingsOk = "";
    render();
    return;
  }
  const valid = validatePlan(got.json);
  if (!valid.ok) {
    state.settingsError = "Planen underkändes av schemat och användes inte.";
    state.settingsOk = "";
    render();
    return;
  }
  let equipmentRow = null;
  if (gotEq.kind === "ok") {
    const checkedEq = validateEquipment(gotEq.json);
    if (checkedEq.ok) {
      equipmentRow = { id: "equipment", equipment: checkedEq.equipment, validatedAt: new Date().toISOString(), source: "github" };
    }
  }
  const row = { id: "current", plan: valid.plan, validatedAt: new Date().toISOString(), source: "github" };
  try {
    await withDb(["plans"], "readwrite", async (stores) => {
      stores.plans.put(row);
      if (equipmentRow) stores.plans.put(equipmentRow);
    });
  } catch {
    state.persistError = "Planen validerades men kunde inte cachas.";
  }
  if (equipmentRow) state.equipment = equipmentRow.equipment;
  state.planMeta = { validatedAt: row.validatedAt, source: "github" };
  if (!state.active) state.plan = valid.plan;
  else state.fragmentNote = "Ny plan cachad. Pågående pass är oförändrat.";
  state.settingsError = "";
  const eqNote = equipmentRow ? " Utrustning och gymersättningar hämtade." : (gotEq.kind === "ok" ? " Utrustningsfilen underkändes och hoppades över." : " Ingen utrustningsfil (gymväxling använder då bara platsnamn).");
  state.settingsOk = formatPlanFetchOk(valid.plan, new Date(row.validatedAt)) + eqNote;
  render();
  refreshRemoteHistory().catch(() => {});
}

async function flush({ manual = false } = {}) {
  if (!state.token || !validateTarget(state.target).ok || state.outbox.length === 0) return;
  if (state.syncing) return;
  state.syncing = true;
  const now = Date.now();
  let events = state.events.map((event) => ({ ...event }));
  let outbox = state.outbox.map((item) => ({ ...item }));
  if (manual) events = prepareManualRetry(events, outbox);
  const pendingEvents = readyToUpload(events, outbox, now);
  try {
    const flushed = pendingEvents.length
      ? await flushOutbox({
          fetchImpl: fetch,
          target: validateTarget(state.target).target,
          token: state.token,
          events: pendingEvents,
          manual,
        })
      : { results: [], pause: state.pause === "rate" ? "rate_limit" : state.pause };
    const applied = applySyncResults(events, outbox, flushed.results || [], Date.now());
    const ackedIds = (flushed.results || []).filter((result) => result.ack).map((result) => result.eventId);
    await withDb(["events", "outbox"], "readwrite", async (stores) => {
      for (const event of applied.events) stores.events.put(event);
      // Never delete an event enqueued after this network batch began.
      for (const id of ackedIds) stores.outbox.delete(id);
    });
    const merged = mergeSyncedState(state.events, state.outbox, applied.events, ackedIds);
    state.events = merged.events;
    state.outbox = merged.outbox;
    state.pause = flushed.pause === "rate_limit" ? "rate" : flushed.pause || null;
    state.syncNote = manual ? "Manuell synk nollställde försöksgränsen. Serverns väntetid gäller fortfarande." : "";
    state.persistError = "";
  } catch {
    state.persistError = "Köstatus kunde inte sparas efter synkförsök. Händelserna ligger kvar.";
    showPersistBanner();
  } finally {
    state.syncing = false;
    const node = document.querySelector("[data-testid=sync-status]");
    if (node) node.textContent = statusMessage();
  }
}

function exportBackup() {
  const payload = buildBackup({ plan: state.plan, sessions: state.sessions, events: state.events });
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = el("a", { href: url, download: "atlas-traning-backup.json" });
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

boot().catch(() => {
  app.textContent = "Appen kunde inte starta.";
});
