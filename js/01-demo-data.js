// ---------- Données de démo ----------

// Spécialités : couleur = spécialité, forme = grade (rectangle pour sénior, arrondi pour interne).
// "specialites: []" = interne socle (pas encore de spécialité).
// Les internes spécialisés ont deux spécialités -> chip en dégradé bicolore (voir chipVisual()).
const SPECIALITES = {
  digestif: { label: "Digestif", abbrev: "Dig", bg: "#dcfce7", border: "#22c55e", text: "#14532d" },
  uro: { label: "Uro", abbrev: "Uro", bg: "#dbeafe", border: "#3b82f6", text: "#1e3a8a" },
  gyneco: { label: "Gynéco", abbrev: "Gyn", bg: "#fce7f3", border: "#ec4899", text: "#9d174d" },
  thorax: { label: "Thorax", abbrev: "Tho", bg: "#fef9c3", border: "#eab308", text: "#713f12" },
  os: { label: "Os", abbrev: "Os", bg: "#ffffff", border: "#64748b", text: "#1e293b" },
};
// Le fond teinté des cases "spécialité de vacation" (.tint-digestif etc.) est codé en dur dans
// style.css, aligné sur ces mêmes couleurs `bg` — pas de champ séparé ici pour éviter la duplication.

// Ordre canonique des spécialités : toujours affichées/dégradées dans cet ordre,
// quel que soit l'ordre de saisie (ex. "Gynéco + Thorax", jamais "Thorax + Gynéco").
const SPECIALITE_ORDER = ["digestif", "uro", "gyneco", "thorax", "os"];

// RG-045 (07/12/2026, demande de Samir : "une vacation qui maintenant est mixte... je veux que ça
// apparaisse en couleur avec une barre diagonale, et surtout dans les stats... autant le faire de
// manière pérenne") : state.vacationSpecialites[key]/state.vacationSpecialitesWeekly[key] acceptent
// désormais soit une chaîne (comme avant, 1 seule spécialité propriétaire) soit un tableau de 2 clés
// ("mixte", ex. IRM 1.5T le vendredi = Dig+Uro). normalizeVacationSpec() est le point d'entrée unique
// qui ramène n'importe quelle valeur brute (chaîne, tableau, absente) à la forme canonique : un
// tableau de 0, 1 ou 2 clés SPECIALITES valides, triées selon SPECIALITE_ORDER. "Os" n'est jamais
// mixable (RG-011, une vacation Os n'est de toute façon jamais staffée) -- si elle apparaît avec une
// autre spécialité dans un tableau, elle est retirée plutôt que de produire une paire absurde.
function normalizeVacationSpec(raw) {
  if (!raw) return [];
  let arr = Array.isArray(raw) ? [...new Set(raw)] : [raw];
  arr = arr.filter((k) => SPECIALITES[k]);
  if (arr.length > 1) arr = arr.filter((k) => k !== "os");
  arr.sort((a, b) => SPECIALITE_ORDER.indexOf(a) - SPECIALITE_ORDER.indexOf(b));
  return arr.slice(0, 2);
}

// Libellé affiché pour un tableau de spécialité(s) déjà normalisé -- "Digestif" pour 1 seule,
// "Digestif + Uro" pour une paire mixte. Jamais appelée sur une valeur brute non normalisée.
function vacationSpecLabel(specs) {
  return specs.map((k) => SPECIALITES[k].label).join(" + ");
}

// Style inline d'une pastille/étiquette de vacation mixte (RG-045), aligné sur les pastilles de
// spécialité simple (07/12/2026, retour de Samir : "les couleurs semblent curieuses, harmonise") :
// une pastille simple a une bordure ET un texte de la couleur vive de sa spécialité, la 1re version
// mixte avait une bordure grise neutre et un texte gris foncé, et ses 2 fonds pastel (très proches,
// ex. vert/bleu pâles) rendaient la diagonale à peine visible. Désormais la BORDURE suit exactement
// la même diagonale 135° que le fond, avec les couleurs vives `border` (2 fonds superposés : le
// dégradé pastel limité à padding-box, le dégradé vif en border-box visible à travers une bordure
// transparente -- border-color par côté faisait un raccord bizarre sur une pilule arrondie), et le
// texte prend la couleur `text` de la 1re spécialité. `specs` = tableau normalisé de 2 clés.
function mixedSpecChipStyle(specs) {
  const c1 = SPECIALITES[specs[0]];
  const c2 = SPECIALITES[specs[1]];
  return `background: linear-gradient(135deg, ${c1.bg} 50%, ${c2.bg} 50%) padding-box,` +
    ` linear-gradient(135deg, ${c1.border} 50%, ${c2.border} 50%) border-box;` +
    `border-color: transparent;color:${c1.text};`;
}

