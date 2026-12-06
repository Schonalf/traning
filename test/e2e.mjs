import { spawn } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import { demoPlan } from "../public/lib/demo-plan.mjs";

const port = Number(process.env.E2E_PORT || 4173);
const base = `http://127.0.0.1:${port}`;
const shots = "/workspace/traning-screenshots";
const chrome = "/usr/bin/google-chrome";
const token = "gho_should_never_render";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const server = spawn(process.execPath, ["server.mjs"], {
  env: { ...process.env, PORT: String(port) },
  stdio: "inherit",
});

try {
  await waitForServer();
  await mkdir(shots, { recursive: true });
  const browser = await chromium.launch({
    executablePath: chrome,
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  try {
    const runs = [runShellPaths, runHappy, runMobility, runOffline, runPersistAndFragment, runGithubGuard, runCursorGuards, runWakeFallback, runSignalSettings, runRealAlarmMedia, runAckPersistFailure, runEndMarker, runFetchPlanFeedback, runPreviewAndEarlyEnd, runGymToggle, runNextPass, runCountdown, runRirAndProgression, runTimerEnd, runGhostBeep, runReserveAndLat, runAtcVariant];
    // ONLY=runGhostBeep npm run test:e2e runs one scenario.
    for (const run of runs) if (!process.env.ONLY || run.name === process.env.ONLY) await run(browser);
  } finally {
    await browser.close();
  }
  console.log("e2e ok");
} finally {
  server.kill("SIGTERM");
}

async function waitForServer() {
  for (let i = 0; i < 50; i += 1) {
    try {
      const res = await fetch(base);
      if (res.ok) return;
    } catch {
      /* retry */
    }
    await delay(100);
  }
  throw new Error("server did not start");
}

async function newPage(browser, { audio = false } = {}) {
  const context = await browser.newContext({ viewport: { width: 360, height: 780 } });
  await context.addInitScript(() => {
    globalThis.idbMarkers = () =>
      new Promise((resolve) => {
        const request = indexedDB.open("atlas-training-guided");
        request.onsuccess = () => {
          const tx = request.result.transaction("events").objectStore("events").getAll();
          tx.onsuccess = () => resolve(tx.result.filter((row) => row.type === "session_completed"));
        };
      });
  });
  if (audio) {
    await context.addInitScript(() => {
      globalThis.__beeps = 0;
      class FakeAudio {
        constructor() {
          this.currentTime = 0;
          this.state = "running";
          this.destination = {};
        }
        resume() {}
        createGain() {
          return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} };
        }
        createOscillator() {
          return {
            frequency: {},
            connect() {},
            start() {
              globalThis.__beeps += 1;
            },
            stop() {},
          };
        }
      }
      globalThis.AudioContext = FakeAudio;
      // Signals go through <audio> elements; count audible plays by kind.
      globalThis.__sounds = [];
      globalThis.__vibrations = [];
      HTMLMediaElement.prototype.play = function play() {
        if (!this.muted) {
          globalThis.__beeps += 1;
          globalThis.__sounds.push({ sound: this.dataset.sound || "", volume: this.volume });
        }
        Object.defineProperty(this, "paused", { configurable: true, value: false });
        return Promise.resolve();
      };
      HTMLMediaElement.prototype.pause = function pause() {
        Object.defineProperty(this, "paused", { configurable: true, value: true });
      };
      navigator.vibrate = (pattern) => {
        globalThis.__vibrations.push(pattern);
        return true;
      };
    });
  }
  const page = await context.newPage();
  page.on("console", (msg) => {
    const text = msg.text();
    if (text.includes(token)) throw new Error("token leaked to console");
  });
  return { context, page };
}

async function startSessionFromHome(page, id, mode = "base") {
  await page.getByTestId(`start-${id}`).click();
  await page.getByTestId("preview-view").waitFor();
  if (mode === "full") await page.getByTestId("mode-full").click();
  await page.getByTestId("confirm-start").click();
}

/** Secondary actions live under "Fler val" so they are not hit by mistake. */
async function clickMore(page, id) {
  // The view may re-render right after the previous action; open and retry.
  for (let i = 0; i < 30; i += 1) {
    await page.evaluate(() => document.querySelectorAll("[data-testid=more-actions]").forEach((d) => { d.open = true; }));
    try {
      await page.getByTestId(id).click({ timeout: 300 });
      return;
    } catch {
      /* retry */
    }
  }
  await page.getByTestId(id).click();
}

async function sessionCount(page) {
  return page.evaluate(
    () =>
      new Promise((resolve) => {
        const request = indexedDB.open("atlas-training-guided");
        request.onsuccess = () => {
          const tx = request.result.transaction("sessions").objectStore("sessions").getAll();
          tx.onsuccess = () => resolve(tx.result.length);
        };
      })
  );
}

async function runShellPaths(browser) {
  const rootOnly = ["/main.mjs", "/sw.js", "/styles.css", "/manifest.webmanifest", "/icon.svg", "/index.html"];
  {
    const { context, page } = await newPage(browser);
    const paths = [];
    page.on("request", (req) => {
      const url = new URL(req.url());
      if (url.hostname === "127.0.0.1") paths.push(url.pathname);
    });
    await page.goto(`${base}/`);
    await page.getByTestId("disclaimer").waitFor();
    await page.waitForFunction(async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      return Boolean(reg?.active && new URL(reg.scope).pathname === "/");
    });
    const manifestHref = await page.evaluate(() => document.querySelector('link[rel="manifest"]').href);
    assert(new URL(manifestHref).pathname === "/manifest.webmanifest", "root manifest url");
    const manifest = await (await page.request.get(manifestHref)).json();
    assert(new URL(manifest.start_url, manifestHref).pathname === "/", "root start_url");
    assert(new URL(manifest.scope, manifestHref).pathname === "/", "root scope");
    assert(new URL(manifest.icons[0].src, manifestHref).pathname === "/icon.svg", "root icon");
    const moduleSrc = await page.evaluate(() => document.querySelector("script[type=module]").src);
    assert(new URL(moduleSrc).pathname === "/main.mjs", "root module");
    assert(paths.includes("/main.mjs"), "root loads main");
    assert(paths.some((item) => item.startsWith("/lib/")), "root loads relative modules");
    assert(!paths.some((item) => item.startsWith("/traning")), "root page stays off the prefix");
    await context.close();
  }

  const bare = await fetch(`${base}/traning`, { redirect: "manual" });
  assert(bare.status === 302, "prefix without slash redirects");
  assert(bare.headers.get("location") === "/traning/", "prefix redirect target");

  const { context, page } = await newPage(browser);
  const paths = [];
  const record = (req) => {
    const url = new URL(req.url());
    if (url.hostname === "127.0.0.1") paths.push(url.pathname);
  };
  page.on("request", record);
  context.on("request", record);
  await page.goto(`${base}/traning/`);
  await page.getByTestId("start-styrka-1").waitFor();
  await page.waitForFunction(async () => {
    const reg = await navigator.serviceWorker.getRegistration();
    return Boolean(reg?.active && new URL(reg.scope).pathname === "/traning/");
  });
  const manifestHref = await page.evaluate(() => document.querySelector('link[rel="manifest"]').href);
  assert(new URL(manifestHref).pathname === "/traning/manifest.webmanifest", "prefix manifest url");
  const manifest = await (await page.request.get(manifestHref)).json();
  assert(new URL(manifest.start_url, manifestHref).pathname === "/traning/", "prefix start_url");
  assert(new URL(manifest.scope, manifestHref).pathname === "/traning/", "prefix manifest scope");
  assert(new URL(manifest.icons[0].src, manifestHref).pathname === "/traning/icon.svg", "prefix icon");
  const moduleSrc = await page.evaluate(() => document.querySelector("script[type=module]").src);
  assert(new URL(moduleSrc).pathname === "/traning/main.mjs", "prefix module");
  // Poll: right after install the registration can briefly report no active worker.
  let worker = null;
  for (let i = 0; i < 50 && !worker; i += 1) {
    worker = await page.evaluate(() =>
      navigator.serviceWorker.getRegistration().then((reg) => (reg?.active ? {
        scope: new URL(reg.scope).pathname,
        script: new URL(reg.active.scriptURL).pathname,
      } : null))
    );
    if (!worker) await delay(100);
  }
  assert(worker, "service worker becomes active");
  assert(worker.scope === "/traning/", "service worker scope is the project prefix");
  assert(worker.script === "/traning/sw.js", "prefix loads the worker");
  for (const item of paths) {
    assert(!rootOnly.includes(item), `origin-root asset requested: ${item}`);
    assert(!item.startsWith("/lib/"), `origin-root module requested: ${item}`);
  }
  assert(paths.includes("/traning/main.mjs"), "prefix loads main");
  assert(paths.some((item) => item.startsWith("/traning/lib/")), "prefix loads relative modules");
  if (!(await page.evaluate(() => navigator.serviceWorker.controller))) {
    await page.reload();
    await page.waitForFunction(() => navigator.serviceWorker.controller);
  }
  await context.setOffline(true);
  await page.reload();
  await page.getByTestId("start-styrka-1").waitFor();
  await startSessionFromHome(page, "styrka-1");
  await page.getByTestId("step-view").waitFor();
  assert((await page.getByTestId("exercise").innerText()) === "Knäböj", "offline prefix session");
  await context.close();
}

