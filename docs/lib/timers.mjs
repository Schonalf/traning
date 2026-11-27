/**
 * The one place that owns live timers. At most one timer (rest or a timed
 * hold) runs at a time; starting one stops the previous. Every render, Klar,
 * skip, end and navigation calls stopAll(). Callbacks get a token and must
 * check isCurrent(token) after any await, so a callback that was in flight
 * when its timer was stopped can never ring or advance afterwards.
 */
export function createTimerHub(clock = globalThis) {
  let current = null; // { kind, id }
  let generation = 0;

  function stopAll() {
    generation += 1;
    if (current) clock.clearInterval(current.id);
    current = null;
  }

  function start(kind, fn, everyMs) {
    stopAll();
    const token = generation;
    const id = clock.setInterval(() => {
      if (token === generation) fn(token);
    }, everyMs);
    current = { kind, id };
    return token;
  }

  return {
    start,
    stopAll,
    isCurrent: (token) => token === generation && current != null,
    active: () => (current ? current.kind : null),
  };
}
