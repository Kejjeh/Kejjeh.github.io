/* rate-people.js: Confirm's "People" tab. Rate actors (and directors,
 * writers) by face, fast.
 *
 * The list is the people in the titles you've seen, most-seen first, with
 * their TMDb photo. One tap rates (the five person words); tapping the
 * selected word again clears it. A search box finds anyone on TMDb. Ratings
 * go through the family rater (family-rater.js) and so through the page's
 * durable outbox, exactly like rating a person on their pop-up card; they
 * land in Supabase person_ratings and the nightly bake carries them into
 * brain.db and data.json.
 *
 * Photos: TMDb /person/{id} for profile_path, at most `concurrency` calls in
 * flight, remembered in localStorage (a person with no photo is remembered as
 * "-"; a network error or a 5xx is not, so it is asked again next visit).
 *
 * Pure (tested under node --test): rankPeople, viewPeople, faceUrl,
 * createFaces, parseSearch. DOM: mountRatePeople.
 */
(function (global) {
  "use strict";

  const WORDS = [["loved", "Loved"], ["liked", "Liked"], ["ok", "OK"], ["disliked", "Disliked"], ["hated", "Hated"]];
  const RATINGS = WORDS.map(w => w[0]);
  // The role filters. "maker" is everyone behind the camera who shapes a
  // title's story: creators, showrunners and writers.
  const ROLES = {
    actor: new Set(["actor"]),
    director: new Set(["director"]),
    maker: new Set(["creator", "showrunner", "writer"]),
  };
  const PAGE = 24;
  // Per person: '{"p": photo url or null, "g": TMDb gender}' (gender 1 =
  // woman, 2 = man, 3 = non-binary, 0 = not set). v1 kept only the photo.
  const STORE_PREFIX = "person:v2:";
  const GENDERS = { women: 1, men: 2 };

  function faceUrl(path) {
    return typeof path === "string" && /^\/[\w.-]+$/.test(path) ? `https://image.tmdb.org/t/p/w185${path}` : null;
  }

  /* People of one role group in the brain's titles, with how many of your
     seen titles they are in. Only people in at least one seen title, most
     seen first; ties by loved, then by how many unwatched picks they're in
     (so rating them moves more), then by name. */
  function rankPeople(titles, role) {
    const roles = ROLES[role] || ROLES.actor;
    const out = new Map();
    for (const t of titles || []) {
      const once = new Set();
      for (const p of t.people || []) {
        if (!roles.has(p.role)) continue;
        const id = Number(p.id);
        if (!Number.isInteger(id) || id <= 0 || once.has(id)) continue;
        once.add(id);
        let e = out.get(id);
        if (!e) { e = { id, name: p.name || `Person ${id}`, seen: 0, loved: 0, picks: 0, top: null }; out.set(id, e); }
        if (t.seen) {
          e.seen++;
          if (t.status === "loved") e.loved++;
          // The title you're likeliest to know them from: a loved one first.
          if (!e.top || (t.status === "loved" && e.topStatus !== "loved")) { e.top = t.name; e.topStatus = t.status; }
        } else {
          e.picks++;
        }
      }
    }
    return [...out.values()]
      .filter(e => e.seen > 0)
      .sort((a, b) => b.seen - a.seen || b.loved - a.loved || b.picks - a.picks || a.name.localeCompare(b.name))
      .map(({ topStatus, ...e }) => e);
  }

  /* The list on screen. `ratingOf(id)` -> word or null. view "open" is the
     people still to rate (plus anyone rated this visit, so a card doesn't
     jump away under your finger: `keep` holds their ids); "rated" is the
     rated ones, loved first. */
  function viewPeople(people, ratingOf, view, keep) {
    const kept = keep || new Set();
    if (view === "rated") {
      const order = Object.fromEntries(RATINGS.map((r, i) => [r, i]));
      return people.filter(p => ratingOf(p.id))
        .sort((a, b) => order[ratingOf(a.id)] - order[ratingOf(b.id)]);
    }
    return people.filter(p => !ratingOf(p.id) || kept.has(p.id));
  }

  /* The gender filter over a list in order. genderOf(p) -> TMDb gender, or
     undefined while unknown. Returns the matches, and `pending`: the unknown
     people before the point where `need` matches are found, to look up next.
     gender "all" passes everyone. */
  function genderView(people, gender, genderOf, need) {
    const code = GENDERS[gender];
    if (!code) return { rows: people, pending: [] };
    const rows = [], pending = [];
    for (const p of people) {
      const g = genderOf(p);
      if (g === undefined) { if (rows.length < need) pending.push(p); continue; }
      if (g === code) rows.push(p);
    }
    return { rows, pending };
  }

  function detail(p) {
    if (p.fromSearch) return p.knownFor ? `Known for ${p.knownFor}` : "From TMDb";
    const parts = [`In ${p.seen} you've seen`];
    if (p.loved) parts.push(`${p.loved} loved`);
    if (p.picks) parts.push(`${p.picks} unwatched pick${p.picks === 1 ? "" : "s"}`);
    return parts.join(" · ");
  }

  /* TMDb /search/person results -> people cards. */
  function parseSearch(body) {
    const rows = body && Array.isArray(body.results) ? body.results : [];
    return rows.filter(r => r && Number.isInteger(r.id) && r.id > 0 && r.name).map(r => ({
      id: r.id,
      name: r.name,
      photo: faceUrl(r.profile_path),
      fromSearch: true,
      gender: Number.isInteger(r.gender) ? r.gender : null,
      dept: r.known_for_department || null,
      knownFor: (r.known_for || []).map(k => k.title || k.name).filter(Boolean).slice(0, 2).join(", ") || null,
    }));
  }

  /* Person lookups (TMDb /person/{id}): info(id) -> Promise<{photo, gender}
     | null> (null: unknown for now, asked again next visit), get(id) ->
     Promise<photo url|null>, known(id) -> the info already in hand or
     undefined (no call). */
  function createFaces(opts) {
    const fetchFn = opts.fetch;
    const apiKey = opts.apiKey || "";
    const storage = opts.storage || null;
    const limit = Math.max(1, opts.concurrency || 4);
    const pending = new Map();
    let active = 0;
    const waiting = [];
    const done = new Map();      // id -> {photo, gender}
    const read = k => {
      try {
        const v = storage ? storage.getItem(STORE_PREFIX + k) : null;
        if (!v) return null;
        const o = JSON.parse(v);
        return { photo: faceUrl(o.p ? o.p.replace("https://image.tmdb.org/t/p/w185", "") : null), gender: Number.isInteger(o.g) ? o.g : 0 };
      } catch (_) { return null; }
    };
    const write = (k, info) => {
      try { if (storage) storage.setItem(STORE_PREFIX + k, JSON.stringify({ p: info.photo, g: info.gender })); } catch (_) { /* private mode */ }
    };

    async function slot(task) {
      if (active >= limit) await new Promise(r => waiting.push(r));
      active++;
      try { return await task(); } finally {
        active--;
        const next = waiting.shift();
        if (next) next();
      }
    }

    async function fromTmdb(id) {
      let resp;
      try {
        resp = await slot(() => fetchFn(`https://api.themoviedb.org/3/person/${id}?api_key=${encodeURIComponent(apiKey)}`));
      } catch (_) { return null; }
      let info;
      if (resp.status === 404) info = { photo: null, gender: 0 };
      else if (!resp.ok) return null;
      else {
        let body;
        try { body = await resp.json(); } catch (_) { return null; }
        info = { photo: faceUrl(body && body.profile_path), gender: Number.isInteger(body && body.gender) ? body.gender : 0 };
      }
      write(id, info);
      done.set(id, info);
      return info;
    }

    function info(id) {
      const n = Number(id);
      if (!Number.isInteger(n) || n <= 0) return Promise.resolve(null);
      if (done.has(n)) return Promise.resolve(done.get(n));
      if (pending.has(n)) return pending.get(n);
      const stored = read(n);
      let p;
      if (stored) { done.set(n, stored); p = Promise.resolve(stored); }
      else if (!apiKey) p = Promise.resolve(null);
      else p = fromTmdb(n);
      pending.set(n, p);
      return p;
    }

    const get = id => info(id).then(i => (i ? i.photo : null));

    function known(id) {
      const n = Number(id);
      if (done.has(n)) return done.get(n);
      const stored = read(n);
      if (stored) { done.set(n, stored); return stored; }
      return undefined;
    }

    // What a search hit already says (photo, gender) needs no lookup.
    // `visitOnly` keeps it out of storage (a failed lookup, asked again next visit).
    function remember(id, photo, gender, visitOnly) {
      if (done.has(id)) return;
      const i = { photo: photo || null, gender: Number.isInteger(gender) ? gender : 0 };
      done.set(id, i);
      if (!visitOnly) write(id, i);
    }

    return { get, info, known, remember };
  }

  /* ---- DOM ---- */
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const initials = name => String(name || "?").split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join("");

  function cardHtml(p, rating) {
    const name = esc(p.name);
    return `<li class="rp-card${rating ? ` rp-is-${esc(rating)}` : ""}" data-id="${p.id}">
      <div class="rp-face" data-fam-person="${p.id}" tabindex="0" role="button" aria-label="Open ${name}'s card">
        <span class="rp-initials" aria-hidden="true">${esc(initials(p.name))}</span>
      </div>
      <div class="rp-name">${name}</div>
      <div class="rp-meta">${esc(detail(p))}</div>
      <div class="rp-btns" role="group" aria-label="Rate ${name}">${WORDS.map(([w, label]) =>
        `<button type="button" class="rp-btn rp-${w}" data-word="${w}" aria-pressed="${rating === w}">${label}</button>`).join("")}</div>
    </li>`;
  }

  /* panel: an empty element. deps:
   *   titles          data.json titles
   *   rater           Promise<FamilyRater rater | null> (CardGlue.rater())
   *   loaded          optional Promise: the saved ratings are in
 *   fetch, storage, apiKey   for photos and search
   *   notify(msg)     optional */
  function mountRatePeople(panel, deps) {
    const d = Object.assign({ notify() {} }, deps);
    const faces = createFaces({ fetch: d.fetch, apiKey: d.apiKey, storage: d.storage, concurrency: 4 });
    const st = { role: "actor", gender: "all", view: "open", shown: PAGE, query: "", hits: null, keep: new Set(), rater: null, byRole: {} };
    const genderOf = p => {
      if (p.fromSearch && Number.isInteger(p.gender)) return p.gender;
      const k = faces.known(p.id);
      return k ? k.gender : undefined;
    };
    let looking = false;
    const ratingOf = id => (st.rater ? st.rater.personRating(id) : null) || null;
    const people = role => st.byRole[role] || (st.byRole[role] = rankPeople(d.titles, role));

    panel.innerHTML = `
      <p class="section-blurb rp-intro">Rate the people you know by face. Tap a word to rate, tap it again to clear. Tap a photo for their card.</p>
      <div class="rp-bar">
        <div class="search-mode rp-roles" role="group" aria-label="Which people">
          <button type="button" class="mode-btn active" data-role="actor">Actors</button>
          <button type="button" class="mode-btn" data-role="director">Directors</button>
          <button type="button" class="mode-btn" data-role="maker">Writers &amp; creators</button>
        </div>
        <div class="tone-views rp-genders" role="group" aria-label="Women or men">
          <button type="button" data-gender="all" aria-pressed="true">Everyone</button>
          <button type="button" data-gender="women" aria-pressed="false">Women</button>
          <button type="button" data-gender="men" aria-pressed="false">Men</button>
        </div>
        <div class="tone-views rp-views" role="group" aria-label="Which cards">
          <button type="button" data-view="open" aria-pressed="true">To rate</button>
          <button type="button" data-view="rated" aria-pressed="false">Rated</button>
        </div>
        <input type="search" class="rp-search" placeholder="Find anyone on TMDb…" aria-label="Find a person">
      </div>
      <p class="search-count rp-count"></p>
      <ul class="rp-grid"></ul>
      <button type="button" class="auth-btn rp-more" hidden>Show more</button>`;
    const grid = panel.querySelector(".rp-grid");
    const count = panel.querySelector(".rp-count");
    const more = panel.querySelector(".rp-more");

    function base() {
      if (st.hits) return st.hits;
      return viewPeople(people(st.role), ratingOf, st.view, st.keep);
    }
    function list() { return genderView(base(), st.gender, genderOf, st.shown).rows; }

    /* With Women or Men picked, look up the genders of the people still
       unknown, in list order, until a page of matches is found. */
    async function lookUp() {
      if (looking) return;
      looking = true;
      try {
        for (;;) {
          const v = genderView(base(), st.gender, genderOf, st.shown);
          if (!v.pending.length) break;
          count.textContent = `Looking up ${v.pending.length > PAGE ? "more" : v.pending.length} people on TMDb… (${v.rows.length} found)`;
          const batch = v.pending.slice(0, PAGE);
          const got = await Promise.all(batch.map(p => faces.info(p.id)));
          // Anyone TMDb couldn't answer for counts as not set this visit,
          // so a dead connection can't loop.
          batch.forEach((p, i) => { if (!got[i]) faces.remember(p.id, null, 0, true); });
          draw(true);
        }
      } finally { looking = false; }
      draw(true);
    }

    function draw(fromLookUp) {
      if (!fromLookUp && st.gender !== "all") lookUp();
      const all = list();
      const rows = all.slice(0, st.shown);
      if (st.hits) count.textContent = all.length ? `${all.length} on TMDb for “${st.query}”` : `No one on TMDb matches “${st.query}”.`;
      else if (st.view === "rated") count.textContent = all.length ? `${all.length} rated` : "No one rated in this group yet.";
      else if (st.gender !== "all") count.textContent = `${all.length} ${st.gender} found so far, most-seen first`;
      else count.textContent = `${all.length} to rate, most-seen first`;
      if (looking) count.textContent += " · looking up more on TMDb…";
      if (st.rater && !st.rater.canWrite()) count.textContent += " · Log in (top right) to save ratings.";
      if (!st.rater) count.textContent += " · Ratings can't be saved on this page right now.";
      grid.innerHTML = rows.map(p => cardHtml(p, ratingOf(p.id))).join("");
      more.hidden = all.length <= st.shown;
      for (const li of grid.querySelectorAll(".rp-card")) fillFace(li);
    }

    function fillFace(li) {
      const id = Number(li.dataset.id);
      const box = li.querySelector(".rp-face");
      faces.get(id).then(url => {
        if (!url || !box.isConnected || box.querySelector("img")) return;
        const img = global.document.createElement("img");
        img.src = url; img.alt = ""; img.loading = "lazy"; img.decoding = "async";
        img.onerror = () => img.remove();
        box.appendChild(img);
      });
    }

    function repaintCard(id) {
      const li = grid.querySelector(`.rp-card[data-id="${id}"]`);
      if (!li) return;
      const r = ratingOf(id);
      li.className = `rp-card${r ? ` rp-is-${r}` : ""}`;
      for (const b of li.querySelectorAll(".rp-btn")) b.setAttribute("aria-pressed", String(b.dataset.word === r));
    }

    async function rate(id, word) {
      if (!st.rater) { d.notify("Ratings can't be saved here right now."); return; }
      const p = list().find(x => x.id === id);
      const next = ratingOf(id) === word ? null : word;
      st.keep.add(id);
      const pending = st.rater.setPersonRating(id, p ? p.name : null, next);
      repaintCard(id);   // the rater's map is set before its write goes out
      const res = await pending;
      repaintCard(id);
      if (res && res.ok && global.document && global.CustomEvent) {
        global.document.dispatchEvent(new global.CustomEvent("famcard:rated", { detail: { key: `person:${id}`, value: next } }));
      }
    }

    panel.addEventListener("click", e => {
      const btn = e.target.closest("button");
      if (!btn || !panel.contains(btn)) return;
      if (btn.dataset.word) {
        const li = btn.closest(".rp-card");
        if (li) rate(Number(li.dataset.id), btn.dataset.word);
      } else if (btn.dataset.role) {
        st.role = btn.dataset.role; st.shown = PAGE; st.keep.clear();
        for (const b of panel.querySelectorAll("[data-role]")) b.classList.toggle("active", b === btn);
        draw();
      } else if (btn.dataset.gender) {
        st.gender = btn.dataset.gender; st.shown = PAGE;
        for (const b of panel.querySelectorAll("[data-gender]")) b.setAttribute("aria-pressed", String(b === btn));
        draw();
      } else if (btn.dataset.view) {
        st.view = btn.dataset.view; st.shown = PAGE; st.keep.clear();
        for (const b of panel.querySelectorAll("[data-view]")) b.setAttribute("aria-pressed", String(b === btn));
        draw();
      } else if (btn === more) {
        st.shown += PAGE; draw();
      }
    });

    // Another place rated someone (their pop-up card): show it here too.
    if (global.document) global.document.addEventListener("famcard:rated", e => {
      const k = e.detail && e.detail.key;
      if (typeof k === "string" && k.startsWith("person:")) repaintCard(Number(k.slice(7)));
    });

    let timer = null, seq = 0;
    panel.querySelector(".rp-search").addEventListener("input", e => {
      const q = e.target.value.trim();
      clearTimeout(timer);
      timer = setTimeout(async () => {
        const mine = ++seq;
        st.query = q; st.shown = PAGE;
        if (!q) { st.hits = null; draw(); return; }
        if (!d.apiKey) { st.hits = []; draw(); return; }
        let hits = [];
        try {
          const r = await d.fetch(`https://api.themoviedb.org/3/search/person?query=${encodeURIComponent(q)}&api_key=${encodeURIComponent(d.apiKey)}`);
          if (!r.ok) throw new Error(`TMDb said ${r.status}`);
          hits = parseSearch(await r.json());
        } catch (err) {
          if (mine !== seq) return;
          st.hits = []; draw();
          count.textContent = `Search failed: ${err.message || err}`;
          return;
        }
        if (mine !== seq) return;
        for (const h of hits) faces.remember(h.id, h.photo, h.gender);
        st.hits = hits; draw();
      }, 300);
    });

    draw();
    Promise.resolve(d.rater).then(r => { st.rater = r || null; draw(); }, () => draw());
    // Ratings load after the rater is handed over; redraw once they're in.
    Promise.resolve(d.loaded).then(() => draw(), () => draw());
  }

  const API = { rankPeople, viewPeople, genderView, faceUrl, createFaces, parseSearch, detail, mountRatePeople, RATINGS, ROLES, GENDERS };
  global.RatePeople = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
})(typeof globalThis !== "undefined" ? globalThis : this);
