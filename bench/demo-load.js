// Cold-load probe for the public notes demo (docs/benchmark-report.md §6).
// Use: open a fresh isolated browser context, pass INIT as the navigation's init script,
// load https://rtse-demo.fly.dev/, wait ~3 s, then evaluate READ in the page.
// All times are ms since navigation start.

// INIT: runs before the page's own scripts.
(() => {
  const m = (window.__m = { longest: 0 });
  new PerformanceObserver((l) => { for (const e of l.getEntries()) m.longest = Math.max(m.longest, e.duration); })
    .observe({ type: "longtask", buffered: true });
  new MutationObserver(() => {
    if (!m.online && document.getElementById("status")?.dataset.s === "online") m.online = performance.now();
  }).observe(document, { subtree: true, attributes: true, attributeFilter: ["data-s"] });
})();

// READ: paste as the evaluated function.
// () => {
//   const r = (s) => performance.getEntriesByType("resource").find((e) => e.name.includes(s));
//   const w = r(".wasm"), t = r("/demo/token");
//   return { online: Math.round(__m.online), longestTask: Math.round(__m.longest),
//     wasm: w && [Math.round(w.startTime), Math.round(w.responseEnd)], token: t && [Math.round(t.startTime), Math.round(t.responseEnd)] };
// }
