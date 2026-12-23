/* Impressions: which titles For you showed you, per day.
 *
 * Commercial recommenders learn as much from what you were shown and passed
 * over as from what you rated. This keeps a small per-day tally in the
 * browser (title -> times shown, best place) and, once a day is over, sends
 * that day's rows to Supabase `impressions` (supabase/impressions.sql) when
 * you're signed in. A failed send keeps the rows for the next visit; days
 * older than KEEP_DAYS are dropped unsent (a soft signal, not a rating, so it
 * is not worth an outbox entry or an unsent-changes warning).
 *
 * The nightly job mirrors the table into brain.db; nothing scores with it
 * yet. Pure core + a thin wrapper. Global for classic <script> pages;
 * CommonJS export for node --test.
 */
(function (global) {
  "use strict";

  const STORAGE_KEY = "brain.impressions.v1";
  const TOP = 20;          // only the picks you could plausibly have seen
  const KEEP_DAYS = 14;

  function localDay(d) {
    const p = n => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  // log: { "2026-12-12": { "movie:550": [shown, best], ... }, ... }
  function record(log, titles, day, top = TOP) {
    const out = { ...log };
    const today = { ...(out[day] || {}) };
    titles.slice(0, top).forEach((t, i) => {
      if (!t || !t.tmdb_id || (t.kind !== "movie" && t.kind !== "tv")) return;
      const k = `${t.kind}:${t.tmdb_id}`;
      const [n, best] = today[k] || [0, Infinity];
      today[k] = [n + 1, Math.min(best, i + 1)];
    });
    out[day] = today;
    return out;
  }

  // Rows for every finished day (before `day`), in the table's shape.
  function dueRows(log, day) {
    const rows = [];
    for (const d of Object.keys(log).sort()) {
      if (d >= day) continue;
      for (const [k, [shown, best]] of Object.entries(log[d])) {
        const [kind, id] = k.split(":");
        rows.push({ tmdb_id: Number(id), kind, day: d, shown, best_rank: best });
      }
    }
    return rows;
  }

  function dropDays(log, pred) {
    const out = {};
    for (const [d, v] of Object.entries(log)) if (!pred(d)) out[d] = v;
    return out;
  }

  function cutoff(day, keep = KEEP_DAYS) {
    const d = new Date(`${day}T12:00:00`);
    d.setDate(d.getDate() - keep);
    return localDay(d);
  }

  // deps: { storage (getItem/setItem), send(rows) -> Promise, now() -> Date }
  function create({ storage, send, now = () => new Date() }) {
    function load() {
      try { const v = JSON.parse(storage.getItem(STORAGE_KEY) || "{}"); return v && typeof v === "object" ? v : {}; }
      catch (_) { return {}; }
    }
    function save(log) { try { storage.setItem(STORAGE_KEY, JSON.stringify(log)); } catch (_) { /* full: skip */ } }
    let sending = false;
    return {
      seen(titles) { save(record(load(), titles, localDay(now()))); },
      // Send finished days. Returns the number of rows sent (0 when none due,
      // or when the send failed: the rows stay for next time).
      async flush() {
        if (sending) return 0;
        const day = localDay(now());
        const old = cutoff(day);
        let log = dropDays(load(), d => d < old);
        save(log);
        const rows = dueRows(log, day);
        if (!rows.length) return 0;
        sending = true;
        try { await send(rows); }
        catch (_) { return 0; }
        finally { sending = false; }
        const sent = new Set(rows.map(r => r.day));
        save(dropDays(load(), d => sent.has(d)));
        return rows.length;
      },
    };
  }

  const API = { record, dueRows, dropDays, cutoff, localDay, create, STORAGE_KEY, TOP, KEEP_DAYS };
  global.Impressions = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
})(typeof globalThis !== "undefined" ? globalThis : this);