// Compétences (js/16-gestion-personnel.js, person.competences) : catalogue PLUS LARGE que les 5
// spécialités officielles ci-dessus -- une compétence peut exister sans être une spécialité
// assignable à une vacation (ex. "Mammo", 10/08/2026 : aucune case n'a jamais "Mammo" comme
// spécialité propriétaire au sens de vacationSpecialites/SPECIALITE_ORDER, contrairement à Digestif/
// Uro/Gynéco/Thorax). `COMPETENCE_EXTRA_LABELS` ne porte QUE le label -- une compétence n'a jamais
// de couleur/dégradé (voir orderedCompetences()/personTooltip()), donc pas besoin des champs
// bg/border/text de SPECIALITES pour ces clés-là.
//
// "Os" retirée du catalogue (11/08/2026, demande de Samir) : une vacation Os n'est de toute façon
// JAMAIS staffée (RG-011), donc une compétence "Os" (cheat code RG-001, voir personSatisfiesSpecialite()
// dans js/07-validation-rg.js) ne pouvait jamais servir à rien -- pas un renommage, un vrai retrait.
// Aucune migration nécessaire : une personne qui avait déjà "os" dans son tableau `competences` (un
// seul cas réel en prod, déjà redondant avec sa vraie spécialité Os) le garde tel quel en storage,
// simplement ignoré partout désormais puisqu'absent de `COMPETENCE_ORDER` (même mécanisme silencieux
// que pour toute valeur qui sortirait un jour du catalogue -- voir orderedCompetences()).
//
// Digestif/Uro/Gynéco scindées Scan/IRM (11/08/2026, demande de Samir : "certains peuvent avoir la
// compétence Gynéco mais que pour le Scan (donc A et B) ou que pour l'IRM... ou les deux") -- Thorax
// et Mammo restent de simples compétences globales (pas demandé pour elles). Clé composée
// `"<spécialité>:<scan|irm>"` plutôt que 2 champs séparés sur `person` : reste un simple tableau de
// chaînes, donc `orderedCompetences()`/le rendu des cases à cocher (js/16-gestion-personnel.js,
// entièrement piloté par COMPETENCE_ORDER) fonctionnent SANS AUCUN changement de leur côté.
const COMPETENCE_SCAN_IRM_SPECIALITES = ["digestif", "uro", "gyneco"];
// Gynéco (écho) (24/10/2026, demande de Samir : "ça correspond à pouvoir être placé en ECN (1 ou 2)
// quand c'est rose") -- même principe que Scan/IRM ci-dessus, mais une seule spécialité concernée
// (pas demandé pour Digestif/Uro) : tableau à part plutôt que d'ajouter "gyneco" une 2e fois dans
// COMPETENCE_SCAN_IRM_SPECIALITES (qui boucle sur scan ET irm pour chaque spécialité listée -- on ne
// veut pas de "digestif:echo"/"uro:echo" fantômes).
const COMPETENCE_ECHO_SPECIALITES = ["gyneco"];
const COMPETENCE_SCOPE_LABELS = { scan: "Scan", irm: "IRM", echo: "Écho" };
const COMPETENCE_EXTRA_LABELS = { mammo: "Mammo" };
const COMPETENCE_ORDER = [
  ...COMPETENCE_SCAN_IRM_SPECIALITES.flatMap((spec) => [`${spec}:scan`, `${spec}:irm`]),
  ...COMPETENCE_ECHO_SPECIALITES.map((spec) => `${spec}:echo`),
  "thorax",
  "mammo",
];
function competenceLabel(key) {
  if (key.includes(":")) {
    const [spec, scope] = key.split(":");
    const specLabel = (SPECIALITES[spec] && SPECIALITES[spec].label) || spec;
    return `${specLabel} (${COMPETENCE_SCOPE_LABELS[scope] || scope})`;
  }
  return (SPECIALITES[key] && SPECIALITES[key].label) || COMPETENCE_EXTRA_LABELS[key] || key;
}

// Quelle "portée" de compétence Scan/IRM/Écho une activité représente-t-elle, pour le cheat code
// RG-001 ? UNIQUEMENT ces 6 activités précises (Scan U/Echo U/Mammo exclues -- portée volontairement
// restreinte, comme demandé : "Scan (donc A et B)"/"IRM (1.5 et 3)"/"ECN (1 ou 2)", pas "tout ce qui
// y ressemble"). ECN-1/ECN-2 ajoutées le 24/10/2026 (scope "echo") -- seule "gyneco:echo" existe
// dans COMPETENCE_ORDER (voir COMPETENCE_ECHO_SPECIALITES ci-dessus), donc en pratique ce scope ne
// profite qu'à Gynéco, même si la fonction renvoie "echo" pour ECN quelle que soit la spécialité de
// la case -- personSatisfiesSpecialite() ne trouve simplement jamais "digestif:echo"/"uro:echo".
// `null` = cette activité n'est concernée par aucune des trois portées.
function competenceScopeForActivity(activityId) {
  if (activityId === "scan-a" || activityId === "scan-b") return "scan";
  if (activityId === "irm-15t" || activityId === "irm-3t") return "irm";
  if (activityId === "ecn-1" || activityId === "ecn-2") return "echo";
  return null;
}