async function runHappy(browser) {
  const { context, page } = await newPage(browser, { audio: true });
  await page.goto(base);
  await startSessionFromHome(page, "styrka-1");
  await page.getByTestId("step-view").waitFor();
  assert((await page.locator("h1").innerText()) === "Styrka 1 – Press och knäböj", "session title in the header");
  assert((await page.getByTestId("exercise").innerText()) === "Knäböj", "first step should be the warmup squat");
  assert((await page.locator("body").innerText()).includes("Uppvärmning"), "phase is Swedish");
  assert((await page.locator("body").innerText()).includes("Skivstång"), "equipment is Swedish");
  await page.screenshot({ path: `${shots}/set-view.png` });
  await page.getByTestId("klar").click();
  await page.getByTestId("klar-dialog").waitFor();
  assert((await page.getByTestId("actual-weight").inputValue()) === "20", "prescription prefilled");
  await page.screenshot({ path: `${shots}/klar-dialog.png` });
  await page.evaluate(() => {
    const button = document.querySelector("[data-testid=confirm]");
    button.click();
    button.click();
  });
  await page.getByTestId("rest-view").waitFor();
  assert((await page.locator("h1").innerText()) === "Styrka 1 – Press och knäböj", "rest keeps the session title");
  await page.screenshot({ path: `${shots}/rest-timer.png` });
  await page.waitForFunction(() => document.querySelector("[data-testid=dose-sub]")?.textContent.includes("okänd"), null, { timeout: 12000 });
  assert((await page.evaluate(() => globalThis.__beeps)) === 1, "one beep");
  const restSounds = await page.evaluate(() => globalThis.__sounds);
  assert(restSounds.length === 1 && restSounds[0].sound === "alarm" && restSounds[0].volume === 0.65, "rest end rings the short duck beep: " + JSON.stringify(restSounds));
  assert((await page.evaluate(() => globalThis.__vibrations.some((p) => Array.isArray(p) && p.length === 5))), "alarm vibrates");
  await delay(400);
  assert((await page.evaluate(() => globalThis.__beeps)) === 1, "no second beep");
  await page.getByTestId("klar").click();
  assert((await page.getByTestId("actual-weight").inputValue()) === "", "unknown stays empty");
  await page.getByTestId("confirm").click();
  await page.getByTestId("form-error").waitFor();
  assert((await page.getByTestId("form-error").innerText()).includes("Ange vikt"), "null is not zero");
  await page.getByTestId("actual-weight").fill("0");
  await page.getByTestId("actual-reps").fill("5");
  assert(!(await page.getByTestId("actual-rir").isVisible()), "RIR is collapsed by default");
  assert((await page.getByTestId("actual-rir").inputValue()) === "", "RIR is never prefilled");
  await page.locator("[data-testid=rir-details] summary").click();
  await page.getByTestId("actual-rir").fill("0");
  await page.getByTestId("confirm").click();
  await page.waitForFunction(() => document.querySelector("[data-testid=exercise]")?.textContent === "Bänkpress", null, { timeout: 12000 });
  await page.getByTestId("klar").click();
  await page.getByTestId("confirm").click();
  await page.getByTestId("done-view").waitFor();
  await page.getByText("Väntar på server: 4").waitFor();
  assert((await page.locator("h1").innerText()) === "Styrka 1 – Press och knäböj", "done keeps the session title");
  const first = page.locator("[data-testid=event-row]").first();
  const stepId = await first.getAttribute("data-step");
  const eventId = await first.getAttribute("data-event");
  await page.getByTestId(`revise-${eventId}`).click();
  await page.getByTestId("klar-dialog").waitFor();
  assert((await page.getByTestId("actual-reps").inputValue()) === "8", "revision prefills the saved actual");
  await page.getByTestId("actual-reps").fill("3");
  await page.getByTestId("confirm").click();
  await page.getByTestId("done-view").waitFor();
  const revision = page.locator("[data-type=revision]");
  assert((await revision.getAttribute("data-step")) === stepId, "revision targets the first step");
  assert((await revision.getAttribute("data-revises")) === eventId, "revision points at the old event");
  const original = page.locator(`[data-event="${eventId}"]`);
  assert((await original.getAttribute("data-type")) === "completion");
  assert((await original.innerText()).includes("/ 8 reps"), "old completion stays unchanged");
  assert((await revision.innerText()).includes("/ 3 reps"));
  await page.screenshot({ path: `${shots}/completed.png` });
  const body = await page.locator("body").innerText();
  assert(body.includes("utfört 0 kg"), "zero actual kept");
  assert(body.includes("Föreskrivet vikt okänd"), "prescription still unknown");
  assert(!body.includes(token), "no token on completed screen");
  assert((await page.locator("[data-type=session_completed]").count()) === 0, "end marker is not rendered as a set");
  const markers = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const request = indexedDB.open("atlas-training-guided");
        request.onsuccess = () => {
          const tx = request.result.transaction("events").objectStore("events").getAll();
          tx.onsuccess = () => resolve(tx.result.filter((row) => row.type === "session_completed"));
        };
      })
  );
  assert(markers.length === 1, "one end marker");
  assert(markers[0].outcome === "completed");
  assert(!markers[0].setEventIds.includes(await revision.getAttribute("data-event")), "later revision is not written into the marker");
  await context.close();
}

async function runMobility(browser) {
  const { context, page } = await newPage(browser);
  await page.goto(base);
  await startSessionFromHome(page, "kondition", "full");
  await page.getByTestId("duration-clock").waitFor();
  await page.screenshot({ path: `${shots}/mobility-timer.png` });
  const before = await page.getByTestId("exercise").innerText();
  await page.waitForTimeout(27000);
  const after = await page.getByTestId("exercise").innerText();
  assert(before === after, "duration did not auto-advance");
  assert((await page.getByTestId("duration-clock").innerText()).includes("Över tid"), "overrun stays on the step");
  await page.getByTestId("klar").click();
  await page.getByTestId("confirm").click();
  await page.getByText("Intervallarbete").waitFor();
  await context.close();
}

async function runOffline(browser) {
  const { context, page } = await newPage(browser);
  await page.goto(base);
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await context.setOffline(true);
  await startSessionFromHome(page, "styrka-1");
  await page.getByTestId("klar").click();
  await page.getByTestId("confirm").click();
  await page.getByTestId("sync-status").waitFor();
  await page.getByText("Offline. Kö finns bara på telefonen.").waitFor();
  await page.getByText("Väntar på server: 1").waitFor();
  await page.screenshot({ path: `${shots}/offline-queue.png` });
  await page.reload();
  await page.getByText("Väntar på server: 1").waitFor();
  await page.getByTestId("rest-view").waitFor();
  await context.close();
}

async function runPersistAndFragment(browser) {
  const { context, page } = await newPage(browser);
  await page.goto(base);
  await startSessionFromHome(page, "styrka-1");
  await page.getByTestId("klar").click();
  await page.evaluate(() => {
    globalThis.__ATLAS_FORCE_PERSIST_FAIL = true;
  });
  await page.getByTestId("confirm").click();
  await page.getByText("Sparningen misslyckades").waitFor();
  assert((await page.getByTestId("exercise").innerText()) === "Knäböj", "error did not advance");
  const attack = demoPlan();
  attack.id = "fragment-demo";
  attack.sessions[0].steps[0].exercise = "<img src=x onerror=alert(1)>";
  await page.goto(`${base}/#plan=${encodeURIComponent(JSON.stringify(attack))}`);
  await page.getByTestId("exercise").waitFor();
  assert((await page.evaluate(() => location.hash)) === "", "fragment removed");
  assert((await page.locator("img").count()) === 0, "xss stayed text");
  assert((await page.getByTestId("exercise").innerText()) === "Knäböj", "active plan stayed pinned");
  await context.close();

  const fresh = await newPage(browser);
  const big = `#plan=${"a".repeat(20001)}`;
  await fresh.page.goto(base + big);
  await fresh.page.getByText("Fragmentet avvisades").waitFor();
  assert((await fresh.page.evaluate(() => location.hash)) === "", "bad fragment removed");
  await fresh.context.close();
}

