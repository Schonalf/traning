/** Formatting for the live (glance) view. Pure, unit tested. */
import { loadModeLabel, sideLabel } from "./equipment.mjs";

function kg(value) {
  return String(value).replace(".", ",");
}

/**
 * Big dose line: what to do this set.
 * { main: "8 reps × 105 kg", sub: "mål 8 (8–10) · totalt" }
 */
export function doseParts(step) {
  if (!step) return { main: "", sub: "" };
  const parts = [];
  const sub = [];
  if (step.reps) {
    const { min, max, target } = step.reps;
    const goal = target ?? max ?? min;
    parts.push(`${goal ?? "?"} reps`);
    if (min != null && max != null && min !== max) sub.push(`spann ${min}–${max}`);
  } else if (step.durationSeconds != null) {
    parts.push(formatSeconds(step.durationSeconds));
  }
  if (step.load) {
    parts.push(step.load.value == null ? "? kg" : `${kg(step.load.value)} kg`);
    const mode = loadModeLabel(step.load.mode);
    if (step.load.value == null) sub.push("vikten är okänd – fyll i vid Klar");
    else if (mode) sub.push(mode);
  }
  if (step.side === "left" || step.side === "right") sub.push(sideLabel(step.side));
  return { main: parts.join(" × ") || "Kör enligt planen", sub: sub.join(" · ") };
}

export function formatSeconds(total) {
  const s = Math.max(0, Math.round(total));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return r ? `${m} min ${r} s` : `${m} min`;
}

/** "Set 2 av 3" for the step at `index`; warmups and work sets are counted apart. "" for a lone warmup. */
export function setPosition(steps, index) {
  const step = steps?.[index];
  if (!step) return "";
  const warm = step.phase === "warmup";
  const same = steps.filter((s) => s.exercise === step.exercise && (s.phase === "warmup") === warm);
  const n = same.indexOf(step) + 1;
  if (same.length > 1) return `Set ${n} av ${same.length}`;
  return warm ? "" : "Ett set";
}
