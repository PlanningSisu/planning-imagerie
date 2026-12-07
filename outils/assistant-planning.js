#!/usr/bin/env node
// ---------- Assistant planning (IA) : lecture du planning hors navigateur ----------
// 07/12/2026 -- étape 1 de l'approche "boostée par l'IA" (voir docs/fonctionnalites.md §6.75).
//
// Charge le VRAI code de l'appli (js/*.js, sauf le démarrage) dans un contexte Node isolé avec un
// faux navigateur (document/localStorage factices qui ne font rien), applique le fichier de données
// réel via applyPersistedState(), puis affiche le planning TEL QUE L'APPLI LE CALCULE (trame,
// repos de garde dérivé, dépostage des absences, exceptions de semaine...) + le résultat du moteur de
// validation existant (runValidation()). Ne réimplémente AUCUNE règle : si l'appli change, l'outil
// suit automatiquement.
//
// STRICTEMENT EN LECTURE SEULE : rien n'est jamais écrit sur disque ni envoyé à GitHub (saveState,
// fetch et localStorage sont neutralisés dans le contexte).
//
// Usage : node outils/assistant-planning.js <fichier.json> <commande> [arguments]
//   semaine [AAAA-MM-JJ | +N | -N]   planning résolu d'une semaine + absences + disponibles + alertes
//                                    (défaut : semaine en cours ; +1 = semaine prochaine)
//   personnes                        liste du personnel (grade, spécialités, compétences, temps partiel...)
//   regles                           configuration du moteur de règles (JSON brut, écran "Règles")
//   cumul <AAAA-MM-JJ> <AAAA-MM-JJ>  nombre de vacations par personne et par modalité sur une période
//                                    (équité de répartition), + congés/gardes de la période
//   fermetures [AAAA-MM-JJ | +N | -N] vacations à fermer en cas de sous-effectif, selon l'ordre de
//                                    consignes-assistant.md (à côté du fichier .json)

"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const APP_DIR = path.resolve(__dirname, "..");
const JS_DIR = path.join(APP_DIR, "js");

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

// ---------- Faux navigateur ----------
// Objet "fourre-tout" : n'importe quelle propriété/appel renvoie lui-même, itération vide. Suffit
// pour le code exécuté au chargement des scripts, qui ne fait que brancher des boutons
// (document.getElementById(...).addEventListener(...), querySelectorAll(...).forEach(...)).
function makeBlackHole() {
  const fn = function () {};
  const proxy = new Proxy(fn, {
    get(_t, key) {
      if (key === Symbol.iterator) return function* () {};
      if (key === Symbol.toPrimitive) return () => "";
      if (key === "length") return 0;
      if (key === "then") return undefined; // jamais "thenable" (évite les pièges avec await)
      return proxy;
    },
    apply() { return proxy; },
    construct() { return proxy; },
    set() { return true; },
  });
  return proxy;
}

function loadApp(dataFile) {
  const hole = makeBlackHole();
  const memoryStorage = new Map();
  const sandbox = {
    console: { log() {}, info() {}, warn() {}, error: console.error, debug() {} },
    document: hole,
    navigator: hole,
    location: hole,
    XLSX: hole,
    localStorage: {
      getItem: (k) => (memoryStorage.has(k) ? memoryStorage.get(k) : null),
      setItem: (k, v) => memoryStorage.set(k, String(v)),
      removeItem: (k) => memoryStorage.delete(k),
    },
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: () => 0,
    fetch: () => Promise.reject(new Error("réseau désactivé (assistant en lecture seule)")),
    alert: () => {},
    confirm: () => false,
    prompt: () => null,
    getComputedStyle: () => hole,
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.addEventListener = () => {};
  sandbox.removeEventListener = () => {};
  const ctx = vm.createContext(sandbox);

  const files = fs.readdirSync(JS_DIR).filter((f) => /^\d\d-.*\.js$/.test(f)).sort();
  files.filter((f) => !/demarrage/.test(f)).forEach((f) => {
    vm.runInContext(fs.readFileSync(path.join(JS_DIR, f), "utf8"), ctx, { filename: f });
  });

  // Neutralise toute écriture (sécurité supplémentaire : même si une fonction appelée plus bas
  // déclenchait une sauvegarde, rien ne sortirait du processus).
  vm.runInContext(
    "saveState = function () {}; if (typeof scheduleFileSave === 'function') scheduleFileSave = function () {};",
    ctx
  );

  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(dataFile, "utf8"));
  } catch (e) {
    fail(`Impossible de lire ${dataFile} : ${e.message}`);
  }
  ctx.__raw = raw;
  vm.runInContext("applyPersistedState(__raw);", ctx);
  return ctx;
}