async function runGithubGuard(browser) {
  const { context, page } = await newPage(browser);
  let puts = 0;
  await page.route("https://api.github.com/**", async (route) => {
    const method = route.request().method();
    if (method === "PUT") puts += 1;
    const url = route.request().url();
    assert(!url.includes(token), "token must not be in the URL");
    if (url.endsWith("/training-data") || url.includes("/repos/demo-owner/training-data?")) {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ private: false }) });
      return;
    }
    await route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ message: "bad" }) });
  });
  await page.goto(base);
  await startSessionFromHome(page, "styrka-1");
  await page.getByTestId("klar").click();
  await page.getByTestId("confirm").click();
  await page.getByTestId("nav-settings").click();
  await page.getByTestId("owner").fill("demo-owner");
  await page.getByTestId("repo").fill("training-data");
  await page.getByTestId("branch").fill("main");
  await page.getByTestId("token").fill(token);
  await page.getByTestId("save-settings").click();
  await page.getByTestId("sync-now").click();
  await page.getByText("inte ett privat repo").waitFor({ timeout: 8000 });
  assert(puts === 0, "public repo must not be written");
  const body = await page.locator("body").innerText();
  assert(!body.includes(token), "token not echoed");
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("export").click()]);
  const exported = await readFile(await download.path(), "utf8");
  assert(!exported.includes(token), "export is token-free");
  assert(!exported.includes("Bearer"), "export has no authorization");
  await context.close();
}

async function runCursorGuards(browser) {
  const { context, page } = await newPage(browser);
  await page.goto(base);
  await page.getByTestId("start-styrka-1").waitFor();
  await page.getByTestId("start-styrka-1").click();
  await page.getByTestId("preview-view").waitFor();
  await page.evaluate(() => {
    const button = document.querySelector("[data-testid=confirm-start]");
    button.click();
    button.click();
  });
  await page.getByTestId("step-view").waitFor();
  const count = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const request = indexedDB.open("atlas-training-guided");
        request.onsuccess = () => {
          const tx = request.result.transaction("sessions").objectStore("sessions").getAll();
          tx.onsuccess = () => resolve(tx.result.length);
        };
      })
  );
  assert(count === 1, "double start created " + count);
  await page.evaluate(() => {
    globalThis.__ATLAS_FORCE_PERSIST_FAIL = true;
  });
  await clickMore(page, "skip");
  assert((await page.getByTestId("exercise").innerText()) === "Knäböj", "failed skip stays");
  await page.evaluate(() => {
    globalThis.__ATLAS_FORCE_PERSIST_FAIL = false;
  });
  await page.getByTestId("klar").click();
  await page.getByTestId("klar-dialog").waitFor();
  await page.getByTestId("confirm").click();
  try {
    await page.getByTestId("rest-view").waitFor({ timeout: 8000 });
  } catch (error) {
    throw new Error(`${error.message}\n${await page.locator("body").innerText()}`);
  }
  await page.evaluate(() => {
    globalThis.__ATLAS_FORCE_PERSIST_FAIL = true;
  });
  await page.waitForTimeout(9000);
  await page.getByTestId("rest-view").waitFor();
  assert((await page.getByTestId("exercise").count()) === 0, "failed rest did not advance");
  await context.close();
}

async function runSignalSettings(browser) {
  const { context, page } = await newPage(browser, { audio: true });
  await page.goto(base);
  await page.getByTestId("nav-settings").click();
  await page.getByTestId("signal-settings").waitFor();
  assert(await page.getByTestId("signal-mode-duck").isChecked(), "duck is the default");
  await page.getByTestId("test-signal").click();
  let sounds = await page.evaluate(() => globalThis.__sounds.map((item) => item.sound));
  assert(sounds.join() === "alarm", "Testa signal plays the short beep once: " + sounds);
  await page.getByTestId("signal-volume").selectOption("low");
  await page.getByTestId("signal-ok").waitFor();
  await page.getByTestId("test-signal").click();
  const last = await page.evaluate(() => globalThis.__sounds.at(-1));
  assert(last.sound === "alarm" && last.volume === 0.35, "low volume: " + JSON.stringify(last));
  // Mix: Web Audio only, no <audio> element (no audio focus).
  await page.getByTestId("signal-mode-mix").check();
  await page.getByTestId("signal-ok").waitFor();
  let before = await page.evaluate(() => ({ sounds: globalThis.__sounds.length, beeps: globalThis.__beeps }));
  await page.getByTestId("test-signal").click();
  let after = await page.evaluate(() => ({ sounds: globalThis.__sounds.length, beeps: globalThis.__beeps }));
  assert(after.sounds === before.sounds && after.beeps - before.beeps === 4, "mix uses oscillators only: " + JSON.stringify({ before, after }));
  await page.screenshot({ path: `${shots}/signal-settings.png`, fullPage: true });
  // Vibration only.
  await page.getByTestId("signal-mode-vibrate").check();
  await page.getByTestId("signal-ok").waitFor();
  before = await page.evaluate(() => ({ beeps: globalThis.__beeps, vib: globalThis.__vibrations.length }));
  await page.getByTestId("test-signal").click();
  after = await page.evaluate(() => ({ beeps: globalThis.__beeps, vib: globalThis.__vibrations.length }));
  assert(after.beeps === before.beeps && after.vib === before.vib + 1, "vibrate mode: no sound, one vibration");
  await page.reload();
  await page.getByTestId("nav-settings").click();
  assert(await page.getByTestId("signal-mode-vibrate").isChecked(), "signal setting persists");
  await page.getByTestId("signal-mode-off").check();
  await page.getByTestId("signal-ok").waitFor();
  before = await page.evaluate(() => ({ beeps: globalThis.__beeps, vib: globalThis.__vibrations.length }));
  await page.getByTestId("test-signal").click();
  after = await page.evaluate(() => ({ beeps: globalThis.__beeps, vib: globalThis.__vibrations.length }));
  assert(after.beeps === before.beeps && after.vib === before.vib, "off: nothing at all");
  await context.close();
}

async function runRealAlarmMedia(browser) {
  // No fakes: the generated beep must load under the page CSP (media-src blob:)
  // and stay far below the 5 s that would make Android stop the music.
  const { context, page } = await newPage(browser);
  const cspErrors = [];
  page.on("console", (msg) => { if (/media-src|URL safety|Refused to load media/i.test(msg.text())) cspErrors.push(msg.text()); });
  await page.goto(base);
  const result = await page.evaluate(async () => {
    const m = await import("./lib/signal.mjs");
    const out = {};
    for (const [name, samples] of [["alarm", m.alarmSamples()], ["go", m.goSamples()]]) {
      const url = URL.createObjectURL(new Blob([m.encodeWav(samples)], { type: "audio/wav" }));
      const audio = new Audio(url);
      out[name] = await new Promise((resolve) => {
        audio.onloadedmetadata = () => resolve(audio.duration);
        audio.onerror = () => resolve("error: " + (audio.error?.message || "?"));
      });
    }
    return out;
  });
  assert(result.alarm > 0.8 && result.alarm <= 2, "alarm loads, short: " + JSON.stringify(result));
  assert(result.go > 0.1 && result.go < 1, "go loads, short: " + JSON.stringify(result));
  assert(cspErrors.length === 0, "no CSP errors: " + cspErrors);
  await context.close();
}

async function runWakeFallback(browser) {
  const context = await browser.newContext({ viewport: { width: 360, height: 780 } });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "wakeLock", { configurable: true, get() { return undefined; } });
    class Blocked {
      constructor() {
        this.state = "suspended";
        this.destination = {};
        this.currentTime = 0;
      }
      resume() {
        return Promise.reject(new Error("blocked"));
      }
    }
    globalThis.AudioContext = Blocked;
    HTMLMediaElement.prototype.play = () => Promise.reject(new DOMException("blocked", "NotAllowedError"));
  });
  const page = await context.newPage();
  await page.goto(base);
  await startSessionFromHome(page, "styrka-1");
  await page.getByText("Skärmlås stöds inte").waitFor();
  await page.getByTestId("step-view").waitFor();
  // A blocked beep shows a note on screen (rest end of the first set).
  await page.getByTestId("klar").click();
  await page.getByTestId("confirm").click();
  await page.getByTestId("rest-view").waitFor();
  await page.getByTestId("audio-note").waitFor({ timeout: 15000 });
  await context.close();
}

