/**
 * Gym toggle (jobbgym / hemmagym=ATC) and per-gym exercise adaptations.
 * Loads come from plans/equipment.json; weights are never copied between variants.
 */

export const GYM_IDS = ["jobbgym", "hemma"];
export const DEFAULT_GYM_ID = "jobbgym";

export const GYM_OPTIONS = [
  { id: "jobbgym", label: "Jobbgymmet", shortLabel: "Jobb" },
  { id: "hemma", label: "Hemmagym (ATC)", shortLabel: "Hemma" },
];

export function normalizeGymId(value) {
  return GYM_IDS.includes(value) ? value : DEFAULT_GYM_ID;
}

export function gymLabel(gymId) {
  const id = normalizeGymId(gymId);
  return GYM_OPTIONS.find((item) => item.id === id)?.label || id;
}

export function gymShortLabel(gymId) {
  const id = normalizeGymId(gymId);
  return GYM_OPTIONS.find((item) => item.id === id)?.shortLabel || id;
}

/** Stable progression key: exercise plus gym, never mix variant loads.
 * When an event is given, prefer its prescribed identity. Events with no
 * exercise, location or loadGroup are treated as legacy and follow the step.
 */
export function loadGroupKey(step, event) {
  if (event) {
    const explicit = event.prescribed?.loadGroup;
    if (explicit) return String(explicit);
    const exercise = event.prescribed?.exercise;
    const location = event.prescribed?.location;
    if (exercise || location) {
      return `${exercise || step?.exercise || ""}@${location || step?.location || ""}`;
    }
  }
  if (step?.loadGroup) return String(step.loadGroup);
  const exercise = step?.exercise || "";
  const location = step?.location || "";
  return `${exercise}@${location}`;
}

export function equipmentPath() {
  return "plans/equipment.json";
}

export function validateEquipment(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "ogiltig utrustningsfil" };
  }
  const gyms = Array.isArray(input.gyms) ? input.gyms : [];
  const ids = new Set(gyms.map((g) => g && g.id).filter(Boolean));
  if (!ids.has("jobbgym") || !ids.has("hemma")) {
    return { ok: false, error: "utrustningsfilen måste beskriva jobbgym och hemma" };
  }
  const adaptations = input.adaptations && typeof input.adaptations === "object" ? input.adaptations : {};
  return {
    ok: true,
    equipment: {
      schemaVersion: input.schemaVersion || 1,
      id: typeof input.id === "string" ? input.id : "",
      updatedAt: typeof input.updatedAt === "string" ? input.updatedAt : "",
      defaultGymId: normalizeGymId(input.defaultGymId),
      gyms,
      adaptations,
      notInToggle: input.notInToggle || null,
    },
  };
}

function patchStep(step, patch, gymId) {
  const next = { ...step, ...patch, location: gymId };
  if (patch.load !== undefined) next.load = patch.load === null ? null : { ...patch.load };
  if (patch.reps !== undefined) next.reps = patch.reps === null ? null : { ...patch.reps };
  next.loadGroup = patch.loadGroup || `${next.exercise}@${gymId}`;
  return next;
}

/**
 * Return a copied session/plan catalog with steps adapted to gymId.
 * Unknown gyms fall back to jobbgym. Missing equipment leaves the plan as-is
 * except location is still set when gymId is hemma only if adaptations exist? No:
 * if no equipment file, do not invent substitutions; still relabel location
 * only when we have adaptations or gymId is jobbgym (original).
 */
export function adaptCatalog(catalog, gymId, equipment) {
  if (!catalog) return catalog;
  const id = normalizeGymId(gymId);
  const adaptations = equipment?.adaptations?.[id] || {};
  const steps = (catalog.steps || []).map((step) => {
    const patch = adaptations[step.id];
    if (patch) return patchStep(step, patch, id);
    return { ...step, location: id, loadGroup: step.loadGroup || `${step.exercise}@${id}` };
  });
  return { ...catalog, location: id, steps };
}

export function adaptPlan(plan, gymId, equipment) {
  if (!plan) return plan;
  const id = normalizeGymId(gymId);
  return {
    ...plan,
    sessions: (plan.sessions || []).map((session) => adaptCatalog(session, id, equipment)),
  };
}

/** Whether a finished set belongs to the same progression variant as the plan step. */
export function sameLoadGroup(step, event) {
  if (!step || !event) return false;
  const prescribed = event.prescribed || {};
  if (prescribed.loadGroup) return prescribed.loadGroup === loadGroupKey(step);
  if (prescribed.exercise && prescribed.exercise !== step.exercise) return false;
  if (prescribed.location && prescribed.location !== step.location) return false;
  return true;
}
