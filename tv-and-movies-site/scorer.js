/* The JS scorer — mirror of brain/scoring.py score_candidate.
 *
 * Pinned to the Python implementation by tests/fixtures/scoring_parity.json
 * (see tests/js/scorer.test.js + tests/test_scoring_parity.py). The scoring
 * parameters are passed in via `params` (weights / role_weights /
 * status_multipliers) so there is a single source of truth — data.json — and
 * the fixture can freeze identical numbers for both languages.
 *
 * Exposed as a global for classic <script> pages and as a CommonJS export for
 * `node --test`.
 */
(function (global) {
  "use strict";

  function roleWeight(roleWeights, role) {
    return (roleWeights[role] != null) ? roleWeights[role] : 1.0;
  }

  const NEUTRAL_AFFINITY = 0.5;
  // quality: the IMDb rating onto 0..1 between these (brain.scoring).
  const QUALITY_FLOOR = 5.0, QUALITY_CEIL = 10.0;
  // sustained: a show's good hours, sliding scale from IMDb 7.0 (data.json
  // `good_hours`, brain.seasons) onto 0..1 as log(1 + h) / log(1 + CAP).
  const SUSTAINED_CAP_HOURS = 100.0;

  // Neighbour dimensions arrive precomputed in data.json (`feat`: np = people,
  // nk = keywords), from brain.scoring.neighbor_score against the seen-set as
  // of the nightly bake (nc = MovieLens fans, ns = plot summary); a rating
  // made today moves them tomorrow. Missing = 0,
  // as in Python when a title has no neighbours.
  // A rating word's STATUS_AFFINITY from data.json, or null (unknown word,
  // or params without status_affinity: the your-people bonus then stays 0).
  function statusAffinityOf(params, word) {
    const sa = params.status_affinity;
    return sa && typeof sa[word] === "number" ? sa[word] : null;
  }

  function featValue(cand, key) {
    const v = cand.feat && cand.feat[key];
    return typeof v === "number" ? v : 0;
  }
  function qualityScore(r) {
    if (r === null || r === undefined) return NEUTRAL_AFFINITY;
    return Math.max(0, Math.min(1, (r - QUALITY_FLOOR) / (QUALITY_CEIL - QUALITY_FLOOR)));
  }

  function sustainedScore(kind, h) {
    if (kind !== "tv") return 0;
    if (h === null || h === undefined) return NEUTRAL_AFFINITY;
    return Math.min(1, Math.log1p(h) / Math.log1p(SUSTAINED_CAP_HOURS));
  }

  // Mean affinity over the candidate's tags the seen-set has an opinion on;
  // neutral when none are judged. Mirror of brain.scoring._affinity_score.
  function affinityScore(candTags, amap) {
    let sum = 0, n = 0;
    for (const tag of (candTags || [])) {
      if (amap.has(tag)) { sum += amap.get(tag); n++; }
    }
    return n === 0 ? NEUTRAL_AFFINITY : sum / n;
  }

  // `profile` is a prebuilt taste profile (see web/taste-profile.js) — the
  // seen-graph derived once, not rebuilt per candidate.
  function scoreCandidate(cand, profile, mood, params) {
    mood = mood || [];
    const weights = params.weights;
    const roleWeights = params.role_weights;
    const statusMult = params.status_multipliers;
    const narratives = params.narratives || [];

    const personToSeen = profile.seenByPerson;
    const personRatings = profile.personRatings || new Map();
    // brain.scoring.person_multiplier: your own rating of a person, else the
    // strongest (largest absolute) multiplier among their seen titles; null
    // when the credit carries none.
    const multOf = p => {
      const rated = personRatings.get(p.id);
      if (rated != null && statusMult[rated] != null) return statusMult[rated];
      const sources = personToSeen.get(p.id);
      if (!sources || sources.length === 0) return null;
      let best = 0;
      for (const t of sources) {
        const m = (statusMult[t.status || "ok"] != null) ? statusMult[t.status || "ok"] : 1.0;
        if (Math.abs(m) > Math.abs(best)) best = m;
      }
      return best;
    };
    const seenTones = profile.seenTones;
    const seenGenres = profile.seenGenres;

    // people_overlap: each candidate person picks up the status multiplier of
    // the strongest-reacted seen title they appear in (largest absolute value).
    let totalW = 0, matchedW = 0;
    for (const p of cand.people) {
      const w = roleWeight(roleWeights, p.role);
      totalW += w;
      const best = multOf(p);
      if (best !== null) matchedW += w * best;
    }
    // Divided by the loved multiplier so 1.0 = every credit from a loved title
    // (mirror of brain.scoring.loved_weighted_overlap; same op order for parity).
    const peopleOverlap = totalW > 0
      ? Math.max(0, Math.min(1.0, matchedW / totalW / statusMult.loved)) : 0;

    // tone / genre / narrative: preference affinity, not set-membership fraction.
    // All three default to [] — a web-ingested title can arrive without
    // tone_tags or genres, and Python tolerates None here (scoring.py's
    // `or []`). Dereferencing them directly blanked the whole page.
    const candTones = cand.tone_tags || [];
    const candGenres = cand.genres || [];
    const candNarratives = cand.narratives || [];
    const toneMatch = affinityScore(candTones, profile.toneAffinity);
    const genreFit = affinityScore(candGenres, profile.genreAffinity);
    const narrativeMatch = affinityScore(candNarratives, profile.narrativeAffinity);
    // Still surfaced in reason strings (presentation only).
    const seenNarratives = profile.seenNarratives;
    const sharedTones = candTones.filter(t => seenTones.has(t));
    const sharedGenres = candGenres.filter(g => seenGenres.has(g));
    const sharedNarratives = candNarratives.filter(n => seenNarratives.has(n));

    // Dedupe to mirror Python's `set(mood)` (brain/scoring.py::_mood_score).
    // Dividing by the RAW length diverged from the Python scorer whenever the
    // caller passed a repeated tone: mood ["surreal","surreal","weird"] over a
    // candidate tagged only "surreal" scored 2/3 here and 1/2 there. Today's
    // chips are a Set so the UI can't produce one, but scoreCandidate is a
    // shared seam and the two engines must agree for every input, not just
    // the ones one caller happens to send (ADR 0002).
    const moodTones = [...new Set(mood)];
    let moodMatch = 0.5;
    let moodMatched = [];
    if (moodTones.length > 0) {
      moodMatched = moodTones.filter(m => candTones.includes(m));
      moodMatch = moodMatched.length / moodTones.length;
    }

    const breakdown = {
      tone_match: toneMatch,
      people_overlap: peopleOverlap,
      genre_fit: genreFit,
      mood_match: moodMatch,
      narrative_match: narrativeMatch,
      neighbor_people: featValue(cand, "np"),
      neighbor_keywords: featValue(cand, "nk"),
      neighbor_crowd: featValue(cand, "nc"),
      neighbor_story: featValue(cand, "ns"),
      quality: qualityScore(cand.imdb_rating),
      sustained: sustainedScore(cand.kind, cand.good_hours),
    };
    // The order the terms are added in (export_stremio_addon.JS_SUM_ORDER
    // repeats it so the add-on's ties break the way the site's do).
    const ORDER = ["tone_match", "people_overlap", "genre_fit", "mood_match", "narrative_match",
                   "neighbor_people", "neighbor_keywords", "neighbor_crowd", "neighbor_story", "quality",
                   "sustained"];
    let score = 0;
    for (const k of ORDER) score += (weights[k] || 0) * breakdown[k];
    // Your people (brain.scoring.rated_people_score): the summed enjoyment of
    // the distinct people you rated, each times its weight, clamped to
    // +-cap / cap, times a fixed bonus from data.json (0 when a build predates
    // it). Added last. Weights (brain.scoring.rated_people_weights): a crew
    // credit counts 1; an actor counts by their share of the episodes,
    // cand.cw = {person id: 0..1} (brain.full_cast; data.json ships it for
    // rated people only), which also brings in people below the top-billed
    // cast. An actor missing from cw counts 1.
    const bonusW = params.rated_people_bonus || 0;
    const cap = params.rated_people_cap || 3;
    const cw = cand.cw || {};
    const ratedW = new Map();
    const ratedName = new Map();
    for (const p of cand.people) {
      const r = personRatings.get(p.id);
      if (r == null || statusAffinityOf(params, r) == null) continue;
      const w = p.role === "actor" && cw[p.id] != null ? cw[p.id] : 1;
      ratedW.set(p.id, Math.max(ratedW.has(p.id) ? ratedW.get(p.id) : 0, w));
      if (!ratedName.has(p.id)) ratedName.set(p.id, p.name);
    }
    for (const key of Object.keys(cw)) {
      const id = Number(key);
      if (ratedW.has(id)) continue;
      const r = personRatings.get(id);
      if (r == null || statusAffinityOf(params, r) == null) continue;
      ratedW.set(id, cw[key]);
      ratedName.set(id, (params.person_names || {})[key] || key);
    }
    let ratedSum = 0;
    for (const [id, w] of ratedW) ratedSum += (statusAffinityOf(params, personRatings.get(id)) - 0.5) * 2 * w;
    const ratedNames = [...ratedName.values()];
    const ratedPeople = Math.max(-cap, Math.min(cap, ratedSum)) / cap;
    score += bonusW * ratedPeople;

    // reasons, sorted by contribution (presentation only — not part of parity).
    const pairs = [];
    const totalPeopleW = cand.people.reduce((s, p) => s + roleWeight(roleWeights, p.role), 0);
    for (const p of cand.people) {
      const rated = personRatings.get(p.id);
      if (rated != null && statusMult[rated] != null) {
        // Your own rating of the person drives this credit, so the reason names it.
        const contrib = totalPeopleW > 0
          ? roleWeight(roleWeights, p.role) * statusMult[rated] / totalPeopleW / statusMult.loved
            * weights.people_overlap : 0;
        pairs.push([contrib, `You rated ${p.name} (${p.role}) ${rated}`]);
        continue;
      }
      const sources = personToSeen.get(p.id);
      if (!sources || sources.length === 0) continue;
      // This person's actual share of the score — same arithmetic and order as
      // brain.scoring._build_reasons: role x strongest multiplier / total / loved.
      let best = 0;
      for (const t of sources) {
        const m = (statusMult[t.status || "ok"] != null) ? statusMult[t.status || "ok"] : 1.0;
        if (Math.abs(m) > Math.abs(best)) best = m;
      }
      const contrib = totalPeopleW > 0
        ? roleWeight(roleWeights, p.role) * best / totalPeopleW / statusMult.loved
          * weights.people_overlap : 0;
      // Annotate each shared title with the status that drives its pull. A
      // person with two credits on one seen title is indexed under it twice;
      // name each title once (brain.scoring._build_reasons does the same).
      const names = [...new Set(sources)]
        .map(t => (t.status && t.status !== "ok") ? `${t.name} (${t.status})` : t.name)
        .join(", ");
      pairs.push([contrib, `Shares ${p.name} (${p.role}) with ${names}`]);
    }
    // Tone, genre and story reasons show weight x that dimension's value, the
    // number the card's legend shows (brain.scoring._build_reasons). One that
    // rounds to 0.000 (tags only seen on hated titles) is not a reason.
    const share = dim => weights[dim] * breakdown[dim];
    if (sharedTones.length > 0 && share("tone_match") >= 0.0005) {
      pairs.push([share("tone_match"), `Tone match: ${[...sharedTones].sort().join(", ")}`]);
    }
    if (sharedGenres.length > 0 && share("genre_fit") >= 0.0005) {
      pairs.push([share("genre_fit"), `Shared genres: ${[...sharedGenres].sort().join(", ")}`]);
    }
    if (moodMatched.length > 0) {
      const c = moodMatched.length / moodTones.length * weights.mood_match;
      pairs.push([c, `Mood match: ${[...moodMatched].sort().join(", ")}`]);
    }
    if (sharedNarratives.length > 0 && share("narrative_match") >= 0.0005) {
      const c = share("narrative_match");
      const labels = sharedNarratives.slice().sort().map(id => {
        const f = narratives.find(n => n.id === id);
        return f ? f.label : id;
      });
      const shown = labels.slice(0, 3).join(", ");
      const more = labels.length > 3 ? ` (+${labels.length - 3} more)` : "";
      pairs.push([c, `Narrative match: ${shown}${more}`]);
    }
    // Neighbour reasons: the share each neighbour dimension adds, and (for
    // people) the seen title it sits closest to, when the bake named one.
    if (share("neighbor_people") >= 0.0005) {
      const near = cand.feat && cand.feat.npn;
      pairs.push([share("neighbor_people"),
        near ? `Close to ${near} in cast and crew` : "Close to titles you loved in cast and crew"]);
    }
    if (share("neighbor_keywords") >= 0.0005) {
      const near = cand.feat && cand.feat.nkn;
      pairs.push([share("neighbor_keywords"),
        near ? `Close to ${near} in themes` : "Close to titles you loved in themes"]);
    }
    if (share("neighbor_crowd") >= 0.0005) {
      const near = cand.feat && cand.feat.ncn;
      pairs.push([share("neighbor_crowd"),
        near ? `Fans of ${near} love it too` : "Fans of titles you loved love it too"]);
    }
    if (share("neighbor_story") >= 0.0005) {
      const near = cand.feat && cand.feat.nsn;
      pairs.push([share("neighbor_story"), near ? `Story like ${near}` : "Story like titles you loved"]);
    }
    if (share("quality") >= 0.0005 && cand.imdb_rating != null) {
      pairs.push([share("quality"), `IMDb ${cand.imdb_rating}`]);
    }
    if (share("sustained") >= 0.0005 && cand.good_hours) {
      pairs.push([share("sustained"), `Stays good on IMDb for ${cand.good_hours} hours`]);
    }
    const bonus = bonusW * ratedPeople;
    if (Math.abs(bonus) >= 0.0005) {
      const who = [...new Set(ratedNames)];
      pairs.push([bonus, `Your people: ${who.slice(0, 3).join(", ")}` + (who.length > 3 ? ` (+${who.length - 3} more)` : "")]);
    }
    pairs.sort((a, b) => b[0] - a[0]);
    // "+0.250" or "-0.105" (someone from a disliked or hated title counts
    // against it); a value that rounds to zero reads "+0.000". Same as
    // brain.scoring._signed.
    const signed = c => { const v = c.toFixed(3); return v === "-0.000" ? "+0.000" : (v[0] === "-" ? v : "+" + v); };
    const reasons = pairs.map(([c, t]) => `(${signed(c)}) ${t}`);

    return { title: cand, score, breakdown, reasons, rated_people: ratedPeople };
  }

  // Params for scoring against a profile that isn't the owner's whole seen-set
  // (More like this: one seed title; Watch together: another person). The
  // neighbour dimensions in `feat` were computed against the owner's profile,
  // so they carry no meaning there: use the hand weights (params.hand_weights
  // when shipped) with the neighbour dimensions switched off.
  function forOtherProfile(params) {
    const w = { ...(params.hand_weights || params.weights) };
    w.neighbor_people = 0;
    w.neighbor_keywords = 0;
    w.neighbor_crowd = 0;
    w.neighbor_story = 0;
    return { ...params, weights: w };
  }

  global.scoreCandidate = scoreCandidate;
  global.Scorer = { scoreCandidate, forOtherProfile };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = { scoreCandidate, forOtherProfile };
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