async function runAckPersistFailure(browser) {
  const { context, page } = await newPage(browser);
  let stored = null;
  let puts = 0;
  await page.route("https://api.github.com/**", async (route) => {
    const method = route.request().method();
    const url = route.request().url();
    if (url.endsWith("/training-data")) {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ private: true }) });
      return;
    }
    if (method === "PUT") {
      puts += 1;
      const sent = JSON.parse(Buffer.from(JSON.parse(route.request().postData()).content, "base64").toString("utf8"));
      assert(sent.attempts === undefined, "retry metadata must not be uploaded");
      if (!stored) {
        stored = sent;
        await route.fulfill({ status: 201, contentType: "application/json", body: "{}" });
        return;
      }
      await route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ message: "conflict" }) });
      return;
    }
    if (!stored) {
      await route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ content: Buffer.from(JSON.stringify(stored), "utf8").toString("base64") }),
    });
  });
  await page.goto(base);
  await startSessionFromHome(page, "styrka-1");
  await page.getByTestId("klar").click();
  await page.getByTestId("confirm").click();
  await page.getByText("Väntar på server: 1").waitFor();
  await page.getByTestId("nav-settings").click();
  await page.getByTestId("owner").fill("demo-owner");
  await page.getByTestId("repo").fill("training-data");
  await page.getByTestId("branch").fill("main");
  await page.getByTestId("token").fill(token);
  await page.getByTestId("save-settings").click();
  await page.evaluate(() => {
    globalThis.__ATLAS_FAIL_SYNC_PERSIST = true;
  });
  await page.getByTestId("sync-now").click();
  await page.getByText("Köstatus kunde inte sparas").waitFor();
  assert((await page.getByTestId("sync-status").innerText()).includes("Väntar på server: 1"));
  assert((await page.getByTestId("sync-status").innerText()).includes("Bekräftat av servern: 0"));
  await page.evaluate(() => {
    globalThis.__ATLAS_FAIL_SYNC_PERSIST = false;
  });
  await page.getByTestId("sync-now").click();
  await page.getByText("Bekräftat av servern: 1").waitFor();
  await page.getByText("Väntar på server: 0").waitFor();
  const rows = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const request = indexedDB.open("atlas-training-guided");
        request.onsuccess = () => {
          const tx = request.result.transaction("events").objectStore("events").getAll();
          tx.onsuccess = () => resolve(tx.result.map((row) => ({ id: row.eventId, status: row.status })));
        };
      })
  );
  assert(rows.length === 1, "no duplicate event");
  assert(rows[0].status === "acked");
  assert(puts === 2, "one create and one 409 reconcile, puts=" + puts);
  await context.close();
}

async function runEndMarker(browser) {
  const { context, page } = await newPage(browser);
  await page.goto(base);
  await startSessionFromHome(page, "styrka-1");
  await clickMore(page, "skip");
  await clickMore(page, "skip");
  await page.evaluate(() => {
    globalThis.__ATLAS_FORCE_PERSIST_FAIL = true;
  });
  await clickMore(page, "skip");
  await page.getByText("Steget är oförändrat").waitFor();
  assert((await page.getByTestId("exercise").innerText()) === "Bänkpress");
  const blocked = await page.evaluate(() => idbMarkers());
  assert(blocked.length === 0, "failed final skip stores no marker");
  await page.evaluate(() => {
    globalThis.__ATLAS_FORCE_PERSIST_FAIL = false;
  });
  await clickMore(page, "skip");
  await page.getByTestId("done-view").waitFor();
  const markerId = await page.evaluate(async () => (await idbMarkers())[0].eventId);
  await page.reload();
  await page.getByTestId("start-styrka-1").waitFor();
  const reloaded = await page.evaluate(async () => (await idbMarkers())[0].eventId);
  assert(markerId === reloaded, "marker id stable across reload");
  const marker = await page.evaluate(async () => (await idbMarkers())[0]);
  assert(marker.outcome === "completed_with_skips");
  assert(marker.setEventIds.length === 0);
  assert(marker.skippedStepIds.length === 3);
  await startSessionFromHome(page, "styrka-2");
  await clickMore(page, "abandon");
  const afterAbandon = await page.evaluate(async () => (await idbMarkers()).length);
  assert(afterAbandon === 1, "abandon adds no marker");
  await context.close();
}

async function runFetchPlanFeedback(browser) {
  const { context, page } = await newPage(browser);
  const plan = demoPlan();
  await page.route("https://api.github.com/**", async (route) => {
    const url = route.request().url();
    if (url.includes("/contents/plans/current.json")) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ content: Buffer.from(JSON.stringify(plan), "utf8").toString("base64"), sha: "plan" }),
      });
      return;
    }
    await route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ message: "Not Found" }) });
  });
  await page.goto(base);
  await page.getByTestId("nav-settings").click();
  await page.getByTestId("owner").fill("demo-owner");
  await page.getByTestId("repo").fill("training-data");
  await page.getByTestId("branch").fill("main");
  await page.getByTestId("token").fill(token);
  await page.getByTestId("save-settings").click();
  await page.getByTestId("fetch-plan").click();
  const ok = await page.getByTestId("settings-ok").innerText();
  assert(ok.startsWith("Planen hämtad:"), "missing success message: " + ok);
  assert(ok.includes("pass"), "success should mention pass count: " + ok);
  await page.getByTestId("repo").fill("bad-repo");
  await page.getByTestId("save-settings").click();
  await page.unroute("https://api.github.com/**");
  await page.route("https://api.github.com/**", async (route) => {
    await route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ message: "Not Found" }) });
  });
  await page.getByTestId("fetch-plan").click();
  const err = await page.getByTestId("settings-error").innerText();
  assert(err.includes("404"), "error should include status: " + err);
  assert(err.includes("Owner/Repo") || err.includes("arkivet"), "error should be actionable: " + err);
  await context.close();
}

async function runPreviewAndEarlyEnd(browser) {
  const { context, page } = await newPage(browser);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(base);
  await page.getByTestId("start-styrka-3").click();
  await page.getByTestId("preview-view").waitFor();
  assert((await sessionCount(page)) === 0, "preview must not create a session");
  const baseText = await page.getByTestId("mode-base").innerText();
  const fullText = await page.getByTestId("mode-full").innerText();
  assert(/^Baspass \(~\d+ min\)$/.test(baseText), "base choice: " + baseText);
  assert(/^Fullpass \(~\d+ min\)$/.test(fullText), "full choice: " + fullText);
  assert((await page.getByTestId("mode-base").getAttribute("aria-pressed")) === "true", "base is the default");
  const body = await page.locator("body").innerText();
  assert(body.includes("Sittande vadpress"), "preview lists calf work");
  assert(body.includes("Uppvärmning") || body.includes("Arbetsset"), "preview lists phases");
  assert(body.includes("Alternativ:"), "preview shows an equipment alternative");
  assert((await page.getByTestId("confirm-start").innerText()) === "Start", "start button visible");
  assert((await page.getByTestId("preview-back").innerText()) === "Tillbaka", "back button visible");
  await page.screenshot({ path: `${shots}/preview-v7.png` });
  await page.screenshot({ path: `${shots}/preview.png` });
  const omitted = await page.getByTestId("preview-omitted").innerText();
  assert(omitted.includes("Hantelflyes") || omitted.includes("Farmarbärning"), "base mode lists full-only work: " + omitted);
  await page.getByTestId("mode-full").click();
  assert((await page.getByTestId("mode-full").getAttribute("aria-pressed")) === "true", "full selected");
  assert((await page.getByTestId("preview-omitted").count()) === 0, "full pass omits nothing");
  assert((await sessionCount(page)) === 0, "mode toggle must not create a session");
  await page.getByTestId("preview-back").click();
  await page.getByTestId("start-styrka-3").waitFor();
  assert((await sessionCount(page)) === 0, "back from preview leaves no session");

  await page.getByTestId("start-styrka-3").click();
  await page.getByTestId("mode-base").click();
  await page.getByTestId("confirm-start").click();
  await page.getByTestId("step-view").waitFor();
  assert((await sessionCount(page)) === 1, "start from preview creates one session");
  await page.screenshot({ path: `${shots}/end-early.png` });
  await clickMore(page, "end-early");
  await page.getByTestId("end-early-dialog").waitFor();
  await page.getByTestId("confirm-end-early").click();
  await page.getByTestId("done-view").waitFor();
  const marker = await page.evaluate(async () => (await idbMarkers())[0]);
  assert(marker, "early end writes completed marker");
  assert(marker.endedEarly === true, "endedEarly");
  assert(marker.endReason === "time_pressure", "endReason");
  assert(Array.isArray(marker.unperformedStepIds) && marker.unperformedStepIds.length > 0, "unperformed steps");
  assert(marker.mode === "base", "base mode recorded");
  assert(Array.isArray(marker.omittedExercises), "omitted exercises recorded");
  await context.close();
}

