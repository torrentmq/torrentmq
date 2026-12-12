// The library reaches for `window.crypto` and `window.location`.
// Under Node we alias window to globalThis and give it a mutable location.
const g = globalThis as any;
g.window = globalThis;
Object.defineProperty(globalThis, "location", {
  value: { hostname: "localhost", protocol: "http:" },
  writable: true,
  configurable: true,
});