// Raccourci : exécute une expression dans le contexte de l'appli.
function makeEval(ctx) {
  return (code) => vm.runInContext(code, ctx);
}

// ---------- Semaine visée ----------
function setDisplayedWeek(ctx, arg) {
  ctx.__arg = arg || "0";
  vm.runInContext(`
    (function () {
      const a = String(__arg);
      if (/^[+-]?\\d+$/.test(a)) { state.weekOffset = parseInt(a, 10); return; }
      const d = new Date(a + "T00:00:00");
      if (isNaN(d)) throw new Error("Date invalide : " + a + " (attendu AAAA-MM-JJ, +N ou -N)");
      const target = mondayOfDateLocal(d);
      const base = getMonday(0);
      state.weekOffset = Math.round((target - base) / (7 * 24 * 3600 * 1000));
    })();
    function mondayOfDateLocal(d) {
      const day = d.getDay();
      const m = new Date(d); m.setHours(0, 0, 0, 0);
      m.setDate(d.getDate() + ((day === 0 ? -6 : 1) - day));
      return m;
    }
  `, ctx);
}

// ---------- Commande : personnes ----------
function cmdPersonnes(ctx) {
  const ev = makeEval(ctx);
  const rows = ev(`state.staff.slice().sort(compareStaffOrder).map((p) => {
    const tp = Object.keys(state.tempsPartiel).filter((k) => k.startsWith(p.id + "|")).map((k) => k.split("|").slice(1).join(" "));
    return {
      nom: p.prenom + " " + p.nom,
      id: p.id,
      grade: p.grade,
      cca: !!p.cca, tempsPlein: !!p.tempsPlein, horsSisu: !!p.horsSisu,
      specialites: orderedSpecialites(p).map((k) => SPECIALITES[k].label),
      competences: (typeof orderedCompetences === "function" ? orderedCompetences(p) : []),
      tempsPartiel: tp,
      depart: p.departureDate || null,
      autres: Object.fromEntries(Object.entries(p).filter(([k]) => !["id","nom","prenom","grade","specialites","competences","cca","tempsPlein","horsSisu","departureDate"].includes(k))),
    };
  })`);
  console.log(`# Personnel (${rows.length} personnes)\n`);
  rows.forEach((r) => {
    const tags = [r.grade === "senior" ? "Sénior" : "Interne", r.cca && "CCA", r.tempsPlein && "Temps plein", r.horsSisu && "Hors Sisu"].filter(Boolean).join(", ");
    let line = `- **${r.nom}** (${r.id}) — ${tags} — spé : ${r.specialites.join(" + ") || "socle"}`;
    if (r.competences.length) line += ` — compétences : ${r.competences.join(", ")}`;
    if (r.tempsPartiel.length) line += ` — temps partiel (non travaillé) : ${r.tempsPartiel.join(", ")}`;
    if (r.depart) line += ` — départ le ${r.depart}`;
    const extra = Object.keys(r.autres).length ? ` — autres : ${JSON.stringify(r.autres)}` : "";
    console.log(line + extra);
  });
}

// ---------- Commande : règles ----------
function cmdRegles(ctx) {
  const ev = makeEval(ctx);
  const out = ev(`JSON.stringify({
    rules: state.rules,
    globalRules: state.globalRules,
    gardeRule: state.gardeRule,
    fixedRuleToggles: state.fixedRuleToggles,
    vacationSpecialites: state.vacationSpecialites,
    activites: state.activities.map((a) => ({ id: a.id, nom: a.nom, urgence: !!a.urgence })),
  }, null, 2)`);
  console.log(out);
}

