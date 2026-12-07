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

// ---------- Point d'entrée ----------
// Utilisable aussi comme module (analyses ponctuelles) : require("./assistant-planning.js").loadApp(...)
module.exports = { loadApp, setDisplayedWeek };

if (require.main === module) {
  const [, , dataFile, cmd, ...args] = process.argv;
  if (!dataFile || !cmd) {
    fail("Usage : node outils/assistant-planning.js <fichier.json> <semaine|personnes|regles|cumul> [arguments]");
  }
  const ctx = loadApp(path.resolve(dataFile));
  try {
    if (cmd === "semaine") cmdSemaine(ctx, args[0]);
    else if (cmd === "personnes") cmdPersonnes(ctx);
    else if (cmd === "regles") cmdRegles(ctx);
    else if (cmd === "cumul") cmdCumul(ctx, args[0], args[1]);
    else fail(`Commande inconnue : ${cmd}`);
  } catch (e) {
    fail(`Erreur : ${e.stack || e.message}`);
  }
}