async function runNextPass(browser) {
  const { context, page } = await newPage(browser);
  await page.setViewportSize({ width: 360, height: 800 });
  const sid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const marker = {
    eventId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    sessionId: sid,
    type: "session_completed",
    schemaVersion: 1,
    sessionTitle: "Styrka 3 – Bröstvolym och bärövningar",
    catalogId: "styrka-3",
    planId: "demo",
    sessionType: "strength",
    planDemo: true,
    completedAt: "2026-11-10T11:42:35.922Z",
    outcome: "completed",
    setEventIds: ["cccccccc-cccc-4ccc-8ccc-cccccccccccc"],
    skippedStepIds: [],
  };
  let github = "ok";
  const methods = [];
  await page.route("https://api.github.com/**", async (route) => {
    const url = route.request().url();
    methods.push(route.request().method());
    if (github === "down") {
      await route.abort();
      return;
    }
    if (url.includes("/git/trees/")) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ truncated: false, tree: [{ type: "blob", path: `sessions/${sid}/completed.json` }] }),
      });
      return;
    }
    if (url.includes(`/contents/sessions/${sid}/completed.json`)) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ content: Buffer.from(JSON.stringify(marker), "utf8").toString("base64"), sha: "m" }),
      });
      return;
    }
    await route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
  });
  await page.goto(base);
  await page.getByTestId("next-hero").waitFor();
  const warning = await page.getByTestId("next-warning").innerText();
  assert(warning.includes("Kan inte räkna ut nästa pass"), "explicit warning without history: " + warning);
  assert((await page.getByTestId("next-start").count()) === 0, "no start button without suggestion");
  assert((await page.getByTestId("next-badge").count()) === 0, "no badge without suggestion");
  await page.screenshot({ path: `${shots}/next-missing.png` });

  await page.getByTestId("nav-settings").click();
  await page.getByTestId("owner").fill("demo-owner");
  await page.getByTestId("repo").fill("training-data");
  await page.getByTestId("branch").fill("main");
  await page.getByTestId("token").fill(token);
  await page.getByTestId("save-settings").click();
  await page.getByTestId("nav-settings").click();
  await page.locator("[data-testid=next-hero][data-next=kondition]").waitFor({ timeout: 5000 });
  const title = await page.getByTestId("next-title").innerText();
  assert(title.includes("Kondition"), "hero shows next pass: " + title);
  assert((await page.getByTestId("next-start").innerText()) === "Starta kondition", "primary start button");
  assert((await page.getByTestId("next-last").innerText()).includes("Styrka 3"), "hero shows last pass");
  const first = page.locator("button.session-btn").first();
  assert((await first.getAttribute("data-testid")) === "start-kondition", "suggested pass sorted first");
  assert((await page.getByTestId("next-badge").count()) === 1, "one Nästa badge");
  assert((await page.getByTestId("start-kondition").innerText()).includes("Nästa"), "badge on suggested pass");
  const box = await page.getByTestId("next-start").boundingBox();
  assert(box && box.y + box.height <= 800, "start button above the fold on 360×800");
  assert(!(await page.locator("body").innerText()).includes(token), "token never rendered");
  await page.screenshot({ path: `${shots}/next-pass.png` });
  assert(methods.every((m) => m === "GET"), "history read is GET only");

  await page.getByTestId("start-styrka-1").click();
  assert((await page.getByTestId("preview-not-next").innerText()).includes("kondition"), "preview warns when not next");
  await page.getByTestId("preview-back").click();
  await page.getByTestId("next-start").click();
  await page.getByTestId("preview-is-next").waitFor();
  assert((await sessionCount(page)) === 0, "hero opens preview, does not start");
  await page.getByTestId("preview-back").click();

  github = "down";
  await page.reload();
  await page.locator("[data-testid=next-hero][data-next=kondition]").waitFor();
  await page.waitForFunction(() => document.querySelector("[data-testid=next-source]")?.className.includes("warn"), null, { timeout: 5000 }).catch(() => {});
  const src = await page.getByTestId("next-source").innerText();
  assert(src.length > 0, "source line present");
  await context.close();
}

async function runCountdown(browser) {
  const { context, page } = await newPage(browser, { audio: true });
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(base);
  await startSessionFromHome(page, "kondition", "full");
  await page.getByTestId("duration-clock").waitFor();
  const clock = page.getByTestId("duration-clock");
  const firstValue = await clock.innerText();
  assert(/^[345]$/.test(firstValue), "timed step opens with 5 s countdown: " + firstValue);
  assert((await page.getByTestId("phase-banner").innerText()) === "GÖR DIG REDO", "get-ready banner");
  assert((await page.evaluate(() => document.body.dataset.phase)) === "ready", "amber screen while getting ready");
  await page.screenshot({ path: `${shots}/countdown.png` });
  const seen = new Set();
  const until = Date.now() + 7000;
  while (Date.now() < until) {
    const value = await clock.getAttribute("data-countdown");
    seen.add(value);
    if (value === "0") break;
    await delay(80);
  }
  for (const n of ["4", "3", "2", "1", "0"]) assert(seen.has(n), `countdown shows ${n}: ${[...seen]}`);
  await page.waitForFunction(() => /^\d\d:\d\d$/.test(document.querySelector("[data-testid=duration-clock]").textContent));
  const work = await clock.innerText();
  assert(work === "00:20" || work === "00:19", "work timer starts full after countdown: " + work);
  assert((await page.getByTestId("countdown-label").innerText()) === "Tiden går", "running label");
  assert((await page.getByTestId("phase-banner").innerText()) === "TRÄNA", "work banner after countdown");
  const kinds = await page.evaluate(() => globalThis.__sounds.map((item) => item.sound));
  assert(kinds.join() === "go", "3-2-1 are vibration only, one short go beep: " + kinds);
  const ticks = await page.evaluate(() => globalThis.__vibrations.filter((p) => Array.isArray(p) && p.length === 1 && p[0] === 70).length);
  assert(ticks >= 3, "3-2-1 vibrate: " + ticks);
  await clickMore(page, "restart-countdown");
  await page.waitForFunction(() => ["4", "5"].includes(document.querySelector("[data-testid=duration-clock]")?.dataset.countdown), null, { timeout: 3000 });
  // Klar → next timed step also gets the countdown. Mobility/cardio has no RIR field.
  assert((await page.getByTestId("rir-line").count()) === 0, "no RIR line on mobility");
  await page.getByTestId("klar").click();
  assert((await page.getByTestId("rir-details").count()) === 0, "no RIR field on mobility");
  await page.getByTestId("confirm").click();
  await page.getByText("Intervallarbete").waitFor();
  assert(/^[345]$/.test(await page.getByTestId("duration-clock").innerText()), "next timed step counts down too");
  await context.close();

  // Non-timed steps have no countdown.
  const second = await newPage(browser);
  await second.page.goto(base);
  await startSessionFromHome(second.page, "styrka-1");
  await second.page.getByTestId("step-view").waitFor();
  assert((await second.page.getByTestId("countdown-label").count()) === 0, "no countdown on rep-based set");
  await second.context.close();
}

async function runRirAndProgression(browser) {
  const { context, page } = await newPage(browser);
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(base);
  await startSessionFromHome(page, "styrka-1", "full");
  // Warmup: no RIR field at all.
  await page.getByTestId("klar").click();
  assert((await page.getByTestId("rir-details").count()) === 0, "no RIR on warmup");
  await page.getByTestId("actual-weight").fill("20");
  await page.getByTestId("confirm").click();
  // Work sets: RIR collapsed and optional; save without it.
  for (let i = 0; i < 2; i += 1) {
    await page.waitForFunction(() => document.querySelector("[data-testid=step-view]") || document.querySelector("[data-testid=rest-view]"));
    if (await page.getByTestId("rest-view").count()) await page.getByTestId("step-view").waitFor({ timeout: 15000 });
    await page.getByTestId("klar").click();
    await page.getByTestId("rir-details").waitFor();
    assert(!(await page.getByTestId("actual-rir").isVisible()), "RIR collapsed");
    if (await page.getByTestId("actual-weight").inputValue() === "") await page.getByTestId("actual-weight").fill("60");
    const repsMax = await page.evaluate(() => document.querySelector("[data-testid=klar-dialog]").textContent);
    const m = repsMax.match(/Reps (\d+)–(\d+)/);
    await page.getByTestId("actual-reps").fill(m ? m[2] : "8");
    await page.screenshot({ path: `${shots}/klar-utan-rir.png` });
    await page.getByTestId("confirm").click();
  }
  await page.getByTestId("done-view").waitFor({ timeout: 15000 });
  await page.getByTestId("progression").waitFor();
  const rows = await page.getByTestId("progression-row").evaluateAll((els) => els.map((e) => e.dataset.decision));
  assert(rows.length >= 1 && rows.every((d) => d === "increase"), "top of range → increase without RIR: " + rows);
  const events = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const request = indexedDB.open("atlas-training-guided");
        request.onsuccess = () => {
          const tx = request.result.transaction("events").objectStore("events").getAll();
          tx.onsuccess = () => resolve(tx.result.filter((row) => row.type === "completion"));
        };
      })
  );
  assert(events.length === 3 && events.every((e) => e.actual.rir === null), "sets saved without RIR");
  await page.screenshot({ path: `${shots}/progression.png`, fullPage: true });
  await context.close();
}