// ---------- Commande : semaine ----------
function cmdSemaine(ctx, arg) {
  setDisplayedWeek(ctx, arg);
  const ev = makeEval(ctx);
  const data = ev(`(function () {
    const monday = getMonday(state.weekOffset);
    const wk = weekKey(monday);
    const dates = weekIsoDates(monday);
    const name = (id) => { const p = staffById(id); return p ? p.prenom + " " + p.nom : "(inconnu " + id + ")"; };
    const slots = ["matin", "apres-midi"];
    const people = state.staff.filter((p) => !p.horsSisu && !isDepartedForDisplayedWeek(p));

    // Planning résolu
    const planning = DAYS.map((day, di) => ({
      day, iso: dates[di],
      creneaux: CRENEAUX.map((c) => ({
        creneau: c.label,
        cases: state.activities.filter((a) => isCreneauApplicable(a.id, c.id)).map((a) => {
          const key = cellKey(a.id, day, c.id);
          const ids = effectiveAssignedIds(key);
          return {
            activite: a.nom,
            ferme: !!state.fermetures[key],
            os: typeof isVacationCellOs === "function" ? !!isVacationCellOs(a, day, c) : false,
            spe: effectiveVacationSpecialite(a.id, day, c.id).map((k) => SPECIALITES[k].label).join(" + "),
            personnes: ids.map(name),
          };
        }).filter((x) => x.personnes.length || x.ferme || (!["off","bureau","hors-sisu"].includes(state.activities.find((a) => a.nom === x.activite).id))),
      })),
    }));

    // Absences / indisponibilités
    const absences = [];
    people.concat(state.staff.filter((p) => p.horsSisu)).forEach((p) => {
      const items = [];
      DAYS.forEach((day, di) => {
        const iso = dates[di];
        const m = congeCoversSlot(p.id, iso, "matin"), am = congeCoversSlot(p.id, iso, "apres-midi");
        if (m && am) items.push(day + " : congé");
        else if (m) items.push(day + " matin : congé");
        else if (am) items.push(day + " après-midi : congé");
        if (isOnReposGardeDay(p.id, iso)) items.push(day + " : repos de garde");
        if (isOnGardeDay(p.id, iso)) items.push(day + " : de garde");
        slots.forEach((s) => { if (isPersonTPOnSlot(p.id, day, s)) items.push(day + " " + creneauLabel(s).toLowerCase() + " : temps partiel"); });
      });
      if (items.length) absences.push({ nom: name(p.id), items });
    });

    // Disponibles non postés (présents, pas en temps partiel, postés nulle part, Off compris)
    const libres = [];
    DAYS.forEach((day, di) => slots.forEach((s) => {
      const iso = dates[di];
      const free = people.filter((p) => {
        if (isPersonAbsentOnIsoSlot(p.id, iso, s) || isPersonTPOnSlot(p.id, day, s)) return false;
        return !state.activities.some((a) => effectiveAssignedIds(cellKey(a.id, day, s)).includes(p.id));
      });
      const bureau = people.filter((p) => effectiveAssignedIds(cellKey("bureau", day, s)).includes(p.id) && !isPersonAbsentOnIsoSlot(p.id, iso, s));
      libres.push({
        jour: day, creneau: creneauLabel(s),
        libres: free.sort(compareStaffOrder).map((p) => name(p.id) + " (" + (p.grade === "senior" ? "S" : "I") + (orderedSpecialites(p).length ? ", " + orderedSpecialites(p).map((k) => SPECIALITES[k].abbrev).join("+") : "") + ")"),
        enBureau: bureau.map((p) => name(p.id)),
      });
    }));

    const v = runValidation();
    const clean = (x) => (typeof x === "string" ? x : (x.message || x.text || JSON.stringify(x)));
    return {
      semaine: wk, lundi: dates[0], vendredi: dates[4],
      verrouillee: isWeekLocked(wk),
      note: (state.weekNotes || {})[wk] || null,
      planning, absences, libres,
      violations: v.violations.map(clean),
      recommandations: v.recommendations.map(clean),
    };
  })()`);

  const L = [];
  L.push(`# Semaine du ${data.lundi} au ${data.vendredi}${data.verrouillee ? " (VERROUILLÉE)" : ""}`);
  if (data.note) L.push(`\nNote de la semaine : ${typeof data.note === "string" ? data.note : JSON.stringify(data.note)}`);
  L.push(`\n## Alertes du moteur de l'appli (${data.violations.length} violation(s), ${data.recommandations.length} recommandation(s))`);
  data.violations.forEach((x) => L.push(`- ⛔ ${x}`));
  data.recommandations.forEach((x) => L.push(`- ⚠️ ${x}`));
  if (!data.violations.length && !data.recommandations.length) L.push("- (aucune)");
  L.push(`\n## Absences et indisponibilités`);
  if (!data.absences.length) L.push("- (aucune)");
  data.absences.forEach((a) => L.push(`- ${a.nom} : ${a.items.join(" ; ")}`));
  L.push(`\n## Planning`);
  data.planning.forEach((d) => {
    L.push(`\n### ${d.day} ${d.iso}`);
    d.creneaux.forEach((c) => {
      const cases = c.cases.map((x) => {
        if (x.ferme) return `${x.activite} [FERMÉ]`;
        const spe = x.spe ? ` [${x.spe}]` : "";
        const os = x.os ? " [Os, non staffée]" : "";
        return `${x.activite}${spe}${os} : ${x.personnes.length ? x.personnes.join(", ") : "—"}`;
      });
      if (cases.length) L.push(`- **${c.creneau}** — ${cases.join(" | ")}`);
    });
  });
  L.push(`\n## Présents non postés (S = sénior, I = interne)`);
  data.libres.forEach((s) => {
    L.push(`- ${s.jour} ${s.creneau.toLowerCase()} : ${s.libres.length ? s.libres.join(", ") : "personne"}${s.enBureau.length ? ` — en Bureau (déplaçables) : ${s.enBureau.join(", ")}` : ""}`);
  });
  console.log(L.join("\n"));
}

