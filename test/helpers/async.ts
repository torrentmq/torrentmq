import { vi } from "vitest";

/**
 * Poll until `fn` returns truthy. Uses setImmediate so it keeps working while
 * vitest fake timers are installed (see `fake_timers`).
 */
export async function until<T>(
  fn: () => T | Promise<T>,
  { timeout = 5_000, label = "condition" } = {},
): Promise<NonNullable<T>> {
  const start = performance.now();
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (performance.now() - start > timeout)
      throw new Error(`until(${label}) timed out after ${timeout}ms`);
    await new Promise<void>((r) => setImmediate(r));
  }
}

/** Fake the timers the library uses, but leave setImmediate/microtasks real so WebCrypto keeps flowing. */
export function fake_timers() {
  vi.useFakeTimers({
    toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval", "Date"],
  });
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Let in-flight async work (WebCrypto verify/decrypt, microtask-delivered messages) finish.
 * Use before asserting that something did NOT happen. Real time, unaffected by fake timers.
 */
export async function settle(ms = 150) {
  const end = performance.now() + ms;
  while (performance.now() < end) await new Promise<void>((r) => setImmediate(r));
}