async function runTimerEnd(browser) {
  const plan = demoPlan();
  plan.demo = true;
  const k = plan.sessions.find((x) => x.id === "kondition");
  const calf = plan.sessions.find((x) => x.id === "styrka-3").steps.find((x) => x.id === "s3-seated-calf");
  const byId = Object.fromEntries(k.steps.map((x) => [x.id, x]));
  k.steps = [
    { ...byId["k-interval"], durationSeconds: 3, restSeconds: 2 },
    { ...byId["k-recovery"], durationSeconds: 2, restSeconds: 0 },
    { ...calf, id: "t-slow-calf", durationSeconds: 2, restSeconds: 0 },
    { ...byId["k-mobility"], durationSeconds: 1, restSeconds: 0 },
  ];
  const { context, page } = await newPage(browser, { audio: true });
  await page.goto(`${base}/#plan=${encodeURIComponent(JSON.stringify(plan))}`);
  await startSessionFromHome(page, "kondition", "full");
  await page.getByTestId("duration-clock").waitFor();
  assert((await page.getByTestId("timer-hint").getAttribute("data-kind")) === "auto", "interval auto-ends");
  let sawOvertime = false;
  const watch = setInterval(async () => {
    try {
      const t = await page.locator("[data-testid=duration-clock]").innerText({ timeout: 50 });
      if (t.includes("Över tid") && !(await page.getByTestId("exercise").innerText({ timeout: 50 })).includes("Rörlighet")) sawOvertime = true;
    } catch {
      /* view changing */
    }
  }, 150);
  // Interval: 5 s countdown + 3 s work → rest view without overtime.
  await page.getByTestId("rest-view").waitFor({ timeout: 12000 });
  // Rest 2 s → recovery (auto) → calf set counted in reps: no set timer at all.
  await page.waitForFunction(() => document.querySelector("[data-testid=exercise]")?.textContent === "Sittande vadpress", null, { timeout: 20000 });
  clearInterval(watch);
  assert(!sawOvertime, "no overtime on intervals or recovery");
  assert((await page.getByTestId("duration-clock").count()) === 0, "rep set shows no set timer");
  assert((await page.getByTestId("countdown-label").count()) === 0, "rep set has no countdown");
  assert((await page.getByTestId("phase-banner").innerText()) === "TRÄNA", "rep set says TRÄNA");
  assert((await page.evaluate(() => globalThis.__atlasActiveTimer())) === null, "no timer runs during a rep set");
  const alarmsAtCalf = await page.evaluate(() => globalThis.__sounds.length);
  await delay(4000); // planned duration is 2 s: the old app rang here
  assert((await page.evaluate(() => globalThis.__sounds.length)) === alarmsAtCalf, "no beep during a rep set (ghost beep)");
  const autoEvents = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const request = indexedDB.open("atlas-training-guided");
        request.onsuccess = () => {
          const tx = request.result.transaction("events").objectStore("events").getAll();
          tx.onsuccess = () => resolve(tx.result.filter((row) => row.type === "completion"));
        };
      })
  );
  const ids = autoEvents.map((e) => e.stepId).sort();
  assert(ids.join(",") === "k-interval,k-recovery", "auto-ended steps saved: " + ids);
  assert(autoEvents.find((e) => e.stepId === "k-interval").actual.elapsedSeconds === 3, "elapsed equals planned time");
  await page.getByTestId("klar").click();
  await page.getByTestId("actual-reps").fill("12");
  await page.getByTestId("confirm").click();
  // Stretch: overtime is allowed.
  await page.waitForFunction(() => document.querySelector("[data-testid=duration-clock]")?.textContent.includes("Över tid"), null, { timeout: 12000 });
  assert((await page.getByTestId("timer-hint").getAttribute("data-kind")) === "overtime", "stretch keeps overtime");
  assert((await page.getByTestId("step-view").count()) === 1, "stretch stays until Klar");
  assert((await page.evaluate(() => globalThis.__atlasActiveTimer())) === "work", "one work timer for the stretch");
  const kinds = await page.evaluate(() => globalThis.__sounds.map((item) => item.sound));
  // Interval end, rest end, recovery end, stretch time reached. Nothing for the calf set.
  assert(kinds.filter((k) => k === "alarm").length === 4, "one alarm per timer end: " + kinds);
  assert(kinds.filter((k) => k === "go").length === 3, "start tone per timed hold: " + kinds);
  await context.close();
}

async function runGhostBeep(browser) {
  // Rest timer must die with Klar dialogs, settings and early end; nothing may ring off-screen.
  const plan = demoPlan();
  plan.demo = true;
  const s1 = plan.sessions.find((x) => x.id === "styrka-1");
  s1.steps = s1.steps.slice(0, 3).map((step) => ({ ...step, restSeconds: 7, durationSeconds: 2, load: step.load ? { ...step.load, value: step.load.value ?? 60 } : null }));
  const { context, page } = await newPage(browser, { audio: true });
  await page.goto(`${base}/#plan=${encodeURIComponent(JSON.stringify(plan))}`);
  await startSessionFromHome(page, "styrka-1", "full");
  await page.getByTestId("step-view").waitFor();
  assert((await page.evaluate(() => document.body.dataset.phase)) === "work", "green TRÄNA screen");
  assert((await page.getByTestId("duration-clock").count()) === 0, "rep set with planned duration: no set timer");
  // Klar dialog open longer than the planned set time: silent.
  await page.getByTestId("klar").click();
  await page.getByTestId("klar-dialog").waitFor();
  await delay(3000);
  assert((await page.evaluate(() => globalThis.__sounds.length)) === 0, "no beep behind the Klar dialog");
  await page.getByTestId("confirm").click();
  await page.getByTestId("rest-view").waitFor();
  assert((await page.evaluate(() => document.body.dataset.phase)) === "rest", "blue VILA screen");
  assert((await page.getByTestId("phase-banner").innerText()) === "VILA");
  assert((await page.evaluate(() => globalThis.__atlasActiveTimer())) === "rest", "exactly the rest timer runs");
  await page.screenshot({ path: `${shots}/rest-live.png` });
  // Leave for settings during the rest: the timer stops, no beep off-screen.
  await page.getByTestId("nav-settings").click();
  assert((await page.evaluate(() => globalThis.__atlasActiveTimer())) === null, "settings stop the rest timer");
  await delay(11000);
  assert((await page.evaluate(() => globalThis.__sounds.length)) === 0, "no beep while the rest is not on screen");
  await page.getByTestId("nav-settings").click();
  // The rest ran out while away (> 3 s late): advance silently.
  await page.getByTestId("step-view").waitFor();
  await delay(500);
  assert((await page.evaluate(() => globalThis.__sounds.length)) === 0, "stale rest end never rings");
  // Next rest: rings exactly once when it ends on screen.
  await page.getByTestId("klar").click();
  await page.getByTestId("confirm").click();
  await page.getByTestId("rest-view").waitFor();
  await page.waitForFunction(() => document.querySelector("[data-testid=rest-view]")?.classList.contains("rest-soon"), null, { timeout: 8000 });
  assert((await page.getByTestId("phase-banner").innerText()) === "GÖR DIG REDO", "last 5 s of rest warn in amber");
  await page.screenshot({ path: `${shots}/rest-soon.png` });
  await page.getByTestId("step-view").waitFor({ timeout: 12000 });
  await delay(1500);
  assert((await page.evaluate(() => globalThis.__sounds.map((x) => x.sound).join())) === "alarm", "one beep at rest end");
  assert((await page.evaluate(() => globalThis.__atlasActiveTimer())) === null, "rest end leaves no timer behind");
  await page.screenshot({ path: `${shots}/work-live.png` });
  // Last set: the pass ends, nothing keeps running.
  await page.getByTestId("klar").click();
  await page.getByTestId("confirm").click();
  await page.getByTestId("done-view").waitFor();
  assert((await page.evaluate(() => globalThis.__atlasActiveTimer())) === null, "done view has no timer");
  await delay(3500);
  assert((await page.evaluate(() => globalThis.__sounds.length)) === 1, "nothing rings after the pass");
  await context.close();
}