// ---------- Commande : cumul (équité) ----------
function cmdCumul(ctx, debut, fin) {
  if (!/^\d{4}-\d\d-\d\d$/.test(debut || "") || !/^\d{4}-\d\d-\d\d$/.test(fin || "")) {
    fail("Usage : cumul AAAA-MM-JJ AAAA-MM-JJ");
  }
  setDisplayedWeek(ctx, debut);
  ctx.__debut = debut; ctx.__fin = fin;
  const ev = makeEval(ctx);
  const data = ev(`(function () {
    const counts = {}; // staffId -> { activite -> nb demi-journées }
    const extra = {};  // staffId -> { conges, gardes, astreintes }
    const name = (id) => { const p = staffById(id); return p ? p.prenom + " " + p.nom : id; };
    let guard = 0;
    while (guard++ < 60) {
      const monday = getMonday(state.weekOffset);
      const dates = weekIsoDates(monday);
      if (dates[0] > __fin) break;
      DAYS.forEach((day, di) => {
        const iso = dates[di];
        if (iso < __debut || iso > __fin) return;
        state.staff.forEach((p) => {
          const e = extra[p.id] || (extra[p.id] = { conges: 0, gardes: 0 });
          if (isOnCongeDay(p.id, iso)) e.conges += 1;
          if (isOnGardeDay(p.id, iso)) e.gardes += 1;
        });
        CRENEAUX.forEach((c) => state.activities.forEach((a) => {
          if (!isCreneauApplicable(a.id, c.id)) return;
          const key = cellKey(a.id, day, c.id);
          if (state.fermetures[key]) return;
          effectiveAssignedIds(key).forEach((id) => {
            const label = c.id === "astreinte" ? "Astreinte" : a.nom;
            const m = counts[id] || (counts[id] = {});
            m[label] = (m[label] || 0) + 1;
          });
        }));
      });
      state.weekOffset += 1;
    }
    return state.staff.filter((p) => !p.horsSisu).sort(compareStaffOrder).map((p) => ({
      nom: name(p.id), grade: p.grade,
      spe: orderedSpecialites(p).map((k) => SPECIALITES[k].abbrev).join("+") || "socle",
      vacations: counts[p.id] || {}, ...extra[p.id],
    }));
  })()`);
  console.log(`# Cumul du ${debut} au ${fin} (en demi-journées ; Astreinte compté à part)\n`);
  data.forEach((r) => {
    const v = Object.entries(r.vacations).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(", ");
    const total = Object.entries(r.vacations).filter(([k]) => !["Off", "Bureau", "Astreinte"].includes(k)).reduce((s, [, n]) => s + n, 0);
    console.log(`- ${r.nom} (${r.grade === "senior" ? "S" : "I"}, ${r.spe}) — total vacations ${total} — ${v || "rien"} — congés ${r.conges || 0} j — gardes ${r.gardes || 0}`);
  });
}

