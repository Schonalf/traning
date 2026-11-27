/**
 * Timer signals that disturb background music as little as possible.
 *
 * What a web page can and cannot do on Android (Chrome/Brave, both Chromium):
 * - A page can never set another app's volume or ask Spotify to duck. Only the
 *   OS does that, based on the "audio focus" type the browser requests.
 * - An <audio> element joins the tab's media session and requests focus.
 *   Chromium picks the type from the clip length
 *   (media/base/media_content_type.cc, kMinimumContentDurationSecs = 5):
 *     > 5 s  -> AUDIOFOCUS_GAIN (persistent): music apps stop and usually stay
 *               stopped. This was the old default and why the music died.
 *     <= 5 s -> AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK: Android lowers the music
 *               for the length of the clip and restores it by itself.
 *   So "duck" uses a ~1.2 s clip. Whether the music app ducks or briefly
 *   pauses is up to that app (most duck; a brief pause resumes by itself).
 * - Web Audio (an oscillator) takes no audio focus: it is mixed on top of the
 *   music, which is left completely alone, but it can drown in loud music.
 * - navigator.vibrate works in Android Chrome/Brave after the first tap on the
 *   page. It never touches audio. iPhone Safari ignores it.
 */

export const SAMPLE_RATE = 22050;
/** Duck alarm: must stay well under 5 s so Chromium asks for transient (duck) focus. */
export const DUCK_ALARM_SECONDS = 1.2;
export const MAX_TRANSIENT_SECONDS = 5;
/** A timed hold that hit zero longer ago than this is not signalled (no stale alarm). */
export const WORK_END_STALE_MS = 3000;

export const SOUND_MODES = Object.freeze({
  duck: "Kort pip – musiken sänks en sekund",
  mix: "Pip ovanpå musiken – musiken rörs inte",
  vibrate: "Bara vibration",
  off: "Tyst",
});
export const SOUND_MODE_NOTES = Object.freeze({
  duck: "Pipet är drygt en sekund. Android sänker musiken under tiden och höjer den själv igen. Telefonen vibrerar också.",
  mix: "Pipet läggs ovanpå musiken utan att den sänks. Kan vara svårt att höra om musiken är hög. Telefonen vibrerar också.",
  vibrate: "Inget ljud alls. Bara vibration – känns bäst med telefonen i fickan eller handen.",
  off: "Varken ljud eller vibration. Bara skärmen visar när vilan är slut.",
});

export const DEFAULT_SIGNAL = Object.freeze({ mode: "duck", volume: "medium" });
export const VOLUME_LEVELS = Object.freeze({ low: 0.35, medium: 0.65, high: 1 });
export const VOLUME_LABELS = Object.freeze({ low: "Låg", medium: "Mellan", high: "Hög" });

/** Vibration patterns (ms on/off). */
export const VIBRATE = Object.freeze({
  alarm: [400, 150, 400, 150, 400],
  tick: [70],
  go: [250],
});

/**
 * Settings saved by older versions used { enabled, volume, music: "pause" | "duck" }.
 * "pause" is never kept: it is what stopped the music.
 */
export function normalizeSignal(raw) {
  const value = raw && typeof raw === "object" ? raw : {};
  let mode = Object.hasOwn(SOUND_MODES, value.mode) ? value.mode : null;
  if (!mode) mode = value.enabled === false ? "off" : DEFAULT_SIGNAL.mode;
  return {
    mode,
    volume: Object.hasOwn(VOLUME_LEVELS, value.volume) ? value.volume : DEFAULT_SIGNAL.volume,
  };
}

export function soundsOn(signal) {
  return signal.mode === "duck" || signal.mode === "mix";
}

export function vibrationOn(signal) {
  return signal.mode !== "off";
}

/** Only 3-2-1 of the 5 s get-ready countdown get a tick. */
export function preBeepFor(left) {
  return left >= 1 && left <= 3;
}

/** True when a timed hold that reached zero should still ring now. */
export function workEndIsFresh(secondsLeft) {
  return typeof secondsLeft === "number" && secondsLeft <= 0 && -secondsLeft * 1000 <= WORK_END_STALE_MS;
}

/** Soft tone: sine with a little square, short fades (no clicks). */
function tone(out, startSec, durSec, freq, amp = 0.8) {
  const start = Math.floor(startSec * SAMPLE_RATE);
  const len = Math.floor(durSec * SAMPLE_RATE);
  const fade = Math.min(Math.floor(0.01 * SAMPLE_RATE), Math.floor(len / 4));
  for (let i = 0; i < len && start + i < out.length; i += 1) {
    const t = i / SAMPLE_RATE;
    const sine = Math.sin(2 * Math.PI * freq * t);
    const square = sine >= 0 ? 1 : -1;
    let env = 1;
    if (i < fade) env = i / fade;
    else if (i > len - fade) env = (len - i) / fade;
    out[start + i] = Math.max(-1, Math.min(1, out[start + i] + amp * env * (0.8 * sine + 0.2 * square)));
  }
}

/** Alarm: "bi-bu bi-bu" (1400/1900 Hz) in 1.2 s. No silence padding. */
export function alarmSamples(seconds = DUCK_ALARM_SECONDS) {
  const out = new Float32Array(Math.ceil(seconds * SAMPLE_RATE));
  [0, 0.25, 0.6, 0.85].forEach((s, k) => tone(out, s, 0.2, k % 2 ? 1900 : 1400));
  return out;
}

export function goSamples() {
  const out = new Float32Array(Math.ceil(0.4 * SAMPLE_RATE));
  tone(out, 0, 0.35, 1800);
  return out;
}

/** Web Audio note list for the "mix" mode: [frequency, startSec, durSec]. */
export const MIX_NOTES = Object.freeze({
  alarm: [[1400, 0, 0.2], [1900, 0.25, 0.2], [1400, 0.6, 0.2], [1900, 0.85, 0.2]],
  go: [[1800, 0, 0.35]],
  tick: [[1200, 0, 0.1]],
});

/** 16-bit mono PCM WAV. */
export function encodeWav(samples, sampleRate = SAMPLE_RATE) {
  const bytes = 44 + samples.length * 2;
  const buf = new ArrayBuffer(bytes);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i += 1) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, "RIFF");
  v.setUint32(4, bytes - 8, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, "data");
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Uint8Array(buf);
}