async function runGymToggle(browser) {
  const { context, page } = await newPage(browser);
  await page.goto(base);
  await page.getByTestId("gym-toggle").waitFor();
  assert((await page.getByTestId("gym-jobbgym").getAttribute("aria-pressed")) === "true", "jobbgym default");
  await page.getByTestId("gym-hemma").click();
  await page.waitForFunction(() => document.querySelector("[data-testid=gym-hemma]")?.getAttribute("aria-pressed") === "true", null, { timeout: 3000 });
  assert((await page.getByTestId("gym-hemma").getAttribute("aria-pressed")) === "true", "hemma selected");
  const meta = await page.locator("[data-testid^=start-] .muted").first().innerText();
  assert(meta.toLowerCase().includes("hemma") || meta.toLowerCase().includes("atc"), "list shows home gym: " + meta);
  await page.locator("[data-testid^=start-]").first().click();
  await page.getByTestId("preview-view").waitFor();
  const preview = await page.getByTestId("preview-meta").innerText();
  assert(/hemmagym|atc|hemma/i.test(preview), "preview location follows toggle: " + preview);
  await context.close();
}


async function runReserveAndLat(browser) {
  const plan = demoPlan();
  plan.demo = true;
  const s1 = plan.sessions.find((x) => x.id === "styrka-1");
  const reserveOf = (side) => ({
    group: "vad-hantel",
    exercise: `Sittande vadlyft, hantel, ett ben – ${side}`,
    equipment: "dumbbell",
    load: { unit: "kg", mode: "total", value: 17.5 },
    notes: "Reserv när maskinen är upptagen.",
  });
  const machine = (id, side, sideKey) => ({
    id, phase: "work", exercise: `Sittande vadpress, ett ben – ${side}`, equipment: "machine", location: "Gym", side: sideKey,
    load: { unit: "kg", mode: "total", value: 17.5 }, reps: { min: 8, max: 12, target: 12 }, durationSeconds: 56, restSeconds: 1,
    priority: 1, reserve: reserveOf(side),
  });
  const lat = {
    id: "lat-73", phase: "work", exercise: "Latsdrag", equipment: "lat", location: "Gym", side: "both",
    load: { unit: "kg", mode: "stack", value: 66 }, reps: { min: 5, max: 8, target: 8 }, restSeconds: 0, priority: 1,
  };
  s1.steps = [machine("m-l", "vänster", "left"), machine("m-r", "höger", "right"), lat];
  const { context, page } = await newPage(browser, { audio: true });
  await page.goto(`${base}/#plan=${encodeURIComponent(JSON.stringify(plan))}`);
  await startSessionFromHome(page, "styrka-1", "full");
  await page.getByTestId("step-view").waitFor();
  assert((await page.getByTestId("exercise").innerText()) === "Sittande vadpress, ett ben – vänster", "machine is the default: " + (await page.locator("body").innerText()).slice(0, 400));
  await page.getByTestId("use-reserve").click();
  await page.waitForFunction(() => document.querySelector("[data-testid=exercise]")?.textContent.includes("hantel"));
  await page.getByTestId("reserve-active").waitFor();
  await page.screenshot({ path: `${shots}/reserve.png` });
  await page.getByTestId("klar").click();
  assert((await page.getByTestId("actual-weight").inputValue()) === "17,5", "reserve has its own load");
  await page.getByTestId("confirm").click();
  await page.getByTestId("rest-view").waitFor();
  assert((await page.getByTestId("next-exercise").innerText()).includes("hantel"), "later sets of the group follow the reserve");
  await page.getByTestId("step-view").waitFor({ timeout: 8000 });
  // Back to the machine for the right side.
  await page.getByTestId("undo-reserve").click();
  await page.waitForFunction(() => document.querySelector("[data-testid=exercise]")?.textContent === "Sittande vadpress, ett ben – höger");
  await page.getByTestId("klar").click();
  await page.getByTestId("actual-weight").fill("21,25");
  await page.getByTestId("confirm").click();
  await page.waitForFunction(() => document.querySelector("[data-testid=exercise]")?.textContent === "Latsdrag", null, { timeout: 8000 });
  await page.getByTestId("klar").click();
  await page.getByTestId("actual-weight").fill("73");
  await page.getByTestId("confirm").click();
  await page.getByTestId("done-view").waitFor({ timeout: 8000 });
  const events = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const request = indexedDB.open("atlas-training-guided");
        request.onsuccess = () => {
          const tx = request.result.transaction("events").objectStore("events").getAll();
          tx.onsuccess = () => resolve(tx.result.filter((row) => row.type === "completion"));
        };
      })
  );
  const by = Object.fromEntries(events.map((e) => [e.stepId, e]));
  assert(by["m-l"].prescribed.exercise === "Sittande vadlyft, hantel, ett ben – vänster" && by["m-l"].prescribed.equipment === "dumbbell", "reserve logged as reserve");
  assert(by["m-l"].prescribed.loadGroup.startsWith("Sittande vadlyft, hantel"), "reserve has its own load group: " + by["m-l"].prescribed.loadGroup);
  assert(by["m-r"].prescribed.exercise === "Sittande vadpress, ett ben – höger" && by["m-r"].actual.weightKg === 21.25, "machine logs any plate weight");
  assert(by["lat-73"].actual.weightKg === 73 && by["lat-73"].prescribed.load.value === 66, "lat logs 73 while the plan still says 66");
  await context.close();
}