// ---------- Commande : fermetures (suggestion en cas de sous-effectif) ----------
// 07/12/2026, demande de Samir : "en cas de vacances on peut fermer certaines vacations, ça sera
// bien qu'on fasse des règles qui le suggèrent". Pour chaque demi-journée de la semaine : calcule la
// MEILLEURE affectation théorique des présents (couplage biparti, indépendant de qui est posté où
// aujourd'hui) sur les minimums des règles de composition -- un sénior doit avoir la spécialité de la
// vacation (ou compétence/passe-droit, comme le générateur), un sénior non utilisé peut remplacer un
// interne si la règle l'autorise (RG-008). Si le minimum n'est pas couvrable -> fermetures NÉCESSAIRES,
// dans l'ordre de `consignes-assistant.md` ("## Ordre de fermeture..."), jusqu'à ce que ça passe ; si
// couvrable mais réserve de séniors sous le seuil -> 1re fermeture de la liste qui redonne de la marge,
// À ENVISAGER. Une vacation hors de la liste n'est jamais suggérée.
function readClosureConsignes(dataFile) {
  const file = path.join(path.dirname(dataFile), "consignes-assistant.md");
  const res = { order: [], seuil: 2, file, found: false };
  if (!fs.existsSync(file)) return res;
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  let inSection = false;
  lines.forEach((l) => {
    if (/^##\s/.test(l)) { inSection = /ordre de fermeture/i.test(l); if (inSection) res.found = true; return; }
    if (!inSection) return;
    const item = l.match(/^\s*-\s+(.+?)\s*$/);
    if (item && !/[*:]/.test(item[1])) res.order.push(item[1]);
    const seuil = l.match(/seuil r[ée]serve s[ée]niors\s*:\s*(\d+)/i);
    if (seuil) res.seuil = parseInt(seuil[1], 10);
  });
  return res;
}

function cmdFermetures(ctx, arg, dataFile) {
  const cons = readClosureConsignes(dataFile);
  if (!cons.found) fail(`Section "## Ordre de fermeture..." introuvable dans ${cons.file}`);
  setDisplayedWeek(ctx, arg);
  ctx.__order = cons.order;
  ctx.__seuil = cons.seuil;
  const data = vm.runInContext(`(function () {
    const unknown = __order.filter((n) => !state.activities.some((a) => a.nom.toLowerCase() === n.toLowerCase()));
    const orderIds = __order.map((n) => (state.activities.find((a) => a.nom.toLowerCase() === n.toLowerCase()) || {}).id).filter(Boolean);
    const monday = getMonday(state.weekOffset);
    const dates = weekIsoDates(monday);
    const wk = weekKey(monday);
    const people = state.staff.filter((p) => !p.horsSisu && !isDepartedForDisplayedWeek(p));
    const name = (p) => p.prenom + " " + p.nom;

    function maxMatch(slots, persons) {
      const owner = new Array(slots.length).fill(null);
      const okIds = slots.map((s) => new Set(persons.filter((p) => s.ok(p)).map((p) => p.id)));
      function tryP(pid, seen) {
        for (let i = 0; i < slots.length; i++) {
          if (seen.has(i) || !okIds[i].has(pid)) continue;
          seen.add(i);
          if (owner[i] === null || tryP(owner[i], seen)) { owner[i] = pid; return true; }
        }
        return false;
      }
      persons.forEach((p) => tryP(p.id, new Set()));
      return owner;
    }

    // Couverture d'une demi-journée, avec un ensemble d'activités supposées fermées en plus.
    function coverage(day, cr, avail, extraClosed) {
      const creneau = CRENEAUX.find((x) => x.id === cr);
      const sSlots = [], iSlots = [], openIds = [];
      state.activities.forEach((a) => {
        if (!isCreneauApplicable(a.id, cr) || extraClosed.has(a.id)) return;
        if (state.fermetures[cellKey(a.id, day, cr)] || isVacationCellOs(a, day, creneau)) return;
        const rule = resolveCompositionRule(a.id, day, cr);
        if (!rule) return;
        openIds.push(a.id);
        const spec = effectiveVacationSpecialite(a.id, day, cr);
        for (let k = 0; k < (rule.seniorMin || 0); k++) sSlots.push({ act: a.nom, ok: (p) => compositionGrade(p, a.id, day, cr) === "senior" && generationCandidateMatchesSpecialite(p, a.id, day, cr, spec) });
        for (let k = 0; k < (rule.interneMin || 0); k++) iSlots.push({ act: a.nom, ok: (p) => {
          if (compositionGrade(p, a.id, day, cr) === "senior" && rule.allowSubstitution === false) return false;
          if (rule.requireSpecialite && spec.length && !generationCandidateMatchesSpecialite(p, a.id, day, cr, spec)) return false;
          return true;
        }});
      });
      const sOwner = maxMatch(sSlots, avail);
      const usedS = new Set(sOwner.filter(Boolean));
      const rest = avail.filter((p) => !usedS.has(p.id)).sort((a, b) => (a.grade === "senior") - (b.grade === "senior"));
      const iOwner = maxMatch(iSlots, rest);
      const used = new Set([...usedS, ...iOwner.filter(Boolean)]);
      return {
        openIds,
        missing: sSlots.filter((_, i) => !sOwner[i]).map((s) => s.act + " (sénior)").concat(iSlots.filter((_, i) => !iOwner[i]).map((s) => s.act + " (interne)")),
        reserveS: avail.filter((p) => p.grade === "senior" && !used.has(p.id)).length,
      };
    }

    const out = [];
    DAYS.forEach((day, di) => ["matin", "apres-midi"].forEach((cr) => {
      const iso = dates[di];
      const avail = people.filter((p) => !isPersonAbsentOnIsoSlot(p.id, iso, cr) && !isPersonTPOnSlot(p.id, day, cr)
        && !effectiveAssignedIds(cellKey("off", day, cr)).includes(p.id)
        && !effectiveAssignedIds(cellKey("hors-sisu", day, cr)).includes(p.id));
      const closed = new Set();
      let cov = coverage(day, cr, avail, closed);
      const before = cov;
      const necessary = [];
      // 1) Fermetures nécessaires : dans l'ordre, on garde une fermeture si elle réduit le manque.
      for (const id of orderIds) {
        if (!cov.missing.length) break;
        if (!cov.openIds.includes(id)) continue;
        const trial = new Set([...closed, id]);
        const c2 = coverage(day, cr, avail, trial);
        if (c2.missing.length < cov.missing.length) { closed.add(id); necessary.push(id); cov = c2; }
      }
      // Nettoyage : une fermeture devenue inutile après une suivante (ex. IRM 3 T fermée pour libérer
      // un sénior Gynéco, puis Mammo fermée quand même) est rouverte -- en partant de la fin de la liste
      // d'ordre (on garde de préférence les fermetures prioritaires).
      for (const id of [...necessary].reverse()) {
        if (necessary.length < 2) break;
        const without = new Set([...closed].filter((x) => x !== id));
        const c2 = coverage(day, cr, avail, without);
        if (c2.missing.length <= cov.missing.length) {
          closed.delete(id);
          necessary.splice(necessary.indexOf(id), 1);
          cov = c2;
        }
      }
      // 2) Fermeture à envisager : couvrable mais réserve sous le seuil.
      let optional = null;
      if (!cov.missing.length && cov.reserveS < __seuil) {
        for (const id of orderIds) {
          if (!cov.openIds.includes(id)) continue;
          const c2 = coverage(day, cr, avail, new Set([...closed, id]));
          if (c2.reserveS > cov.reserveS) { optional = { id, reserveApres: c2.reserveS }; break; }
        }
      }
      const actName = (id) => state.activities.find((a) => a.id === id).nom;
      const postedIn = (id) => effectiveAssignedIds(cellKey(id, day, cr)).map((pid) => { const p = staffById(pid); return p ? name(p) : pid; });
      out.push({
        day, cr: creneauLabel(cr), iso,
        manqueAvant: before.missing, reserveAvant: before.reserveS,
        necessaires: necessary.map((id) => ({ nom: actName(id), postes: postedIn(id) })),
        manqueApres: cov.missing, reserveApres: cov.reserveS,
        envisager: optional ? { nom: actName(optional.id), postes: postedIn(optional.id), reserveApres: optional.reserveApres } : null,
      });
    }));
    return { wk, lundi: dates[0], vendredi: dates[4], locked: isWeekLocked(wk), unknown, order: orderIds.map((id) => state.activities.find((a) => a.id === id).nom), slots: out };
  })()`, ctx);

  const L = [];
  L.push(`# Fermetures suggérées — semaine du ${data.lundi} au ${data.vendredi}${data.locked ? " (VERROUILLÉE)" : ""}`);
  L.push(`\nOrdre de fermeture (consignes) : ${data.order.join(" → ")} ; seuil réserve séniors : ${cons.seuil}`);
  if (data.unknown.length) L.push(`⚠️ Noms inconnus dans les consignes (ignorés) : ${data.unknown.join(", ")}`);
  const nec = data.slots.filter((s) => s.manqueAvant.length);
  const opt = data.slots.filter((s) => s.envisager); // y compris après des fermetures nécessaires
  L.push(`\n## ⛔ Fermetures nécessaires (minimum non couvrable avec les présents) — ${nec.length} demi-journée(s)`);
  if (!nec.length) L.push("- aucune");
  nec.forEach((s) => {
    const ferm = s.necessaires.map((f) => `**${f.nom}**${f.postes.length ? ` (actuellement : ${f.postes.join(", ")})` : ""}`).join(", ");
    L.push(`- ${s.day} ${s.iso} ${s.cr.toLowerCase()} : manque ${s.manqueAvant.join(", ")} → fermer ${ferm || "(rien dans la liste ne suffit)"}` +
      (s.manqueApres.length ? ` ; ⚠️ reste non couvert : ${s.manqueApres.join(", ")}` : ` ; ensuite réserve séniors ${s.reserveApres}`));
  });
  L.push(`\n## ⚠️ Fermetures à envisager (couvrable, mais réserve de séniors < ${cons.seuil})`);
  if (!opt.length) L.push("- aucune");
  opt.forEach((s) => {
    L.push(`- ${s.day} ${s.iso} ${s.cr.toLowerCase()} : réserve ${s.reserveApres} sénior(s)${s.necessaires.length ? " (après les fermetures nécessaires)" : ""} → fermer aussi **${s.envisager.nom}**${s.envisager.postes.length ? ` (actuellement : ${s.envisager.postes.join(", ")})` : ""} porterait la réserve à ${s.envisager.reserveApres}`);
  });
  L.push(`\nRéserve de séniors par demi-journée (après fermetures nécessaires) : ` + data.slots.map((s) => `${s.day.slice(0, 3)} ${s.cr === "Matin" ? "M" : "AM"} ${s.reserveApres}`).join(", "));
  L.push(`\n(Calcul théorique : meilleure répartition possible des présents sur les minimums des règles, spécialités comprises — pas la répartition actuelle. Les jours fériés ne sont pas connus de l'appli.)`);
  console.log(L.join("\n"));
}

// ---------- Point d'entrée ----------
// Utilisable aussi comme module (analyses ponctuelles) : require("./assistant-planning.js").loadApp(...)
module.exports = { loadApp, setDisplayedWeek };

if (require.main === module) {
  const [, , dataFile, cmd, ...args] = process.argv;
  if (!dataFile || !cmd) {
    fail("Usage : node outils/assistant-planning.js <fichier.json> <semaine|personnes|regles|cumul|fermetures> [arguments]");
  }
  const ctx = loadApp(path.resolve(dataFile));
  try {
    if (cmd === "semaine") cmdSemaine(ctx, args[0]);
    else if (cmd === "personnes") cmdPersonnes(ctx);
    else if (cmd === "regles") cmdRegles(ctx);
    else if (cmd === "cumul") cmdCumul(ctx, args[0], args[1]);
    else if (cmd === "fermetures") cmdFermetures(ctx, args[0], path.resolve(dataFile));
    else fail(`Commande inconnue : ${cmd}`);
  } catch (e) {
    fail(`Erreur : ${e.stack || e.message}`);
  }
}
