/* Ranking health, on the Insights page.
 *
 * web/ranking-health.json (scripts/build_ranking_health.py, nightly) holds one
 * row a night of the offline ranking test: hold each loved title out, rank it
 * among the real candidates, record where it lands. The chart shows the
 * median of those ranks over time, for the hand weights and for the learned
 * weights (cross-validated, the honest estimate). Lower is better. The table
 * under it shows the latest night's full numbers, and marks the set the site
 * used that night (`in_use`: learned weights ship only when they beat the hand
 * weights by fit_weights.py's margin; older rows have no `in_use`).
 *
 * The scoreboard under it sets the brain (the weight set the site uses) against
 * the same test ranked the way other apps rank: by IMDb rating, by "fans of
 * what you loved also loved" (crowd), and by your favourite genres (row
 * `baselines`, from eval_ranking.scoreboard). "x better" is the baseline's
 * median rank over the brain's.
 *
 * Pure: chartModel, latestTable, scoreboardModel. DOM: mountRankingHealth.
 */
(function (global) {
  "use strict";

  const SERIES = [
    { key: "hand", label: "Hand weights", color: "#3d9be9" },
    { key: "learned_cv", label: "Learned weights (cross-validated)", color: "#e0702f" },
    { key: "recent_hand", label: "Recent ratings, hand weights", color: "#5bb974" },
    { key: "recent_learned", label: "Recent ratings, learned weights", color: "#b07fe0" },
  ];

  function niceMax(v) {
    const step = v <= 50 ? 10 : v <= 200 ? 50 : 100;
    return Math.max(step, Math.ceil(v / step) * step);
  }

  function chartModel(rows, { w, h, pad = { l: 44, r: 12, t: 12, b: 24 } }) {
    if (!rows || rows.length < 2) return null;
    const xs = i => pad.l + (i * (w - pad.l - pad.r)) / (rows.length - 1);
    let top = 0;
    for (const r of rows) for (const s of SERIES) if (r[s.key]) top = Math.max(top, r[s.key].median);
    const yMax = niceMax(top);
    const y = v => pad.t + (h - pad.t - pad.b) * (1 - v / yMax);
    const series = SERIES.map(s => ({
      ...s,
      points: rows.map((r, i) => r[s.key] ? { x: xs(i), y: y(r[s.key].median), date: r.date, v: r[s.key].median } : null)
        .filter(Boolean),
    })).filter(s => s.points.length);   // a test with no nights yet draws no line
    return { series, y, yMax, pad, w, h, dates: rows.map(r => r.date), xs };
  }

  const pct = v => `${(v * 100).toFixed(1)}%`;

  function latestTable(rows) {
    if (!rows || !rows.length) return null;
    const r = rows[rows.length - 1];
    const inUse = r.in_use === "hand" || r.in_use === "learned" ? r.in_use : null;
    const used = { hand: "hand", learned_cv: "learned" };
    return {
      date: r.date, loved: r.loved, pool: r.pool, inUse,
      rows: SERIES.filter(s => r[s.key]).map(s => ({
        label: s.label, color: s.color, median: r[s.key].median, inUse: used[s.key] === inUse,
        r10: pct(r[s.key].r10), r20: pct(r[s.key].r20), r50: pct(r[s.key].r50), mrr: r[s.key].mrr.toFixed(3),
      })),
    };
  }

  const BASELINES = [
    { key: "crowd", label: "Fans also loved", how: "\u201cBecause you watched\u201d: titles liked by the same MovieLens viewers (films only)" },
    { key: "imdb", label: "Highest rated", how: "Sort by IMDb rating" },
    { key: "genre", label: "Your favourite genres", how: "Genre rows and filters" },
  ];

  function scoreboardModel(rows) {
    if (!rows || !rows.length) return null;
    const r = rows[rows.length - 1];
    if (!r.baselines) return null;
    const brainKey = r.in_use === "learned" && r.learned_cv ? "learned_cv" : "hand";
    const brain = r[brainKey];
    if (!brain) return null;
    const lines = [{ key: "brain", label: "Your brain", how: brainKey === "learned_cv"
      ? "Learned weights, cross-validated" : "Hand weights", median: brain.median, r10: brain.r10, times: null }];
    for (const b of BASELINES) {
      const m = r.baselines[b.key];
      if (!m) continue;
      lines.push({ key: b.key, label: b.label, how: b.how, median: m.median, r10: m.r10,
                   times: brain.median > 0 ? Math.round((m.median / brain.median) * 10) / 10 : null });
    }
    if (lines.length < 2) return null;
    const best = lines.slice(1).reduce((a, l) => (l.median < a.median ? l : a));
    return { date: r.date, pool: r.pool, lines, lead: best.times, beatsAll: lines.slice(1).every(l => l.median > brain.median) };
  }

  /* ---- DOM ---- */
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  function svgFor(m) {
    const ticks = [0, m.yMax / 2, m.yMax];
    const grid = ticks.map(t => `<line x1="${m.pad.l}" x2="${m.w - m.pad.r}" y1="${m.y(t)}" y2="${m.y(t)}" class="rh-grid"/>
      <text x="${m.pad.l - 6}" y="${m.y(t) + 4}" text-anchor="end" class="rh-axis">${t}</text>`).join("");
    const first = m.dates[0], last = m.dates[m.dates.length - 1];
    const xlab = `<text x="${m.pad.l}" y="${m.h - 6}" class="rh-axis">${esc(first)}</text>
      <text x="${m.w - m.pad.r}" y="${m.h - 6}" text-anchor="end" class="rh-axis">${esc(last)}</text>`;
    const lines = m.series.filter(s => s.points.length).map(s => {
      const d = s.points.map((p, i) => `${i ? "L" : "M"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join("");
      const end = s.points[s.points.length - 1];
      return `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round"/>
        <circle cx="${end.x}" cy="${end.y}" r="4" fill="${s.color}" stroke="var(--surface)" stroke-width="2"/>`;
    }).join("");
    return `<svg viewBox="0 0 ${m.w} ${m.h}" class="rh-svg" role="img"
      aria-label="Median rank of a held-out loved title by night; lower is better">${grid}${xlab}${lines}
      <line class="rh-cross" y1="${m.pad.t}" y2="${m.h - m.pad.b}" hidden/></svg>`;
  }

  function bindHover(box, m) {
    const svg = box.querySelector("svg"), cross = svg.querySelector(".rh-cross");
    const tip = box.querySelector(".rh-tip");
    svg.addEventListener("pointermove", ev => {
      const rect = svg.getBoundingClientRect();
      const x = ((ev.clientX - rect.left) / rect.width) * m.w;
      let i = Math.round(((x - m.pad.l) / (m.w - m.pad.l - m.pad.r)) * (m.dates.length - 1));
      i = Math.max(0, Math.min(m.dates.length - 1, i));
      const date = m.dates[i], cx = m.xs(i);
      cross.setAttribute("x1", cx); cross.setAttribute("x2", cx); cross.removeAttribute("hidden");
      tip.innerHTML = `<strong>${esc(date)}</strong>` + m.series.map(s => {
        const p = s.points.find(q => q.date === date);
        return p ? `<span><i style="background:${s.color}"></i>${esc(s.label)}: median ${p.v}</span>` : "";
      }).join("");
      tip.hidden = false;
      tip.style.left = `${Math.min(Math.max((cx / m.w) * rect.width, 80), rect.width - 80)}px`;
    });
    svg.addEventListener("pointerleave", () => { cross.setAttribute("hidden", ""); tip.hidden = true; });
  }

  async function mountRankingHealth(el) {
    let rows = [];
    try {
      const r = await fetch("ranking-health.json", { cache: "no-cache" });
      if (r.ok) rows = (await r.json()).rows || [];
      else if (r.status !== 404) throw new Error(`HTTP ${r.status}`);
    } catch (e) {
      el.querySelector(".rh-body").innerHTML = `<p class="section-blurb">Couldn't load the measurements: ${esc(e.message || e)}</p>`;
      return;
    }
    const body = el.querySelector(".rh-body");
    const t = latestTable(rows);
    if (!t) {
      body.innerHTML = '<p class="section-blurb">No measurements yet. The first is taken in the nightly update.</p>';
      return;
    }
    const m = chartModel(rows, { w: 640, h: 220 });
    const legend = `<div class="rh-legend">${t.rows.map(r =>
      `<span><i style="background:${r.color}"></i>${esc(r.label)}</span>`).join("")}</div>`;
    const chart = m
      ? `${legend}<div class="rh-chart">${svgFor(m)}<div class="rh-tip" hidden></div></div>`
      : '<p class="section-blurb">The chart starts after a second night; here is the first.</p>';
    const using = t.inUse
      ? `<p class="section-blurb rh-using">The site uses the <strong>${t.inUse === "hand" ? "hand" : "learned"} weights</strong>.
          Learned weights are used only on nights their median rank is at least 10% better than the hand weights&rsquo;.</p>`
      : "";
    body.innerHTML = `${using}${chart}
      <table class="rh-table">
        <caption>${esc(t.date)}: ${t.loved} loved titles, each ranked among ${t.pool} candidates</caption>
        <thead><tr><th scope="col">Weights</th><th scope="col">Median rank</th><th scope="col">In top 10</th>
          <th scope="col">Top 20</th><th scope="col">Top 50</th><th scope="col">MRR</th></tr></thead>
        <tbody>${t.rows.map(r => `<tr><th scope="row"><i style="background:${r.color}"></i>${esc(r.label)}</th>
          <td>${r.median}${r.inUse ? ' <span class="rh-inuse">in use</span>' : ""}</td><td>${r.r10}</td><td>${r.r20}</td><td>${r.r50}</td><td>${r.mrr}</td></tr>`).join("")}</tbody>
      </table>`;
    if (m) bindHover(body, m);
    const sb = scoreboardModel(rows);
    if (sb) {
      const max = Math.max(...sb.lines.map(l => l.median));
      const verdict = sb.beatsAll
        ? `Your next loved title lands <strong>${sb.lead}&times; nearer the top</strong> than with the best of the usual methods.`
        : "One of the usual methods ranks your loved titles higher than the brain right now.";
      body.insertAdjacentHTML("beforeend", `<div class="rh-board">
        <h3>Scoreboard</h3>
        <p class="section-blurb">The same test, ranked the way other apps rank. ${verdict}</p>
        <table class="rh-table">
          <thead><tr><th scope="col">Method</th><th scope="col">Median rank</th><th scope="col">In top 10</th><th scope="col"></th></tr></thead>
          <tbody>${sb.lines.map(l => `<tr class="${l.key === "brain" ? "rh-brain" : ""}">
            <th scope="row">${esc(l.label)}<span class="rh-how">${esc(l.how)}</span></th>
            <td>${l.median}${l.times ? ` <span class="rh-times">${l.times}&times;</span>` : ""}</td>
            <td>${pct(l.r10)}</td>
            <td class="rh-barcell"><span class="rh-bar" style="width:${Math.max(2, (l.median / max) * 100).toFixed(1)}%"></span></td></tr>`).join("")}</tbody>
        </table></div>`);
    }
  }

  const API = { chartModel, latestTable, scoreboardModel, mountRankingHealth, SERIES };
  global.RankingHealth = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
  if (typeof document !== "undefined") {
    const start = () => { const el = document.getElementById("section-ranking-health"); if (el) mountRankingHealth(el); };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
