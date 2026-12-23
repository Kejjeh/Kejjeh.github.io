/* Diversity re-rank for For you's "All picks".
 *
 * Pure score order lets one franchise or one director fill the top of the
 * list (three Star Trek films in a row). Commercial rankers finish with a
 * re-ranking step for this; here it is a small greedy pass over the ranked
 * picks:
 *
 *  - Spread: a pick that would be the (MAX_SHARED + 1)th in the top N from
 *    the same franchise (collection) or with the same creator, showrunner,
 *    director or writer waits until the picks that don't repeat run out.
 *  - Wildcard: one slot (place WILDCARD_AT + 1) goes to the best pick among
 *    the top POOL whose main genre is none of the picks' above it, so the
 *    list always shows one thing outside your usual lane. It carries
 *    `wildcard: true` for the card's badge.
 *
 * Presentation only: scores are unchanged, and the picks below the top N
 * keep score order. Pure. Global for classic <script> pages; CommonJS export
 * for node --test.
 */
(function (global) {
  "use strict";

  const MAX_SHARED = 2;
  const WILDCARD_AT = 4;
  const POOL = 100;
  const CREATIVE = new Set(["creator", "showrunner", "director", "writer"]);

  function keysOf(t) {
    const out = new Set();
    for (const p of t.people || []) if (CREATIVE.has(p.role)) out.add(`p${p.id}`);
    if (t.collection_id) out.add(`c${t.collection_id}`);
    return out;
  }

  function diversify(recs, n, { maxShared = MAX_SHARED, wildcardAt = WILDCARD_AT, pool = POOL } = {}) {
    if (!recs || recs.length <= 1 || n <= 1) return recs ? recs.slice() : [];
    const used = new Map();
    const picked = [], deferred = [];
    for (const rec of recs) {
      if (picked.length >= n) break;
      const keys = keysOf(rec.title);
      if ([...keys].some(k => (used.get(k) || 0) >= maxShared)) { deferred.push(rec); continue; }
      for (const k of keys) used.set(k, (used.get(k) || 0) + 1);
      picked.push(rec);
    }
    for (const rec of deferred) { if (picked.length >= n) break; picked.push(rec); }

    let top = picked.map(r => ({ ...r, wildcard: false }));
    if (n > wildcardAt && top.length > wildcardAt) {
      // Compare main genres (TMDb lists the main one first): requiring no
      // shared genre at all left the slot empty on real data.
      const main = t => (t.genres || [])[0];
      const above = new Set(top.slice(0, wildcardAt).map(r => main(r.title)));
      const inTop = new Set(top.slice(0, wildcardAt).map(r => r.title));
      const wild = recs.slice(0, pool).find(r => !inTop.has(r.title) &&
        main(r.title) && !above.has(main(r.title)));
      if (wild) {
        top = top.filter(r => r.title !== wild.title);
        top.splice(wildcardAt, 0, { ...wild, wildcard: true });
        top = top.slice(0, n);
      }
    }
    const shown = new Set(top.map(r => r.title));
    return top.concat(recs.filter(r => !shown.has(r.title)));
  }

  const API = { diversify, keysOf, MAX_SHARED, WILDCARD_AT, POOL };
  global.Diversify = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
})(typeof globalThis !== "undefined" ? globalThis : this);