/** Gym picked before the pass: remembered, shown before Start, ATC swaps with reserves, logged on the pass. */
async function runAtcVariant(browser) {
  const plan = demoPlan();
  plan.demo = false;
  const s1 = plan.sessions.find((x) => x.id === "styrka-1");
  const stepBase = { phase: "work", location: "jobbgym", side: "both", restSeconds: 1, priority: 1 };
  s1.steps = [
    { ...stepBase, id: "lp", exercise: "Benpress", equipment: "machine", load: { unit: "kg", mode: "total", value: 100 }, reps: { min: 10, max: 12, target: 10 } },
    { ...stepBase, id: "lat", exercise: "Latsdrag", equipment: "lat", load: { unit: "kg", mode: "stack", value: 66 }, reps: { min: 8, max: 10, target: 8 } },
    { ...stepBase, id: "dp", exercise: "Hantelpress", equipment: "dumbbell", load: { unit: "kg", mode: "per_hand", value: 30 }, reps: { min: 8, max: 10, target: 8 } },
  ];
  const k = plan.sessions.find((x) => x.id === "kondition");
  const kBase = { location: "jobbgym", side: "both", restSeconds: 0, priority: 1, equipment: "bodyweight", load: null, durationSeconds: 20 };
  k.steps = [
    { ...kBase, id: "k-hard-1", phase: "cardio", exercise: "Assault bike – hård intervall 1/4" },
    { ...kBase, id: "k-easy-1", phase: "recovery", exercise: "Assault bike – lugnt mellan intervall 1 och 2" },
  ];
  const equipment = {
    schemaVersion: 1,
    id: "fixture",
    gyms: [{ id: "jobbgym" }, { id: "hemma" }],
    adaptations: {
      hemma: {
        lp: {
          exercise: "Goblet-böj", equipment: "other", load: { unit: "kg", mode: "total", value: 32 }, loadGroup: "Goblet-böj@hemma",
          reserve: { group: "g", exercise: "Goblet-böj, hantel", label: "Goblet med hantel", when: "Ingen kettlebell?", equipment: "dumbbell", load: { unit: "kg", mode: "total", value: 30 }, notes: "Eget ankare." },
        },
        lat: {
          exercise: "Chins", equipment: "bodyweight", load: null, loadGroup: "Chins@hemma",
          reserve: { group: "p", exercise: "Enarms hantelrodd, lat-ersättning", label: "Enarms hantelrodd", when: "Ingen chinsstång?", equipment: "dumbbell", load: { unit: "kg", mode: "per_hand", value: 17.5 }, notes: "Eget ankare." },
        },
        "k-hard-1": {
          exercise: "Roddmaskin – hård intervall 1/4", equipment: "bodyweight", load: null, loadGroup: "Roddmaskin – hård intervall 1/4@hemma",
          notes: "Roddmaskin, samma 4×4. Jämnt hårt RPE 8–9. Spänn fötterna rejält i remmarna (lyftarskor).",
          reserve: { group: "atc-cykel", exercise: "Träningscykel – hård intervall 1/4", label: "Träningscykel", when: "Föredrar cykel?", equipment: "bodyweight", load: null, notes: "Eget ankare." },
        },
        "k-easy-1": {
          exercise: "Roddmaskin – lugnt mellan intervall 1 och 2", equipment: "bodyweight", load: null, loadGroup: "Roddmaskin – lugnt mellan intervall 1 och 2@hemma",
          reserve: { group: "atc-cykel", exercise: "Träningscykel – lugnt mellan intervall 1 och 2", label: "Träningscykel", when: "Föredrar cykel?", equipment: "bodyweight", load: null, notes: "Eget ankare." },
        },
      },
    },
  };
  const { context, page } = await newPage(browser);
  await page.route("https://api.github.com/**", async (route) => {
    const url = route.request().url();
    const body = url.includes("/contents/plans/current.json") ? plan : url.includes("/contents/plans/equipment.json") ? equipment : null;
    if (!body) {
      await route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ message: "Not Found" }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ content: Buffer.from(JSON.stringify(body), "utf8").toString("base64"), sha: "x" }) });
  });
  await page.goto(base);
  await page.getByTestId("nav-settings").click();
  await page.getByTestId("owner").fill("demo-owner");
  await page.getByTestId("repo").fill("training-data");
  await page.getByTestId("branch").fill("main");
  await page.getByTestId("token").fill(token);
  await page.getByTestId("save-settings").click();
  await page.getByTestId("fetch-plan").click();
  await page.getByTestId("settings-ok").waitFor();
  await page.getByTestId("nav-settings").click();

  // Home: a never-confirmed choice asks for a tap; one tap confirms and is remembered.
  await page.getByTestId("gym-toggle").waitFor();
  assert((await page.getByTestId("gym-toggle").getAttribute("data-stale")) === "true", "first start asks which gym");
  assert((await page.getByTestId("gym-hemma").innerText()).includes("ATC Nacka"), "ATC Nacka button");
  const box = await page.getByTestId("gym-hemma").boundingBox();
  assert(box.height >= 60 && box.width >= 120, `big tap target: ${JSON.stringify(box)}`);
  await page.getByTestId("gym-hemma").click();
  await page.waitForFunction(() => document.querySelector("[data-testid=gym-toggle]")?.dataset.stale === "false", null, { timeout: 3000 }).catch(() => {});
  assert((await page.getByTestId("gym-toggle").getAttribute("data-stale")) === "false", "a tap confirms the gym today");
  await page.reload();
  await page.getByTestId("gym-toggle").waitFor();
  assert((await page.getByTestId("gym-hemma").getAttribute("aria-pressed")) === "true", "last choice remembered");
  assert((await page.getByTestId("gym-toggle").getAttribute("data-stale")) === "false", "same-day choice stays confirmed");
  // A choice from yesterday is remembered but must be confirmed again.
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        const request = indexedDB.open("atlas-training-guided");
        request.onsuccess = () => {
          const tx = request.result.transaction("settings", "readwrite");
          tx.objectStore("settings").put({ id: "gym", value: "hemma", chosenAt: Date.now() - 26 * 3600_000 });
          tx.oncomplete = () => resolve();
        };
      })
  );
  await page.reload();
  await page.getByTestId("gym-toggle").waitFor();
  assert((await page.getByTestId("gym-toggle").getAttribute("data-stale")) === "true", "old choice asks again");
  assert((await page.getByTestId("gym-hemma").getAttribute("aria-pressed")) === "true", "but is still preselected");
  assert((await page.getByTestId("gym-stale").innerText()).includes("ATC Nacka"), "stale note names the last gym");
  await page.screenshot({ path: `${shots}/atc-home.png` });

  // K on ATC: rower primary, training bike reserve, no treadmill.
  await page.getByTestId("start-kondition").click();
  await page.getByTestId("preview-view").waitFor();
  const kPreview = await page.getByTestId("preview-view").innerText();
  const kSwaps = await page.getByTestId("gym-swaps").innerText();
  assert(kSwaps.includes("Assault bike → Roddmaskin (reserv: Träningscykel)"), "K swap: " + kSwaps);
  assert(!/löpband/i.test(kPreview), "no treadmill in ATC K preview: " + kPreview);
  assert(kPreview.includes("Roddmaskin"), "rower is the live K plan");
  await page.screenshot({ path: `${shots}/atc-k-preview.png` });
  await page.getByTestId("preview-back").click();
  await page.getByTestId("gym-toggle").waitFor();

  // Preview repeats the choice before Start and lists the swaps.
  await page.getByTestId("start-styrka-1").click();
  await page.getByTestId("preview-view").waitFor();
  assert((await page.getByTestId("preview-gym").innerText()) === "Tränar på ATC Nacka", "preview names the gym");
  const swaps = await page.getByTestId("gym-swaps").innerText();
  assert(swaps.includes("Benpress → Goblet-böj (reserv: Goblet med hantel)"), "leg press swap: " + swaps);
  assert(swaps.includes("Latsdrag → Chins (reserv: Enarms hantelrodd)"), "lat swap: " + swaps);
  assert(!swaps.includes("Hantelpress"), "unchanged lifts are not listed");
  await page.screenshot({ path: `${shots}/atc-preview.png`, fullPage: true });
  await page.getByTestId("gym-jobbgym").click();
  await page.waitForFunction(() => document.querySelector("[data-testid=preview-gym]")?.textContent === "Tränar på Jobbgymmet", null, { timeout: 3000 }).catch(() => {});
  assert((await page.getByTestId("preview-gym").innerText()) === "Tränar på Jobbgymmet", "preview follows the tap");
  assert((await page.getByTestId("gym-swaps").count()) === 0, "no swaps at the work gym");
  await page.getByTestId("gym-hemma").click();
  await page.waitForFunction(() => document.querySelector("[data-testid=preview-gym]")?.textContent === "Tränar på ATC Nacka", null, { timeout: 3000 });
  await page.getByTestId("confirm-start").click();

  // Live: goblet is the plan, kettlebell missing -> reserve with its own load.
  await page.getByTestId("step-view").waitFor();
  assert((await page.getByTestId("exercise").innerText()) === "Goblet-böj", "ATC variant is the live plan");
  assert((await page.getByTestId("use-reserve").innerText()) === "Ingen kettlebell? Kör reserv: Goblet med hantel", "reserve button text");
  await page.getByTestId("use-reserve").click();
  await page.waitForFunction(() => document.querySelector("[data-testid=exercise]")?.textContent === "Goblet-böj, hantel");
  assert((await page.getByTestId("undo-reserve").innerText()) === "Tillbaka till Goblet-böj", "back button text");
  await page.getByTestId("klar").click();
  assert((await page.getByTestId("actual-weight").inputValue()) === "30", "reserve has its own start load");
  await page.getByTestId("confirm").click();
  await page.waitForFunction(() => document.querySelector("[data-testid=exercise]")?.textContent === "Chins", null, { timeout: 8000 });
  assert((await page.getByTestId("use-reserve").innerText()).startsWith("Ingen chinsstång?"), "chins reserve visible before the set");
  await page.getByTestId("klar").click();
  await page.getByTestId("actual-reps").fill("6");
  await page.getByTestId("confirm").click();
  await page.waitForFunction(() => document.querySelector("[data-testid=exercise]")?.textContent === "Hantelpress", null, { timeout: 8000 });
  assert((await page.getByTestId("prescribed").textContent()).includes("Plats: ATC Nacka"), "plan notes name the gym");
  await page.getByTestId("klar").click();
  await page.getByTestId("confirm").click();
  await page.getByTestId("done-view").waitFor({ timeout: 8000 });

  const rows = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const request = indexedDB.open("atlas-training-guided");
        request.onsuccess = () => {
          const tx = request.result.transaction("events").objectStore("events").getAll();
          tx.onsuccess = () => resolve(tx.result);
        };
      })
  );
  const by = Object.fromEntries(rows.filter((r) => r.type === "completion").map((r) => [r.stepId, r]));
  assert(by.lp.prescribed.location === "hemma" && by.lp.prescribed.exercise === "Goblet-böj, hantel", "reserve logged at ATC");
  assert(by.lp.prescribed.loadGroup === "Goblet-böj, hantel@hemma", "reserve anchor: " + by.lp.prescribed.loadGroup);
  assert(by.lat.prescribed.loadGroup === "Chins@hemma" && by.lat.prescribed.location === "hemma", "chins anchor");
  assert(by.dp.prescribed.loadGroup === "Hantelpress@hemma", "unswapped lift has its own ATC anchor");
  const marker = rows.find((r) => r.type === "session_completed");
  assert(marker.gymId === "hemma", "end marker records the gym: " + JSON.stringify(marker.gymId));
  await context.close();
}
