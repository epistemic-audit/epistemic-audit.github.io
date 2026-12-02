/* Epistemic Audit v0.1 — local mode (rules only).
 * No server, no keys. Only bibliographic data (title, authors, year, DOI)
 * leaves the browser, to api.crossref.org and Europe PMC.
 * All external text is inserted with textContent, never innerHTML.
 */
'use strict';

const CONFIG = {
  // Optional: your email, sent to Crossref as ?mailto= for its "polite pool".
  contactEmail: '',
  maxChars: 8000,
  maxRefs: 40,
  concurrency: 2,  // gentle on the free databases; failures are retried at the end
  timeoutMs: 20000, // per attempt; slow or failed requests are retried
};

/* =====================================================================
 * 1. Text utilities
 * ===================================================================== */

const ABBR = ['et al.', 'e.g.', 'i.e.', 'vs.', 'Fig.', 'fig.', 'approx.', 'ca.', 'cf.', 'Dr.', 'No.', 'U.S.', 'U.K.', 'Inc.', 'Ltd.'];
const PH = '\u0001'; // same length as '.', keeps offsets stable

const ABBR_RE = ABBR.map(a => new RegExp('(^|[^A-Za-z])' + a.replace(/\./g, '\\.'), 'g'));
function protect(text, initials = true) {
  let p = text;
  ABBR.forEach((a, i) => {
    if (!initials && a === 'et al.') return; // in reference lists "et al." ends the author block
    p = p.replace(ABBR_RE[i], (m, pre) => pre + a.replace(/\./g, PH));
  });
  // initials such as "J. Smith" or "C.J.L." (prose only; reference lists end author blocks with "M. Title")
  if (initials) p = p.replace(/\b([A-Z])\.(?=\s?[A-Z][a-z.])/g, '$1' + PH);
  return p;
}

/** Split into sentences, keeping offsets into the original text. */
function splitSentences(text) {
  const p = protect(text);
  const out = [];
  let start = 0;
  const push = (s, e) => {
    while (s < e && /\s/.test(text[s])) s++;
    while (e > s && /\s/.test(text[e - 1])) e--;
    if (e > s) out.push({ start: s, end: e, text: text.slice(s, e) });
  };
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === '\n') { push(start, i); start = i + 1; continue; }
    if (ch === '.' || ch === '!' || ch === '?') {
      let j = i + 1;
      while (j < p.length && /[.!?"”’)\]]/.test(p[j]) && p[j] !== '[') j++;
      const tail = p.slice(j).match(/^\s?\[\d+(?:\s*[-–,]\s*\d+)*\]/); // ".[3]" style
      if (tail) j += tail[0].length;
      if (j >= p.length || /\s/.test(p[j])) {
        let k = j;
        while (k < p.length && p[k] === ' ') k++;
        if (k >= p.length || /[A-Z0-9"“‘'(\[\n]/.test(p[k])) {
          push(start, j); start = j; i = j - 1;
        }
      }
    }
  }
  push(start, p.length);
  return out;
}

function wordCount(s) { return (s.match(/[A-Za-z]{2,}/g) || []).length; }

/** Normalize numbers for matching: 4·95 → 4.95, 657 461 / 657,461 → 657461. */
function normNumbers(s) {
  return s
    .replace(/(\d)[·∙](\d)/g, '$1.$2')
    .replace(/(\d)[,   ](?=\d{3}(?!\d))/g, '$1');
}

const STOP = new Set((
  'a an the of in on at to for from by with and or but is are was were be been being this that these those it its ' +
  'as than then there their our we they he she which who whom whose what when where how also into over under after ' +
  'before between among about such can could may might will would should must not no nor do does did has have had ' +
  'more most less least very found find finds showed show shows shown reported report reports study studies research ' +
  'evidence data result results et al one two new use used using based however while thus therefore because ' +
  'furthermore moreover additionally landmark once every just only nearly approximately around roughly ' +
  'significantly significant shown plays play played role critical key important notably'
).split(' '));

/** Words that say the same thing in research writing are compared as one word. */
const SYN = [
  [/^(?:decreas\w*|diminish\w*|declin\w*|shr[iu]nk\w*|shrank|drop\w*|fell|fall\w*|lower\w*|reduc\w*|less)$/, 'decrease'],
  [/^(?:increas\w*|ris(?:e|es|ing)|rose|grow\w*|grew|climb\w*|higher|elevat\w*|more)$/, 'increase'],
  [/^(?:frequent\w*|often|recurr\w*|recur|repeat\w*)$/, 'frequent'],
  [/^(?:deaths?|mortalit\w*|die[sd]?|dying|fatal\w*)$/, 'death'],
  [/^(?:warm\w*|heat\w*|thermal\w*|temperatur\w*)$/, 'heat'],
  [/^(?:global\w*|worldwide)$/, 'global'],
  [/^(?:child\w*|kids?|p(?:a)?ediatric)$/, 'child'],
  [/^(?:memor\w*|recall\w*|remember\w*)$/, 'memory'],
  [/^(?:analy[sz]\w*|examin\w*|assess\w*|investigat\w*|studied)$/, 'analyze'],
  [/^(?:improv\w*|enhanc\w*|boost\w*|better)$/, 'improve'],
  [/^(?:risks?|likelihood|odds|chances?)$/, 'risk'],
  [/^(?:prevent\w*|avert\w*|protect\w*)$/, 'prevent'],
  [/^(?:people|individuals?|persons?|humans?)$/, 'people'],
  [/^(?:years?|annual\w*|decades?)$/, 'year'],
  [/^(?:sleep\w*|slept)$/, 'sleep'],
  [/^(?:effects?|impacts?|influenc\w*)$/, 'effect'],
];
function canon(w) {
  for (const [re, c] of SYN) if (re.test(w)) return c;
  return null;
}

function stem(w) {
  if (/^\d/.test(w)) return w;
  if (w.length > 4 && w.endsWith('ies')) return w.slice(0, -3) + 'y';
  let s = w;
  if (s.length > 5 && s.endsWith('ly')) s = s.slice(0, -2);
  if (s.length > 4) s = s.replace(/(ing|ed|es|s)$/, '');
  if (s.length > 7 && s.endsWith('ation')) s = s.slice(0, -3); // reactivation ~ reactivated
  if (s.length > 4 && s.endsWith('e')) s = s.slice(0, -1);
  return s;
}

function tokens(text) {
  const t = normNumbers(text.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, ''));
  const raw = t.match(/[a-z0-9]+(?:[-.][a-z0-9]+)*/g) || [];
  const out = [];
  const add = w => {
    if (STOP.has(w)) return;
    if (w.length < 2 && !/\d/.test(w)) return;
    out.push(canon(w) || stem(w));
  };
  for (let w of raw) {
    w = w.replace(/\.+$/, '');
    add(w);
    if (w.includes('-') && !/^[\d.-]+$/.test(w)) { w.split('-').forEach(add); add(w.replace(/-/g, '')); } // heat-induced → heat, induced; un-cued → uncued
  }
  return out;
}

/** Content words of the claim that the abstract never uses, in the claim's own spelling. */
function missingWords(claim, absTok, max = 4) {
  const out = [];
  const seen = new Set();
  for (const w of claim.match(/[A-Za-z][A-Za-z-]*[A-Za-z]/g) || []) {
    const lw = w.toLowerCase();
    if (seen.has(lw) || STOP.has(lw) || lw.length < 4) continue;
    seen.add(lw);
    const t = tokens(lw);
    if (t.length && t.every(x => !absTok.has(x))) out.push(lw);
    if (out.length >= max) break;
  }
  return out;
}

function numbersIn(text) {
  const t = normNumbers(text.toLowerCase());
  const out = new Set();
  const re = /(?:^|[^a-z0-9-])(\d+(?:\.\d+)?)(?=%|-fold|[^a-z0-9.-]|\.(?!\d)|$)/g;
  let m;
  while ((m = re.exec(t))) out.add(String(parseFloat(m[1])));
  return out;
}

/** A figure as the sentence writes it, with its unit: "4.95" → "4.95 million". */
function figureIn(text, n) {
  const norm = normNumbers(text);
  const m = norm.match(new RegExp('(^|[^0-9.])(' + String(n).replace('.', '\\.') + ')(\\s?(?:%|per ?cent|million|billion|thousand|-fold|fold))?', 'i'));
  return m ? fmtNum(m[2]) + (m[3] || '') : fmtNum(n);
}

/** 657461 → "657,461" for display; years and small numbers stay as they are. */
function fmtNum(n) {
  const x = Number(n);
  return Number.isInteger(x) && x >= 10000 ? x.toLocaleString('en-US') : String(n);
}

function overlap(claimSet, otherSet) {
  if (!claimSet.size) return 0;
  let n = 0;
  for (const t of claimSet) if (otherSet.has(t)) n++;
  return n / claimSet.size;
}

function normTitle(s) {
  return (s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/^\s*retracted:?\s*/, '').replace(/[^a-z0-9]+/g, ' ').trim();
}
const TITLE_STOP = new Set('a an the of in and or for to on with by from at as'.split(' '));
function titleSim(a, b) {
  const A = new Set(normTitle(a).split(' ').filter(w => w && !TITLE_STOP.has(w)));
  const B = new Set(normTitle(b).split(' ').filter(w => w && !TITLE_STOP.has(w)));
  if (!A.size || !B.size) return 0;
  let n = 0;
  for (const w of A) if (B.has(w)) n++;
  return (2 * n) / (A.size + B.size);
}

function normName(s) {
  return (s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z]/g, '');
}

function decodeEntities(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
}

/** Abstracts from Europe PMC may contain markup. Reduce to plain text. */
function cleanAbstract(s) {
  if (!s) return '';
  return decodeEntities(
    s.replace(/<\/(h\d|p|li|div|title)>/gi, '. ')
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<[^>]*>/g, ' ')
  ).replace(/\s+/g, ' ').replace(/\s+\./g, '.').replace(/\.\s*\./g, '.').trim();
}

/* =====================================================================
 * 2. Citations and references
 * ===================================================================== */

const DOI_RE = /\b10\.\d{4,9}\/[^\s"<>]+/g;

function cleanDOI(d) {
  d = d.replace(/[.,;:\]]+$/, '');
  // drop unbalanced trailing ')'
  while (d.endsWith(')') && (d.match(/\(/g) || []).length < (d.match(/\)/g) || []).length) d = d.slice(0, -1);
  return d.replace(/[.,;:]+$/, '');
}
function extractDOIs(s) { return (s.match(DOI_RE) || []).map(cleanDOI); }

const NAME = "[A-Z][\\p{L}'’\\-]+";
const AY_PART = new RegExp(`(${NAME})(?:\\s+et\\s+al\\.?|\\s+(?:and|&)\\s+${NAME})?,?\\s+((?:19|20)\\d{2})`, 'u');
const NARRATIVE = new RegExp(`(${NAME})(?:\\s+et\\s+al\\.?|\\s+(?:and|&)\\s+${NAME})?\\s+\\(((?:19|20)\\d{2})[a-z]?\\)`, 'gu');

function findCitations(s) {
  const cites = [];
  let m;
  const num = /\[(\d+(?:\s*[-–,]\s*\d+)*)\]/g;
  while ((m = num.exec(s))) {
    for (const part of m[1].split(',')) {
      const r = part.split(/[-–]/).map(x => parseInt(x, 10));
      if (r.length === 2 && r[1] >= r[0] && r[1] - r[0] < 50) for (let n = r[0]; n <= r[1]; n++) cites.push({ type: 'num', n });
      else if (!isNaN(r[0])) cites.push({ type: 'num', n: r[0] });
    }
  }
  const paren = /\(([^()]*?\b(?:19|20)\d{2}[a-z]?\b[^()]*)\)/g;
  while ((m = paren.exec(s))) {
    for (const part of m[1].split(';')) {
      const a = part.match(AY_PART);
      if (a) cites.push({ type: 'ay', surname: a[1], year: +a[2] });
    }
  }
  NARRATIVE.lastIndex = 0;
  while ((m = NARRATIVE.exec(s))) cites.push({ type: 'ay', surname: m[1], year: +m[2] });
  for (const d of extractDOIs(s)) cites.push({ type: 'doi', doi: d });
  // de-duplicate
  const seen = new Set();
  return cites.filter(c => {
    const k = c.type + (c.n ?? c.doi ?? (c.surname + c.year));
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function stripCitations(s) {
  return s
    .replace(/\[(\d+(?:\s*[-–,]\s*\d+)*)\]/g, ' ')
    .replace(/\(([^()]*?\b(?:19|20)\d{2}[a-z]?\b[^()]*)\)/g, (all, inner) => (AY_PART.test(inner) ? ' ' : all))
    .replace(DOI_RE, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,;:])/g, '$1')
    .trim();
}

function parseReferences(raw) {
  const lines = (raw || '').split(/\n+/).map(l => l.trim()).filter(Boolean);
  const numbered = lines.length && /^\s*(?:\[\d+\]|\d+[.)])\s/.test(lines[0]);
  const merged = [];
  for (const l of lines) {
    const isNew = !numbered || /^\s*(?:\[\d+\]|\d+[.)])\s/.test(l);
    if (isNew || !merged.length) merged.push(l);
    else merged[merged.length - 1] += ' ' + l;
  }
  return merged.map((line, i) => {
    const m = line.match(/^\s*(?:\[(\d+)\]|(\d+)[.)])\s*/);
    const n = m ? parseInt(m[1] || m[2], 10) : i + 1;
    const body = line.slice(m ? m[0].length : 0).trim();
    const doi = extractDOIs(body)[0] || null;
    const noDoi = body.replace(/(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)?10\.\d{4,9}\/\S+/gi, '').trim();
    // Year: "(2020)" → "2022;399" → ". 2019." → last year-like number (titles often contain years)
    const yp = noDoi.match(/\(((?:19|20)\d{2})[a-z]?\)/)
      || noDoi.match(/\b((?:19|20)\d{2})\s*;/)
      || noDoi.match(/[.,]\s*((?:19|20)\d{2})[a-z]?\s*(?:[.;,]|$)/)
      || [...noDoi.matchAll(/\b((?:19|20)\d{2})\b/g)].pop();
    const year = yp ? +yp[1] : null;
    const fa = noDoi.match(/^\s*([\p{Lu}][\p{L}'’\-]+)/u);
    let title = '';
    const apa = noDoi.match(/\((?:19|20)\d{2}[a-z]?\)\.?\s*(.+?[^A-Z])[.?!](?:\s|$)/);
    if (apa) title = apa[1];
    else {
      const segs = protect(noDoi, false).split(/[.?!]\s+/).map(x => x.split(PH).join('.').trim()).filter(Boolean);
      title = segs.length > 1 ? segs[1] : segs[0] || '';
    }
    return {
      id: 'r' + n, n, raw: line, body, doi, year,
      firstAuthor: fa ? fa[1] : null,
      title: title.replace(/[.\s]+$/, ''),
      query: noDoi.slice(0, 300),
    };
  });
}

/** Attach each citation to a reference. Inline DOIs become references too. */
function linkCitations(sentences, refs) {
  const byN = new Map(refs.map(r => [r.n, r]));
  const byDoi = new Map(refs.filter(r => r.doi).map(r => [r.doi.toLowerCase(), r]));
  let extra = refs.reduce((m, r) => Math.max(m, r.n), 0);
  for (const s of sentences) {
    s.links = [];
    for (const c of s.cites) {
      let ref = null;
      if (c.type === 'num') ref = byN.get(c.n) || null;
      else if (c.type === 'doi') {
        ref = byDoi.get(c.doi.toLowerCase());
        if (!ref) {
          extra++;
          ref = { id: 'r' + extra, n: extra, raw: c.doi, body: c.doi, doi: c.doi, year: null, firstAuthor: null, title: '', query: c.doi, inline: true };
          refs.push(ref); byDoi.set(c.doi.toLowerCase(), ref);
        }
      } else if (c.type === 'ay') {
        const sn = normName(c.surname);
        ref = refs.find(r => normName(r.firstAuthor) === sn && r.year === c.year)
          || refs.find(r => normName(r.firstAuthor) === sn) || null;
      }
      s.links.push({ cite: c, ref });
    }
  }
}

/* =====================================================================
 * 3. Lexicons for the rule-based checks
 * ===================================================================== */

const LEX = {
  causal: /\b(caus(?:e|es|ed|ing)|lead(?:s)? to|led to|result(?:s|ed)? in|driv(?:e|es|en|ing|ers?)|drove|kill(?:s|ed|ing)?|prevent(?:s|ed|ing)?|cur(?:e|es|ed|ing)|eliminat(?:e|es|ed|ing)|trigger(?:s|ed)?|responsible for|due to|because of|attributable to|reduc(?:e|es|ed|ing)|increas(?:e|es|ed|ing)|lower(?:s|ed)|rais(?:e|es|ed)|protect(?:s|ed)? against|improv(?:e|es|ed)|inhibit(?:s|ed)?|halv(?:e|es|ed)|doubl(?:e|es|ed))\b/i,
  assoc: /\b(associated(?: with)?|associations?|correlat(?:ed|ion|ions|es)(?: with)?|linked(?: to| with)?|links? between|relationship|related to|odds ratio|risk factor)\b/i,
  design: /\b(randomi[sz]ed|controlled trial|mendelian randomi[sz]ation|causal (?:effect|inference))\b/i,
  hedge: /\b(may|might|suggest(?:s|ed|ing)?|possib(?:le|ly|ility)|potential(?:ly)?|appear(?:s|ed)? to|(?<!(?:more|less|as|most|least) )likely|preliminary|warrants? further(?: investigation| research| study)?|further (?:research|investigation|studies|study) (?:is|are) (?:needed|required|warranted)|hypothes[ie]s|tentative(?:ly)?)\b/i,
  certain: /\b(prov(?:e|es|ed|en)|demonstrat(?:e|es|ed)|confirm(?:s|ed)?|establish(?:es|ed)|clearly|definitely|definitively|undeniabl[ey]|certainly|without (?:a )?doubt|well[- ]known|well[- ]established|it is known|conclusively|always|guarantee[sd]?)\b/i,
  model: /\b(in vitro|in silico|mice|mouse|murine|rats?|animal models?|zebrafish|organoids?|cell lines?|cell cultures?|vero(?:[- ][a-z0-9]+)? cells|primates?|porcine|bovine)\b/i,
  human: /\b(patients?|people|humans?|adults?|children|individuals|women|men|infants|participants|the public)\b/i,
  broad: /\b(globally|worldwide|universal(?:ly)?|everywhere|all (?:countries|nations|low-income countries|low- and middle-income countries|settings|populations|regions)|every country|across all)\b/i,
  broadSrc: /\b(global(?:ly)?|worldwide|countries|international|multinational|204|195)\b/i,
  intens: /\b(dramatic(?:ally)?|drastic(?:ally)?|massive(?:ly)?|huge(?:ly)?|enormous(?:ly)?|vast(?:ly)?|overwhelming(?:ly)?|completely|entirely)\b/i,
  weak: /\b(modest(?:ly)?|slight(?:ly)?|small|marginal(?:ly)?|limited|minor|weak(?:ly)?)\b/i,
  neg: /\b(not|no|never|neither|nor|failed to|lack of|absence of)\b|n't\b/i,
  up: /\b(increas\w*|more|ris(?:e|es|ing)|rose|grow\w*|grew|higher|greater|accelerat\w*|worsen\w*)\b/i,
  down: /\b(decreas\w*|less|fewer|declin\w*|diminish\w*|shr[iu]nk\w*|shrank|fell|fall(?:s|ing)?|lower|reduc\w*|halv\w*)\b/i,
  opinion: /\b(argues?|argued|in (?:our|my) view|we believe|some (?:researchers|scholars|authors|commentators|experts)|perhaps|arguably|it has been proposed)\b/i,
  reasoning: /\b(because|therefore|thus|hence|consequently)\b/i,
  stat: /(\d+(?:\.\d+)?\s?%|\bper ?cent\b|\b\d[\d,.]*\s?(?:million|billion|thousand)\b|\b(?:rate|ratio|prevalence|incidence|mortality)\b|\b\d{2,}\b)/i,
};

function matchText(re, s) { const m = s && s.match(re); return m ? m[0] : null; }

const SHIFT = {
  causal: {
    name: 'Correlation → causation', fallacy: 'false cause (cum hoc)',
    needs: 'Keep the source’s wording ("associated with"), or cite a study built to estimate cause: a trial, or for population questions where a trial is impossible, a causal-inference analysis (natural experiment, Mendelian randomization, or an attributable-burden estimate).',
  },
  population: {
    name: 'Population extended', fallacy: 'hasty generalization',
    needs: 'Evidence from human studies, or say the finding comes from cell or animal models.',
  },
  scope: {
    name: 'Scope extended', fallacy: 'hasty generalization',
    needs: 'Evidence covering the wider population, or limit the claim to the setting the source studied.',
  },
  hedge: {
    name: 'Hedge removed', fallacy: 'overstatement',
    needs: 'Keep the source’s qualifiers ("may", "possible", "warrants further study").',
  },
  effect: {
    name: 'Effect inflated', fallacy: 'exaggeration',
    needs: 'Use the size of effect the source reports.',
  },
};

/* ---------- claim strength, the scale used by Sumner et al. (BMJ 2014) for exaggeration in science news:
 * 0 no relationship · 1 correlation · 2 conditional causation (may/could cause) · 3 causation. */
const STR = {
  none: /\b(no (?:significant |clear |strong |discernible |measurable )?(?:association|associations|difference|differences|effect|effects|evidence|link|relationship|benefit|change|improvement)s?|not (?:significantly )?(?:associated|linked|related|correlated|supported)|(?:did|does|do|may) not (?:have )?(?:affect|change|improve|reduce|increase|alter|differ|identify)\w*|lacks? (?:strong |good |any )?(?:scientific )?evidence|little (?:or no )?evidence|unrelated to)\b/i,
  assoc: /\b(associated with|association (?:between|with)|linked (?:to|with)|link between|correlat\w*|related to|relationship between|more likely|less likely|(?:higher|lower|increased|reduced|greater) (?:risk|odds|rates?|likelihood)|odds ratios?|predict(?:s|ed|or|ive)?|risk (?:factor|marker))\b/i,
  cause: /\b(caus(?:e|es|ed|ing)|lead(?:s|ing)? to|led to|result(?:s|ed|ing)? in|improv(?:e|es|ed|ing)|reduc(?:e|es|ed|ing)|increas(?:e|es|ed|ing)|decreas(?:e|es|ed|ing)|lower(?:s|ed|ing)?|rais(?:e|es|ed|ing)|cut(?:s|ting)?|help(?:s|ed|ing)?|reliev(?:e|es|ed|ing)|enhanc(?:e|es|ed|ing)|boost(?:s|ed|ing)?|sav(?:e|es|ed|ing)|protect(?:s|ed|ing)?|prevent(?:s|ed|ing)?|affect(?:s|ed|ing)?|influenc(?:e|es|ed|ing)|activat(?:e|es|ed|ing)|determin(?:e|es|ed|ing)|driv(?:e|es|en|ing)|drove|trigger(?:s|ed|ing)?|impair(?:s|ed|ing)?|damag(?:e|es|ed|ing)|worsen(?:s|ed|ing)?|benefit(?:s|ed|ing)?|promot(?:e|es|ed|ing)|inhibit(?:s|ed|ing)?|induc(?:e|es|ed|ing)|cur(?:e|es|ed|ing)|kill(?:s|ed|ing)?|(?:beneficial |harmful )?effects? of|mitigat(?:e|es|ed|ing)|makes?|made)\b/i,
  hedge: /\b(may|might|could|can|would|suggest(?:s|ed|ing)?|possib(?:le|ly)|potential(?:ly)?|appear(?:s|ed)? to|likely to|probably|hypothes[ie]s|warrants?)\b/i,
};
function strength(text) {
  const t = stripCitations(text);
  if (STR.none.test(t)) return { level: 0, cue: matchText(STR.none, t) };
  const assoc = matchText(STR.assoc, t), cause = matchText(STR.cause, t), hedge = matchText(STR.hedge, t);
  if (assoc && (!cause || t.toLowerCase().indexOf(assoc.toLowerCase()) <= t.toLowerCase().indexOf(cause.toLowerCase()))) return { level: 1, cue: assoc };
  if (cause && hedge) return { level: 2, cue: hedge, verb: cause };
  if (cause) return { level: 3, cue: cause, verb: cause };
  if (assoc) return { level: 1, cue: assoc };
  // No relationship word at all: the strength is unknown, and unknown is never compared.
  return { level: null, cue: null };
}

/* =====================================================================
 * 4. Judging a claim against an abstract (axis B, rules only)
 * ===================================================================== */

/** "up:frequent", "down:death": which way something moves, read from the words next to a direction word. */
function moves(text) {
  const words = text.toLowerCase().match(/[a-z][a-z-]*/g) || [];
  const out = new Set();
  words.forEach((w, i) => {
    const dir = LEX.up.test(w) ? 'up' : LEX.down.test(w) ? 'down' : null;
    if (!dir) return;
    for (const t of [words[i + 1], words[i - 1]]) {
      if (!t || STOP.has(t)) continue;
      const tok = tokens(t)[0];
      if (tok && tok !== 'increase' && tok !== 'decrease') out.add(dir + ':' + tok);
    }
  });
  return out;
}
/** The claim and the source say the same thing moves in opposite directions. */
function flipped(claim, src) {
  const sm = moves(src);
  for (const m of moves(claim)) {
    const [d, t] = m.split(':');
    if (sm.has((d === 'up' ? 'down' : 'up') + ':' + t) && !sm.has(m)) {
      return d === 'up' ? 'The claim describes an increase where the abstract describes a decrease.'
        : 'The claim describes a decrease where the abstract describes an increase.';
    }
  }
  return null;
}
function sameMove(claim, src) {
  const sm = moves(src);
  for (const m of moves(claim)) if (sm.has(m)) return true;
  return false;
}

function judge(claimRaw, ev) {
  const claim = stripCitations(claimRaw);
  const res = { verdict: 'B5', depth: 'none', best: null, coverage: 0, shifts: [], reasons: [], notes: [], needs: '' };

  if (!ev || !ev.abstract) {
    res.depth = ev ? 'title' : 'none';
    res.reasons.push('No abstract was available, so only the title and metadata could be checked.');
    res.needs = 'Read the paper itself. The abstract was not available to compare against.';
    return res;
  }
  res.depth = 'abstract';

  const sents = splitSentences(ev.abstract).map(s => s.text).filter(t => wordCount(t) >= 4);
  const ct = new Set(tokens(claim));
  const absTok = new Set(tokens(ev.abstract));
  // A claim often joins two neighbouring sentences of an abstract, so pairs are compared too.
  const sentTok = sents.map(t => new Set(tokens(t)));
  const singles = sents.map((text, i) => ({ text, i, j: i, score: overlap(ct, sentTok[i]) }));
  const pairs = sents.slice(0, -1).map((text, i) => ({
    text: text + ' ' + sents[i + 1], i, j: i + 1,
    score: overlap(ct, new Set([...sentTok[i], ...sentTok[i + 1]])) - 0.05, // a single sentence wins a tie
  }));
  const pick = list => list.reduce((a, b) => (b.score > a.score ? b : a), { text: '', i: -1, j: -1, score: 0 });
  const bestSingle = pick(singles);
  const best = pick([...singles, ...pairs]);
  res.best = {
    text: best.text, index: best.i + 1, total: sents.length, score: Math.max(0, best.score),
    label: best.j > best.i ? `sentences ${best.i + 1}–${best.j + 1}` : `sentence ${best.i + 1}`,
  };
  res.coverage = overlap(ct, absTok);

  const claimNeg = LEX.neg.test(claim);
  const findSentence = re => sents.find(t => re.test(t)) || null;

  // Numbers in the claim that the abstract never mentions
  const absNums = numbersIn(ev.abstract);
  const missing = [...numbersIn(claim)].filter(n => !absNums.has(n));
  res.figuresFound = [...numbersIn(claim)].filter(n => absNums.has(n) && !/^(19|20)\d{2}$/.test(n));
  if (missing.length) res.reasons.push(`Figure not found in the abstract: ${missing.map(fmtNum).join(', ')}.`);

  // Context around a shared number gives a tighter source window
  let ctx = best.text;
  let ctxSentence = best.text;
  for (const n of numbersIn(claim)) {
    if (!absNums.has(n) || /^(19|20)\d{2}$/.test(n)) continue;
    const s = sents.find(t => numbersIn(t).has(n));
    if (!s) continue;
    const norm = normNumbers(s);
    const at = norm.search(new RegExp('(^|[^0-9.])' + n.replace('.', '\\.') + '(?![0-9])'));
    if (at >= 0) { ctx = norm.slice(at, at + 90); ctxSentence = s; break; }
  }

  // ① correlation → causation
  const cCausal = matchText(LEX.causal, claim);
  if (cCausal && !claimNeg && !LEX.design.test(ev.abstract)) {
    const sAssoc = matchText(LEX.assoc, ctx);
    if (sAssoc && !LEX.causal.test(ctx.replace(sAssoc, ''))) {
      res.shifts.push({ type: 'causal', sourceCue: sAssoc, claimCue: cCausal, sourceSentence: ctxSentence });
      // Burden studies often give both: deaths "associated with" and a smaller number "attributable to" the cause.
      const attr = sents.find(t => /\battributable to\b/i.test(t) && overlap(ct, new Set(tokens(t))) >= 0.2);
      if (attr) res.notes.push('The abstract also gives a figure “attributable to” the cause, which is its causal estimate. If the sentence says the cause killed people, that is the number to use; otherwise keep “associated with”.');
    }
  }

  // ② population: model system → people
  const sModel = matchText(LEX.model, ev.abstract) || matchText(LEX.model, ev.title || '');
  const cHuman = matchText(LEX.human, claim);
  if (sModel && cHuman && !LEX.model.test(claim)) {
    res.shifts.push({ type: 'population', sourceCue: sModel, claimCue: cHuman, sourceSentence: findSentence(LEX.model) || ev.title });
  }
  // ② scope: one setting → everywhere
  const cBroad = matchText(LEX.broad, claim);
  if (cBroad && !LEX.broadSrc.test(ev.abstract)) {
    res.shifts.push({ type: 'scope', sourceCue: null, claimCue: cBroad, sourceSentence: best.text });
  }

  // ③ hedge removed
  if (!LEX.hedge.test(claim) && !claimNeg) {
    // Single sentences only, and only ones about the claim: a hedge on someone else's point
    // ("several trials are testing possible therapies") is not a hedge on this finding.
    const subject = tokens(claim)[0];
    const about = t => { const tk = new Set(tokens(t)); return overlap(ct, tk) >= 0.25 || (subject && tk.has(subject)); };
    const windowSents = best.i >= 0 ? sents.slice(best.i, best.j + 1) : [];
    const candidates = [...new Set([...windowSents, ...sents.slice(-2)])].filter(about);
    const hedgeOn = t => {
      const m = t.match(new RegExp(LEX.hedge.source, 'ig')) || [];
      // "possible therapies": an adjective on a noun the claim never mentions describes something else
      return m.find(h => {
        if (!/^(possible|potential)$/i.test(h)) return true;
        const next = (t.slice(t.toLowerCase().indexOf(h.toLowerCase()) + h.length).match(/[A-Za-z-]+/) || [''])[0];
        return tokens(next).some(x => ct.has(x));
      }) || null;
    };
    for (const s of candidates) {
      const h = hedgeOn(s);
      if (h) {
        const firm = matchText(LEX.certain, claim) || matchText(LEX.causal, claim);
        if (firm) res.shifts.push({ type: 'hedge', sourceCue: h, claimCue: firm, sourceSentence: s }); // only a firm claim drops a hedge
        break;
      }
    }
  }

  // ④ effect inflated
  const cInt = matchText(LEX.intens, claim);
  const sWeak = matchText(LEX.weak, best.text);
  if (cInt && sWeak) res.shifts.push({ type: 'effect', sourceCue: sWeak, claimCue: cInt, sourceSentence: best.text });

  // ⑤ strength: the sentence states a stronger relationship than the source does (Sumner et al. scale).
  // Read against the source sentences about the claim, so it works even when the wording is paraphrased.
  if (!res.shifts.some(x => x.type === 'causal' || x.type === 'hedge') && !claimNeg) {
    const cs = strength(claim);
    const near = sents.filter(t => overlap(ct, new Set(tokens(t))) >= 0.1);
    const pool = near.length ? near : sents;
    const ss = pool.map(t => ({ t, ...strength(t) })).filter(x => x.level !== null).sort((a, b) => b.level - a.level)[0];
    if (ss && cs.level !== null && cs.level >= 2 && cs.level > ss.level) {
      res.strengthShift = true;
      res.shifts.push(cs.level === 3 && ss.level === 2
        ? { type: 'hedge', sourceCue: ss.cue, claimCue: cs.verb || cs.cue, sourceSentence: ss.t }
        : { type: 'causal', sourceCue: ss.cue, claimCue: cs.verb || cs.cue, sourceSentence: ss.t });
    }
  }

  // Only when it is clearly a review, and only when it is being used as support: a modelling study is not a review.
  const isReview = /\b(review|meta-analys[ie]s)\b/i.test(ev.title || '') || (ev.pubTypes || []).some(t => /systematic review|meta-analysis/i.test(t));
  if (isReview) res.notes.push('This source summarises other studies. For a specific finding, the original study is often the better citation.');

  // Verdict
  // Negation is read where the claim's verb is: the sentence(s) that share its "reduced", "causes", "increased"…
  const verb = [LEX.causal, LEX.up, LEX.down].map(re => matchText(re, claim)).filter(Boolean);
  const verbTok = new Set(verb.flatMap(v => tokens(v)));
  const windowIdx = best.i >= 0 ? Array.from({ length: best.j - best.i + 1 }, (_, k) => best.i + k) : [];
  const verbSents = verbTok.size ? [...new Set([...windowIdx, bestSingle.i])].filter(i => i >= 0 && [...verbTok].some(t => sentTok[i].has(t))) : [];
  const srcNeg = verbSents.length ? verbSents.some(i => LEX.neg.test(sents[i])) : LEX.neg.test(bestSingle.text);
  const absent = missingWords(claim, absTok);
  // A short claim matches anything on its topic by ratio alone; support needs enough words in common, not just a high share.
  const bestTok = best.i >= 0 ? new Set(sentTok.slice(best.i, best.j + 1).flatMap(x => [...x])) : new Set();
  const shared = [...ct].filter(t => bestTok.has(t)).length;
  // Direction: a related sentence that moves the other way, and none that moves the same way.
  const related = singles.filter(x => x.score >= 0.25);
  const sameWay = related.some(x => sameMove(claim, x.text));
  const flip = !sameWay && !claimNeg ? related.filter(x => flipped(claim, x.text)).sort((a, b) => b.score - a.score)[0] || null : null;
  if (res.shifts.length && (best.score >= 0.2 || (res.strengthShift && (best.score >= 0.1 || res.coverage >= 0.2)))) {
    res.verdict = 'B2';
    res.needs = [...new Set(res.shifts.map(s => SHIFT[s.type].needs))].join(' ');
  } else if ((verbSents.length ? best.score : bestSingle.score) >= 0.35 && claimNeg !== srcNeg) {
    res.verdict = 'B4';
    res.reasons.push(claimNeg
      ? 'The claim is negative, but the closest sentence in the abstract is not.'
      : 'The closest sentence in the abstract is negated ("not", "no") where the claim is not.');
    res.needs = 'A source that reports the effect the claim describes.';
  } else if (flip) {
    res.verdict = 'B4';
    res.best = { text: flip.text, index: flip.i + 1, total: sents.length, score: flip.score, label: `sentence ${flip.i + 1}` };
    res.reasons.push(flipped(claim, flip.text));
    res.needs = 'A source that reports the change in the direction the claim describes.';
  } else if (best.score < 0.2 && res.coverage < 0.35) {
    res.verdict = 'B3';
    res.reasons.push('No sentence in the abstract discusses what the claim says.');
    res.needs = 'A source that addresses this claim directly, or a citation to the part of this paper that does.';
  } else if (best.score >= 0.4 && res.coverage >= 0.5 && !missing.length && shared >= 3 && claimNeg === srcNeg) {
    res.verdict = 'B1';
  } else if ((best.score >= 0.3 || (res.coverage >= 0.4 && best.score >= 0.25)) && shared >= 2 && claimNeg === srcNeg) {
    res.verdict = 'B6';
    res.reasons.push(`Abstract ${res.best.label} ${best.j > best.i ? 'say' : 'says'} part of this.`);
    if (absent.length) res.reasons.push(`Not in the abstract: ${absent.join(', ')}.`);
    res.needs = missing.length
      ? 'Check the full text for the figures, or keep to what the abstract reports.'
      : 'Check the full text for the parts the abstract doesn’t cover, or narrow the sentence to what the abstract says.';
  } else {
    res.verdict = 'B5';
    if (res.shifts.length) res.reasons.push('Some wording shifts were detected, but the matching sentence is weak.');
    else res.reasons.push('The abstract overlaps with the claim only a little.');
    if (absent.length) res.reasons.push(`Not in the abstract: ${absent.join(', ')}.`);
    res.needs = 'Check the full text. The abstract alone is not enough to decide.';
  }
  return res;
}

/* =====================================================================
 * 4b. A more careful wording
 *     Built only from what the check found: each edit undoes one detected
 *     shift (causation → association, a dropped hedge, a widened population
 *     or scope, an inflated effect, a word of certainty). Nothing is invented,
 *     and where a safe edit isn't possible, nothing is suggested.
 * ===================================================================== */

const CERTAIN_ADV = /\b(clearly|definitely|definitively|undeniably|certainly|conclusively|unquestionably|without (?:a )?doubt)\b,?\s*/i;
const CERTAIN_VERB = /\b(prov(?:es|ed|en)|demonstrat(?:es|ed)|confirm(?:s|ed)|establish(?:es|ed))\b/i;
const ASSOC_VERB = [
  [/^(?:caus(?:e|es|ed)|lead(?:s)? to|led to|result(?:s|ed)? in|driv(?:e|es|en)|drove|trigger(?:s|ed)?|responsible for|due to|because of|attributable to)$/i, ''],
  [/^(?:reduc(?:e|es|ed)|lower(?:s|ed)?|decreas(?:e|es|ed)|halv(?:e|es|ed))$/i, ' lower'],
  [/^(?:increas(?:e|es|ed)|rais(?:e|es|ed)|doubl(?:e|es|ed))$/i, ' higher'],
  [/^(?:prevent(?:s|ed)?|protect(?:s|ed)? against)$/i, ' a lower risk of'],
  [/^(?:improv(?:e|es|ed))$/i, ' better'],
  [/^(?:kill(?:s|ed)?)$/i, ' the deaths of'],
];
// The source's own words, so the new wording matches what the abstract says.
const MODEL_PHRASE = [
  [/in vitro/i, 'in vitro'],
  [/in silico/i, 'in silico'],
  [/cell lines?/i, 'in cell lines'],
  [/cell cultures?|vero/i, 'in cell cultures'],
  [/mice|mouse|murine/i, 'in mice'],
  [/rats?/i, 'in rats'],
  [/organoids?/i, 'in organoids'],
  [/zebrafish/i, 'in zebrafish'],
  [/primates?/i, 'in primates'],
  [/animal models?|porcine|bovine/i, 'in animal models'],
];

function findWord(text, cue) {
  if (!cue) return -1;
  const re = new RegExp('\\b' + cue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i');
  const m = text.match(re);
  return m ? m.index : -1;
}
const isPast = w => /ed$/i.test(w.split(' ')[0]) || /^(led|drove)\b/i.test(w);
const isBare = w => !/(s|ed)$/i.test(w.split(' ')[0]) && !/^(led|drove)\b/i.test(w); // "vaccines reduce": plural subject
function pluralBefore(text, at) {
  const prev = (text.slice(0, at).match(/([A-Za-z]+)\W*$/) || [])[1] || '';
  return /[^su]s$/i.test(prev) && !/^(this|is|was|has|its)$/i.test(prev);
}
function baseVerb(w) {
  const [head, ...rest] = w.split(' ');
  const b = /ies$/i.test(head) ? head.slice(0, -3) + 'y' : /s$/i.test(head) ? head.slice(0, -1) : head;
  return [b, ...rest].join(' ');
}

/** Returns { text, edits } for a more careful version of the sentence, or null. */
function rewriteClaim(text, shifts, gapCue) {
  const edits = [];
  const add = (at, len, ins) => {
    if (at < 0) return false;
    if (edits.some(e => at < e.at + e.len && e.at < at + len)) return false;
    edits.push({ at, len, ins });
    return true;
  };
  const types = new Set((shifts || []).map(x => x.type));
  for (const x of shifts || []) {
    const cue = x.claimCue;
    if (x.type === 'causal' || (x.type === 'hedge' && LEX.causal.test(cue || '') && !types.has('causal'))) {
      const at = findWord(text, cue);
      if (at < 0) continue;
      if (CERTAIN_ADV.test(cue) || CERTAIN_VERB.test(cue)) continue; // handled below
      if (x.type === 'causal') {
        const map = ASSOC_VERB.find(([re]) => re.test(cue));
        if (!map) continue;
        const before = text.slice(Math.max(0, at - 6), at).toLowerCase();
        const be = /\b(is|are|was|were) $/.test(before) || /^(responsible for|due to|because of|attributable to)$/i.test(cue) ? '' : isPast(cue) ? (pluralBefore(text, at) ? 'were ' : 'was ') : isBare(cue) ? 'are ' : 'is ';
        // an adverb that insists on the cause goes too: "directly killed" → "was associated with the deaths of"
        const adv = text.slice(0, at).match(/\b(directly|single-handedly|solely|alone)\s+$/i);
        const from = adv ? at - adv[0].length : at;
        add(from, cue.length + (at - from), `${be}associated with${map[1]}`);
      } else {
        add(at, cue.length, isPast(cue) ? `may have ${cue}` : `may ${isBare(cue) ? cue : baseVerb(cue)}`);
      }
    } else if (x.type === 'population') {
      const m = text.match(new RegExp('\\bin (?:the )?' + (cue || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i'));
      const phrase = (MODEL_PHRASE.find(([re]) => re.test(x.sourceCue || '')) || [])[1];
      if (m && phrase) {
        add(m.index, m[0].length, phrase);
        // a lab result is still not a cure: soften the verb as well, unless another rule already did
        const verb = matchText(LEX.causal, text);
        if (verb && !types.has('causal') && !types.has('hedge')) {
          const at = findWord(text, verb);
          add(at, verb.length, isPast(verb) ? `may have ${verb}` : `may ${isBare(verb) ? verb : baseVerb(verb)}`);
        }
      }
    } else if (x.type === 'scope') {
      const at = findWord(text, cue);
      let ins = null;
      if (/^across all /i.test(cue)) ins = 'across the ' + cue.replace(/^across all /i, '') + ' studied';
      else if (/^all /i.test(cue)) ins = 'the ' + cue.replace(/^all /i, '') + ' studied';
      else if (/^every country$/i.test(cue)) ins = 'the countries studied';
      else if (/^(globally|worldwide|everywhere)$/i.test(cue)) ins = 'in the settings studied';
      if (ins !== null) add(at, cue.length, ins);
      else if (/^universal(ly)?$/i.test(cue) && at >= 0) add(at, cue.length + (text[at + cue.length] === ' ' ? 1 : 0), '');
    } else if (x.type === 'effect') {
      const at = findWord(text, cue);
      const src = (x.sourceCue || '').toLowerCase();
      const adv = w => /ly$/i.test(w);
      const softened = edits.length && types.has('causal'); // "associated with lower … modestly" reads badly: just drop it
      if (src && adv(src) === adv(cue) && !softened) add(at, cue.length, src);
      else if (at >= 0) add(at, cue.length + (text[at + cue.length] === ' ' ? 1 : 0), '');
    }
  }
  // Words of certainty: drop the adverb, soften the verb.
  const cert = [gapCue, ...(shifts || []).map(x => x.claimCue)].filter(Boolean);
  for (const c of new Set(cert.map(c => c.toLowerCase()))) {
    if (CERTAIN_ADV.test(c)) {
      const m = text.match(new RegExp('\\b' + c + '\\b,?\\s*', 'i'));
      if (m) add(m.index, m[0].length, '');
    } else if (CERTAIN_VERB.test(c)) {
      const at = findWord(text, c);
      add(at, c.length, /s$/i.test(c) ? 'suggests' : /en$/i.test(c) ? 'suggested' : 'suggested');
    }
  }
  if (!edits.length) return null;
  edits.sort((a, b) => a.at - b.at);
  let out = '', pos = 0;
  for (const e of edits) {
    let ins = e.ins;
    if (e.at === 0 && ins) ins = ins[0].toUpperCase() + ins.slice(1);
    out += text.slice(pos, e.at) + ins;
    pos = e.at + e.len;
  }
  out += text.slice(pos);
  // a deleted first word leaves a lowercase start
  if (edits[0].at === 0 && !edits[0].ins) out = out.replace(/^\s*([a-z])/, (_, c) => c.toUpperCase());
  out = out.replace(/ {2,}/g, ' ').replace(/ ([,.;])/g, '$1');
  return out === text ? null : { text: out, edits };
}

/** Uncited sentences: C1 needs a source, C2 common knowledge, C3 opinion/hedged. */
function classifyUncited(s) {
  if (wordCount(s) < 5) return 'C2';
  if (LEX.opinion.test(s) || LEX.hedge.test(s)) return 'C3';
  // "Because…, it can…" is an inference, not a fact to cite: reasoning patterns handle that separately.
  if (LEX.stat.test(s) || LEX.causal.test(s) || LEX.certain.test(s)) return 'C1';
  return 'C2';
}

/* =====================================================================
 * 5. Source lookups (axis A + evidence)
 * ===================================================================== */

const cache = new Map();

const SERVICE = url => (/crossref/.test(url) ? 'Crossref' : /ebi\.ac\.uk/.test(url) ? 'Europe PMC' : 'the database');

async function fetchOnce(url, ms) {
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), ms) : null;
  const t0 = Date.now();
  try {
    const r = await fetch(url, { headers: { Accept: 'application/json' }, signal: ctl ? ctl.signal : undefined });
    if (r.status === 404) return null;
    if (r.status === 429 || r.status >= 500) throw Object.assign(new Error(`${SERVICE(url)} ${r.status === 429 ? 'was rate limiting' : 'returned HTTP ' + r.status}`), { retry: true });
    if (!r.ok) throw new Error(`${SERVICE(url)} returned HTTP ${r.status}`);
    return await r.json();
  } catch (e) {
    // Name the service and how long it took, so a failure can be told apart from a missing paper.
    if (e.name === 'AbortError') throw Object.assign(new Error(`${SERVICE(url)} timed out after ${Math.round((Date.now() - t0) / 1000)} s`), { retry: true });
    if (e instanceof TypeError) throw Object.assign(new Error(`couldn’t connect to ${SERVICE(url)}`), { retry: true });
    throw e;
  } finally { if (timer) clearTimeout(timer); }
}

/** Fetch JSON once, and once more after a pause if the service was slow, busy or unreachable. */
async function getJSON(url, ms = CONFIG.timeoutMs, tries = 3) {
  if (cache.has(url)) return cache.get(url);
  const p = (async () => {
    for (const wait of [1500, 4000].slice(0, tries - 1)) { // up to `tries` attempts, with growing pauses
      try { return await fetchOnce(url, ms); }
      catch (e) { if (!e.retry) throw e; }
      await new Promise(res => setTimeout(res, wait));
    }
    return fetchOnce(url, ms);
  })();
  cache.set(url, p);
  try { return await p; }
  catch (e) { cache.delete(url); throw e; }
}

function crUrl(path, params = {}) {
  const u = new URL('https://api.crossref.org' + path);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  if (CONFIG.contactEmail) u.searchParams.set('mailto', CONFIG.contactEmail);
  return u.toString();
}
function epmcUrl(query) {
  const u = new URL('https://www.ebi.ac.uk/europepmc/webservices/rest/search');
  u.searchParams.set('query', query);
  u.searchParams.set('format', 'json');
  u.searchParams.set('resultType', 'core');
  u.searchParams.set('pageSize', '3');
  return u.toString();
}

function yearOf(d) { return d && d['date-parts'] && d['date-parts'][0] && d['date-parts'][0][0]; }

function fromCrossref(m) {
  const main = (m.title && m.title[0]) || '';
  const sub = (m.subtitle && m.subtitle[0]) || '';
  const authors = m.author || [];
  return {
    via: 'Crossref',
    doi: m.DOI,
    title: sub ? `${main}: ${sub}` : main,
    mainTitle: main,
    families: authors.map(a => a.family).filter(Boolean),
    authorLine: authors.slice(0, 3).map(a => a.family || a.name).filter(Boolean).join(', ') + (authors.length > 3 ? ' et al.' : ''),
    years: [...new Set([m.issued, m['published-print'], m['published-online'], m.published].map(yearOf).filter(Boolean))],
    journal: (m['container-title'] && m['container-title'][0]) || '',
    retracted: (m['updated-by'] || []).some(u => /retract/i.test(u.type || '')) || /^\s*retracted\b/i.test(main),
    // Some publishers deposit the abstract with Crossref (JATS markup). Any field, not only biomedicine.
    abstract: cleanAbstract((m.abstract || '').replace(/<jats:title>[^<]*<\/jats:title>/gi, ' ')),
  };
}

/** OpenAlex stores abstracts as word → positions; put the words back in order. */
function fromInverted(inv) {
  if (!inv) return '';
  const words = [];
  for (const [w, ps] of Object.entries(inv)) for (const p of ps) words[p] = w;
  return words.filter(Boolean).join(' ');
}

/** One work by DOI from OpenAlex (all fields). A single-work lookup needs no API key. */
async function openAlexAbstract(doi) {
  const u = new URL('https://api.openalex.org/works/doi:' + doi);
  u.searchParams.set('select', 'doi,title,abstract_inverted_index,type');
  const j = await getJSON(u.toString(), 15000, 2);
  return j ? cleanAbstract(fromInverted(j.abstract_inverted_index)) : '';
}

function fromEPMC(r) {
  const pubTypes = (r.pubTypeList && r.pubTypeList.pubType) || [];
  const families = (r.authorString || '').replace(/\.$/, '').split(/,\s*/).map(a => a.split(' ')[0]).filter(Boolean);
  return {
    via: 'Europe PMC',
    doi: r.doi || null,
    title: (r.title || '').replace(/\.$/, ''),
    mainTitle: (r.title || '').replace(/\.$/, ''),
    families,
    authorsFull: (r.authorString || '').replace(/\.$/, '').split(/,\s*/).filter(Boolean),
    authorLine: families.slice(0, 3).join(', ') + (families.length > 3 ? ' et al.' : ''),
    years: r.pubYear ? [+r.pubYear] : [],
    journal: (r.journalInfo && r.journalInfo.journal && r.journalInfo.journal.title) || r.journalTitle || '',
    retracted: pubTypes.some(t => /retracted publication/i.test(t)),
    abstract: cleanAbstract(r.abstractText || ''),
    pubTypes,
    pmid: r.pmid || null,
    pmcid: r.pmcid || null,
    isOA: r.isOpenAccess === 'Y',
  };
}

/** Reports, books and web pages: real sources that journal databases don't index. A journal article stays a journal article. */
function looksGrey(text) {
  if (/\bjournal\b|\b\d+\s*\(\d+\)\s*:\s*\d+/i.test(text)) return false;
  return /\b(WHO|World Health Organi[sz]ation|Gavi|UNICEF|UNAIDS|UNESCO|UNDP|United Nations|World Bank|IMF|OECD|CDC|Centers for Disease|NICE|Ministry|Government|Department of|Agency|Commission|Institute|Foundation|Council|report|brief|guidelines?|white paper|working paper|fact ?sheet|ISBN|Press|edition|eds?\.|https?:\/\/|www\.)/.test(text)
    || /\b(report|guideline|working paper|policy brief|press)\b/i.test(text);
}

async function checkSource(ref) {
  let rec = null, how = null, closest = null, netErr = null;
  // A database that can't be reached is not evidence that a paper doesn't exist,
  // so network failures are collected here and never turned into "Not found".
  const reach = async url => { try { return await getJSON(url); } catch (e) { netErr = netErr || e; return null; } };

  if (ref.doi) {
    const j = await reach(crUrl('/works/' + encodeURIComponent(ref.doi)));
    if (j && j.message) { rec = fromCrossref(j.message); how = 'DOI match'; }
    if (!rec && netErr) { // Crossref unreachable: Europe PMC indexes DOIs too
      const e = await reach(epmcUrl(`DOI:"${ref.doi}"`));
      const it = e && e.resultList && e.resultList.result && e.resultList.result[0];
      if (it) { rec = fromEPMC(it); how = 'DOI match'; }
    }
  }
  if (!rec && ref.query && wordCount(ref.query) >= 3) {
    const j = await reach(crUrl('/works', { 'query.bibliographic': ref.query, rows: '5' }));
    const items = (j && j.message && j.message.items) || [];
    let bestItem = null, bestSim = 0;
    for (const it of items) {
      const r = fromCrossref(it);
      const sim = Math.max(titleSim(ref.title, r.title), titleSim(ref.title, r.mainTitle));
      if (sim > bestSim) { bestSim = sim; bestItem = r; }
    }
    if (bestItem && bestSim >= 0.8) { rec = bestItem; how = 'Title match'; }
    else if (bestItem && bestSim >= 0.5) closest = { title: bestItem.title, doi: bestItem.doi, sim: bestSim };
  }
  if (!rec && ref.title && wordCount(ref.title) >= 3) {
    const j = await reach(epmcUrl(`TITLE:"${ref.title.replace(/["()]/g, ' ')}"`));
    const items = (j && j.resultList && j.resultList.result) || [];
    for (const it of items) {
      const r = fromEPMC(it);
      if (titleSim(ref.title, r.title) >= 0.8) { rec = r; how = 'Title match'; break; }
    }
  }

  if (!rec && netErr) throw netErr;
  if (!rec && !ref.doi && looksGrey(ref.body || ref.title || '')) {
    return {
      verdict: 'A5', how: null, rec: null, closest, mismatches: [],
      reason: 'This looks like a report, book or web page. Crossref and Europe PMC index journal papers, so not finding it here says nothing about whether it exists. Open it and check the claim yourself.',
    };
  }
  if (!rec) {
    return {
      verdict: 'A3', how: null, rec: null, closest, mismatches: [],
      reason: ref.doi
        ? 'The DOI is not registered and no paper with this title was found in Crossref or Europe PMC.'
        : 'It is cited as a journal article, but no paper with this title was found in Crossref or Europe PMC. Check the title and journal: a journal article that can’t be found anywhere may not exist. (Reports and books are marked “Not indexed” instead.)',
    };
  }

  const mismatches = [];
  const tSim = ref.title ? Math.max(titleSim(ref.title, rec.title), titleSim(ref.title, rec.mainTitle)) : null;
  if (how === 'DOI match' && tSim !== null && ref.title && wordCount(ref.title) >= 3 && tSim < 0.5) {
    mismatches.push({ field: 'Title', cited: ref.title, record: rec.title, note: 'The DOI points to a different paper.' });
  }
  const minor = [];
  if (ref.year && rec.years.length && !rec.years.includes(ref.year)) {
    const y = { field: 'Year', cited: String(ref.year), record: rec.years.slice().sort().join(' / ') };
    // Online-first and print dates are often a year apart: worth a note, not an error.
    if (rec.years.some(r => Math.abs(r - ref.year) === 1)) minor.push({ ...y, note: 'Online and print years often differ by one.' });
    else mismatches.push(y);
  }
  if (ref.firstAuthor && rec.families.length && !rec.families.some(f => normName(f) === normName(ref.firstAuthor))) {
    mismatches.push({ field: 'Author', cited: ref.firstAuthor, record: rec.authorLine });
  }
  const verdict = rec.retracted ? 'A4' : mismatches.length ? 'A2' : 'A1';
  return { verdict, how, rec, closest, mismatches, minor, reason: '' };
}

/**
 * The abstract to judge against, from the first place that has one:
 * Europe PMC (biomedicine and life sciences), then the abstract the publisher gave Crossref,
 * then OpenAlex (every field). A source that can't be reached is skipped, not fatal.
 */
async function getEvidence(rec) {
  if (rec.via === 'Europe PMC' && rec.abstract) return rec;
  let items = [], epmcErr = null;
  try {
    if (rec.doi) {
      const j = await getJSON(epmcUrl(`DOI:"${rec.doi}"`));
      items = (j && j.resultList && j.resultList.result) || [];
    }
    if (!items.length && rec.mainTitle && wordCount(rec.mainTitle) >= 3) {
      const j = await getJSON(epmcUrl(`TITLE:"${rec.mainTitle.replace(/["()]/g, ' ')}"`));
      items = ((j && j.resultList && j.resultList.result) || []).filter(r => titleSim(r.title, rec.mainTitle) >= 0.8);
    }
  } catch (e) { epmcErr = e; }
  if (items.length) {
    const e = fromEPMC(items[0]);
    if (e.retracted) rec.retracted = true;
    if (e.abstract) return e;
  }
  if (rec.abstract && wordCount(rec.abstract) >= 20) return { title: rec.title, abstract: rec.abstract, pubTypes: [], via: 'Crossref' };
  if (rec.doi) {
    try {
      const a = await openAlexAbstract(rec.doi);
      if (a && wordCount(a) >= 20) return { title: rec.title, abstract: a, pubTypes: [], via: 'OpenAlex' };
    } catch (e) { if (epmcErr) throw epmcErr; }
  }
  if (epmcErr) throw epmcErr; // nothing found and the main source was down: say so, don't call it abstract-less
  return { title: rec.title, abstract: '', pubTypes: [] };
}

/* =====================================================================
 * 5b. Reasoning patterns
 *     Word rules, so these are prompts to look again, never verdicts.
 *     Each one is narrow on purpose: a missed pattern costs less than a false alarm.
 * ===================================================================== */

const REASONING = [
  {
    id: 'posthoc', name: 'Before and after', fallacy: 'post hoc',
    test: t => /\b(?:after|following|since)\s+(?:the\s+|its\s+|their\s+|a\s+|an\s+)?(?:introduction|launch|adoption|implementation|roll-?out|arrival|passage|ban|reform|campaign|program(?:me)?|policy|law|merger|rollout)\b/i.test(t)
      && (LEX.causal.test(t) || LEX.up.test(t) || LEX.down.test(t)) ? matchText(/\b(?:after|following|since)\s+(?:the\s+|its\s+|their\s+|a\s+|an\s+)?\w+(?:\s+of\s+(?:the\s+|a\s+)?[\w-]+(?:\s+[\w-]+)?)?/i, t) : null,
    why: 'One thing following another does not show the first caused the second.',
    ask: 'What else changed in the same period?',
  },
  {
    id: 'single', name: 'Single cause', fallacy: 'oversimplified cause',
    test: t => matchText(/\b(?:\w+ alone (?:can|could|will|would|is|was|are|were)|solely (?:due to|because of|responsible)|the (?:only|sole|single) (?:cause|reason|factor|driver|explanation)|entirely (?:due to|because of|caused by)|purely (?:due to|because of))\b/i, t),
    why: 'Outcomes like this usually have several causes working together.',
    ask: 'Would the result still hold if other factors changed?',
  },
  {
    id: 'absolute', name: 'Absolute wording', fallacy: 'overgeneralization',
    test: t => matchText(/\b(?:always|never(?! (?:been|yet) (?:tested|studied|reported|examined|shown|measured|assessed))|completely|permanently|universally|without exception|every single|guarantee[sd]?|in all cases|100 ?%)\b/i, t),
    why: 'Words like these leave no room for a single exception.',
    ask: 'Is there really no exception?',
  },
  {
    id: 'authority', name: 'Appeal to consensus', fallacy: 'appeal to authority', uncitedOnly: true,
    test: t => matchText(/\b(?:(?:most |many )?(?:experts?|scientists?|researchers|doctors) (?:agree|say|believe|warn|have shown)|it is (?:widely|generally|commonly|well) (?:accepted|known|believed|agreed|established)|(?:research|studies|science) (?:shows?|has shown|have shown|proves?)|everyone knows)\b/i, t),
    why: 'Saying experts agree is not evidence unless the text says which experts, and where.',
    ask: 'Which experts or studies, and can you cite them?',
  },
  {
    id: 'dilemma', name: 'Only two options', fallacy: 'false dilemma',
    test: t => matchText(/\b(?:either\b[^.;]{3,80}?\bor\b|the only (?:alternative|option|way|choice)|there (?:is|are) only two (?:options|choices|ways|paths))/i, t),
    why: 'Presenting a choice as two options can hide the others.',
    ask: 'Is there a third option?',
  },
  {
    id: 'slope', name: 'Chain of consequences', fallacy: 'slippery slope',
    test: t => matchText(/\b(?:will inevitably|inevitably (?:lead|leads|result|results)|(?:opens?|opening) the (?:door|floodgates)|slippery slope|(?:will|would) (?:eventually|ultimately) lead to|only a matter of time)\b/i, t),
    why: 'Each step in a chain of consequences needs its own evidence.',
    ask: 'What shows that each step will follow from the last?',
  },
];

function reasoningFlags(text, cited) {
  const t = stripCitations(text);
  const out = [];
  for (const r of REASONING) {
    if (r.uncitedOnly && cited) continue;
    const cue = r.test(t);
    if (cue) out.push({ id: r.id, name: r.name, fallacy: r.fallacy, cue: cue.trim(), why: r.why, ask: r.ask });
  }
  return out;
}

/* =====================================================================
 * 6. Sentence-level verdicts
 * ===================================================================== */

const VERDICT = {
  A1: { label: 'Source matches', tone: 'ok' },
  A2: { label: 'Metadata error', tone: 'over' },
  A3: { label: 'Not found', tone: 'gray' },
  A5: { label: 'Not indexed', tone: 'gray' },
  A4: { label: 'Retracted', tone: 'bad' },
  B1: { label: 'Warranted', tone: 'ok' },
  B6: { label: 'Partly supported', tone: 'part' },
  B2: { label: 'Overclaimed', tone: 'over' },
  B3: { label: 'Not addressed', tone: 'gray' },
  B4: { label: 'Contradicted', tone: 'bad' },
  B5: { label: 'Undetermined', tone: 'gray' },
  C1: { label: 'Needs a source', tone: 'need' },
  R1: { label: 'Reasoning to check', tone: 'reason' },
  ERR: { label: 'Couldn’t check', tone: 'gray' },
  PENDING: { label: 'Checking…', tone: 'pending' },
};
const SENTENCE_ORDER = ['B1', 'B6', 'A4', 'B4', 'B2', 'B3', 'B5', 'A3', 'A5', 'ERR'];

function sentenceVerdict(s) {
  if (s.kind !== 'cited') return s.kind === 'C1' ? 'C1' : s.kind === 'R' ? 'R1' : null;
  const vs = s.links.map(l => {
    if (!l.ref) return 'A3';
    const st = l.ref.state;
    if (!st || st.pending) return 'PENDING';
    if (st.error) return 'ERR';
    if (st.a.verdict === 'A3' || st.a.verdict === 'A4' || st.a.verdict === 'A5') return st.a.verdict;
    const j = st.judgements && st.judgements.get(s);
    return j ? j.verdict : 'PENDING';
  });
  if (vs.includes('PENDING')) return 'PENDING';
  for (const v of SENTENCE_ORDER) if (vs.includes(v)) return v;
  return 'B5';
}

function gapFlag(s, verdict) {
  const cue = matchText(LEX.certain, stripCitations(s.text));
  return cue && verdict && verdict !== 'B1' && verdict !== 'PENDING' ? cue : null;
}

/* =====================================================================
 * 7. Examples (real papers, plus one invented reference)
 * ===================================================================== */

const EXAMPLES = {
  vaccines: {
    text:
`A nationwide cohort study of 657,461 Danish children found that MMR vaccination does not increase the risk of autism [1]. Earlier claims linking the vaccine to developmental disorders relied on a small case series of 12 children [2]. Vaccine hesitancy clearly causes most measles outbreaks in Europe. Some researchers argue that public trust is harder to rebuild than to lose.`,
    refs:
`[1] Hviid A, Hansen JV, Frisch M, Melbye M. Measles, Mumps, Rubella Vaccination and Autism: A Nationwide Cohort Study. Annals of Internal Medicine. 2019. doi:10.7326/M18-2101
[2] Wakefield AJ, et al. Ileal-lymphoid-nodular hyperplasia, non-specific colitis, and pervasive developmental disorder in children. The Lancet. 1998. doi:10.1016/S0140-6736(97)11096-0`,
  },
  amr: {
    text:
`Bacterial antimicrobial resistance directly killed 4.95 million people in 2019 [1]. The burden was highest in low-resource settings [1]. Health ODA for vaccination programmes proves that donor funding reduces child mortality across all low-income countries [2]. Antimicrobial resistance will overtake cancer as a leading cause of death by 2050.`,
    refs:
`[1] Murray CJL, Ikuta KS, Sharara F, et al. Global burden of bacterial antimicrobial resistance in 2019: a systematic analysis. The Lancet. 2022;399(10325):629-655. doi:10.1016/S0140-6736(21)02724-0
[2] Kim J, Park S. Vaccine coverage and the effectiveness of health ODA in sub-Saharan Africa. Journal of Global Health Policy. 2021;14(3):220-231.`,
  },
  repurposed: {
    text:
`Ivermectin cures COVID-19 in patients, cutting viral load 5000-fold [1]. Because the drug is already approved for other uses, it can be deployed immediately in low-income settings. Repurposed drugs may shorten development timelines, although trials are still needed.`,
    refs:
`[1] Caly L, Druce JD, Catton MG, Jans DA, Wagstaff KM. The FDA-approved drug ivermectin inhibits the replication of SARS-CoV-2 in vitro. Antiviral Research. 2020;178:104787. doi:10.1016/j.antiviral.2020.104787`,
  },
};

/* =====================================================================
 * 8. UI (browser only)
 *    The DOM is built once per run and then updated in place, so each
 *    animation plays exactly once: when a verdict actually arrives.
 * ===================================================================== */

if (typeof document !== 'undefined') {
  const $ = id => document.getElementById(id);
  const el = (tag, attrs = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else n.setAttribute(k, v);
    }
    for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) n.append(kid instanceof Node ? kid : String(kid));
    return n;
  };
  const tone = v => VERDICT[v].tone;
  const TONES = ['ok', 'part', 'over', 'bad', 'gray', 'need', 'reason', 'pending'];
  const word = (v, cls = '') => el('span', { class: `t-${tone(v)} ${cls}`, text: VERDICT[v].label });
  const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  const REVEAL_GAP = 170; // ms between verdicts landing

  /** Render text with cue phrases wrapped in <mark>. Text nodes only. */
  function marked(text, cues, cls) {
    const frag = document.createDocumentFragment();
    const ranges = [];
    for (const c of cues.filter(Boolean)) {
      const i = text.toLowerCase().indexOf(c.toLowerCase());
      if (i >= 0) ranges.push([i, i + c.length]);
    }
    ranges.sort((a, b) => a[0] - b[0]);
    let pos = 0;
    for (const [s, e] of ranges) {
      if (s < pos) continue;
      frag.append(text.slice(pos, s), el('mark', { class: cls, text: text.slice(s, e) }));
      pos = e;
    }
    frag.append(text.slice(pos));
    return frag;
  }

  const state = { sentences: [], refs: [], text: '', refsText: '', selected: null, total: 0, done: 0, finished: false, failed: 0, summaryKey: '', prev: null, saved: false };
  const ISSUE = v => Boolean(v) && v !== 'B1' && v !== 'PENDING';
  // How far a verdict is from "warranted", to tell a closer wording from a weaker one.
  const SEV = { B1: 0, B6: 1, C1: 1, R1: 1, B5: 2, ERR: 2, B3: 3, B2: 4, A3: 4, A5: 2, B4: 5, A4: 5, PENDING: 0 };
  const flagged = () => state.sentences.filter(s => s.el);

  /* ---------- per-link helpers */
  function judgementOf(s, l) {
    const st = l.ref && l.ref.state;
    return st && st.judgements ? st.judgements.get(s) || null : null;
  }
  function linkVerdict(s, l) {
    if (!l.ref) return 'A3';
    const st = l.ref.state;
    if (!st || (st.pending && !st.a)) return 'PENDING';
    if (st.error) return 'ERR';
    if (st.a.verdict === 'A3' || st.a.verdict === 'A4' || st.a.verdict === 'A5') return st.a.verdict;
    const j = judgementOf(s, l);
    return j ? j.verdict : 'PENDING';
  }
  function verdictFor(s) {
    if (s.kind !== 'cited') return s.kind === 'C1' ? 'C1' : s.kind === 'R' ? 'R1' : null;
    const vs = s.links.map(l => linkVerdict(s, l));
    if (vs.includes('PENDING')) return 'PENDING';
    for (const v of SENTENCE_ORDER) if (vs.includes(v)) return v;
    return 'B5';
  }
  function describeCite(c) {
    if (c.type === 'num') return `[${c.n}]`;
    if (c.type === 'doi') return c.doi;
    return `${c.surname} ${c.year}`;
  }

  /** One line under the verdict in the margin: the reason, as concretely as possible. */
  function noteWhy(s, v) {
    if (v === 'C1') return 'A figure or a cause, with no citation.';
    if (v === 'R1') return s.flags.map(f => f.name).join(' · ');
    if (v === 'PENDING') return 'Reading the source…';
    if (v === 'ERR') {
      const l = s.links.find(x => x.ref && x.ref.state && x.ref.state.error);
      return l ? `${l.ref.state.error[0].toUpperCase() + l.ref.state.error.slice(1)}, three tries. Run the check again later.` : 'The database didn’t respond. Run the check again.';
    }
    const l = s.links.find(x => linkVerdict(s, x) === v) || s.links[0];
    const label = l ? describeCite(l.cite) : '';
    if (v === 'A3') return l && !l.ref ? `${label} has no entry in your references.` : `${label} isn’t in Crossref or Europe PMC.`;
    if (v === 'A4') return `${label} has been retracted.`;
    if (v === 'A5') return `${label} looks like a report or book, which these databases don’t index. Check it yourself.`;
    const j = judgementOf(s, l);
    const meta = l.ref && l.ref.state && l.ref.state.a && l.ref.state.a.mismatches.length
      ? ` Also: ${l.ref.state.a.mismatches.map(m => m.field.toLowerCase()).join(', ')} wrong in the reference.` : '';
    if (v === 'B2' && j && j.shifts.length) {
      const x = j.shifts[0];
      const frag = document.createDocumentFragment();
      if (x.sourceCue) frag.append(el('code', { text: x.sourceCue }), ' → ', el('code', { text: x.claimCue || '' }));
      else frag.append(SHIFT[x.type].name, ': ', el('code', { text: x.claimCue || '' }));
      if (j.shifts.length > 1) frag.append(` and ${j.shifts.length - 1} more`);
      if (j.figuresFound && j.figuresFound.length) frag.append('. The figure matches; the wording doesn’t');
      if (meta) frag.append('.', meta);
      return frag;
    }
    const base = {
      B1: j && j.best ? `Matches abstract ${j.best.label}.` : 'Matches the abstract.',
      B6: j && (j.reasons.find(r => r.startsWith('Figure not found')) || j.reasons.find(r => r.startsWith('Not in the abstract')))
        || (j && j.best ? `Matches abstract ${j.best.label} in part.` : 'Matches the abstract in part.'),
      B3: 'The abstract doesn’t discuss this.',
      B4: 'The abstract says the opposite.',
      B5: j && j.depth !== 'abstract' ? 'No abstract to compare against.' : 'The abstract isn’t enough to decide.',
    }[v] || '';
    return base + meta;
  }

  /* ---------- counter */
  function updateCounter() {
    const t = $('text').value;
    const sents = splitSentences(t);
    const cites = sents.reduce((n, s) => n + findCitations(s.text).length, 0);
    const c = $('counter');
    c.textContent = `${sents.length} sentence${sents.length === 1 ? '' : 's'} · ${cites} citation${cites === 1 ? '' : 's'} · ${t.length.toLocaleString('en-US')} / ${CONFIG.maxChars.toLocaleString('en-US')} characters`;
    c.classList.toggle('over', t.length > CONFIG.maxChars);
  }

  /* ---------- build once per run */
  function buildDoc() {
    const nodes = [];
    const notes = [];
    let pos = 0, n = 0;
    state.sentences.forEach((s, idx) => {
      if (s.start > pos) nodes.push(document.createTextNode(state.text.slice(pos, s.start)));
      s.el = null; s.noteEl = null; s.shown = null; s.verdict = null;
      if (s.kind === 'cited' || s.kind === 'C1' || s.kind === 'R') {
        n++;
        s.mark = n;
        s.el = el('span', { class: 's v u-pending', role: 'button', tabindex: '0', 'data-i': String(idx) },
          s.text, el('sup', { class: 'ref-mark t-pending', 'aria-hidden': 'true', text: String(n) }));
        s.noteEl = el('li', { class: 'note', 'data-i': String(idx) });
        s.shown = 'PENDING';
        s.verdict = 'PENDING';
        fillNote(s, 'PENDING', false);
        nodes.push(s.el);
        notes.push(s.noteEl);
      } else {
        nodes.push(el('span', { class: 's', text: s.text }));
      }
      pos = s.end;
    });
    if (pos < state.text.length) nodes.push(document.createTextNode(state.text.slice(pos)));
    $('doc').replaceChildren(...nodes);
    const list = $('notes');
    list.classList.add('no-anim');
    list.replaceChildren(...notes);
    notes.forEach((li, i) => { li.firstChild.style.setProperty('--k', String(i)); li.firstChild.classList.add('arrive'); });
    layoutNotes();
    requestAnimationFrame(() => requestAnimationFrame(() => list.classList.remove('no-anim')));
  }

  function fillNote(s, v, animate) {
    const gap = gapFlag(s, v);
    s.noteEl.replaceChildren(el('button', {
      type: 'button', class: `note-btn t-${tone(v)}${animate ? ' enter' : ''}`, 'data-i': s.noteEl.dataset.i,
      'aria-label': `Claim ${s.mark}: ${VERDICT[v].label}. Open the evidence.`,
    },
    el('span', { class: 'note-head' }, el('span', { class: 'note-n', text: String(s.mark) }), el('span', { class: 'note-v', text: VERDICT[v].label })),
    el('span', { class: 'note-why' }, noteWhy(s, v)),
    gap ? el('span', { class: 'note-gap', text: `Says “${gap}” without strong support.` }) : null,
    v !== 'R1' && v !== 'PENDING' && s.flags && s.flags.length
      ? el('span', { class: 'note-flag', text: `Reasoning to check: ${s.flags.map(f => f.name.toLowerCase()).join(', ')}` }) : null,
    s.was && v !== 'PENDING' && s.was !== v
      ? el('span', { class: `note-was${ISSUE(s.was) && !ISSUE(v) ? ' fixed' : ''}` },
          ISSUE(s.was) && !ISSUE(v) ? 'Fixed · ' : '', 'was ', el('s', { text: VERDICT[s.was].label })) : null,
    s.edited ? el('span', { class: 'note-edited', text: 'Edited in your text. Re-check to update.' }) : null));
  }

  /** A verdict lands: the underline is drawn like a pen stroke, the note slides in. */
  function applyVerdict(s, v) {
    s.shown = v;
    const span = s.el;
    span.style.transition = 'none';
    span.classList.remove('drawn', ...TONES.map(t => 'u-' + t));
    span.classList.add('u-' + tone(v));
    void span.offsetWidth; // commit the empty underline before drawing it
    span.style.transition = '';
    span.setAttribute('aria-label', `Claim ${s.mark}, ${VERDICT[v].label}: ${s.text}`);
    const sup = span.querySelector('.ref-mark');
    sup.className = `ref-mark t-${tone(v)}`;
    if (v !== 'PENDING') {
      span.classList.add('drawn');
      void sup.offsetWidth;
      sup.classList.add('pop');
    }
    fillNote(s, v, v !== 'PENDING');
    if (state.selected !== null && state.sentences[state.selected] === s) s.noteEl.classList.add('selected');
    layoutNotes();
  }

  /* ---------- reveal queue: verdicts land one at a time, in reading order */
  const queue = [];
  let ticking = null;
  function refresh() {
    for (const s of flagged()) {
      s.verdict = verdictFor(s);
      if (s.verdict !== s.shown && !queue.includes(s)) queue.push(s);
    }
    queue.sort((a, b) => a.mark - b.mark);
    if (!ticking) step();
  }
  function step() {
    const s = queue.shift();
    if (!s) { ticking = null; maybeFinish(); return; }
    if (s.verdict !== s.shown) applyVerdict(s, s.verdict);
    renderSummary();
    ticking = setTimeout(step, calm() ? 0 : REVEAL_GAP);
  }

  /** Desktop: pin each note beside its sentence, pushing down to avoid overlaps. */
  function layoutNotes() {
    const list = $('notes');
    const items = [...list.children];
    if (!matchMedia('(min-width: 981px)').matches) {
      items.forEach(li => { li.style.transform = ''; });
      list.style.height = '';
      return;
    }
    const base = $('doc').getBoundingClientRect().top;
    let floor = 0;
    for (const li of items) {
      const span = $('doc').querySelector(`.s[data-i="${li.dataset.i}"]`);
      const rect = span && span.getClientRects()[0];
      const top = Math.max(rect ? rect.top - base + 4 : floor, floor);
      li.style.transform = `translateY(${top}px)`;
      floor = top + li.offsetHeight + 18;
    }
    list.style.height = floor + 'px';
  }

  /* ---------- summary + progress */
  const PHRASE = {
    B1: 'warranted', B6: 'partly supported', B2: 'overclaimed', B4: 'contradicted by its source', A4: 'citing a retracted paper',
    B3: 'citing a source that doesn’t address it', B5: 'undetermined', A3: 'citing a source that wasn’t found', A5: 'citing a report or book to check yourself',
    ERR: 'couldn’t be checked', C1: 'needs a source',
  };
  function renderSummary() {
    const fl = flagged();
    const h = $('report-h');
    const sum = $('summary');
    if (!fl.length) {
      h.textContent = 'Nothing to check';
      sum.textContent = 'No cited sentences or uncited claims were found. Add citations like [1] or (Smith et al., 2020).';
      return;
    }
    const pending = fl.filter(s => s.shown === 'PENDING').length;
    h.textContent = pending ? `Checking ${fl.length} claim${fl.length === 1 ? '' : 's'}…` : `${fl.length} claim${fl.length === 1 ? '' : 's'} checked`;
    const counts = {};
    for (const s of fl) if (s.shown !== 'PENDING') counts[s.shown] = (counts[s.shown] || 0) + 1;
    const order = ['B1', 'B6', 'B2', 'B4', 'A4', 'B3', 'B5', 'A3', 'A5', 'ERR', 'C1'];
    const key = order.map(v => counts[v] || 0).join(',') + (pending ? 'p' : 'd');
    if (key === state.summaryKey) return;
    state.summaryKey = key;
    const parts = order.filter(v => counts[v]).map(v => el('b', { class: `t-${tone(v)}`, text: `${counts[v]} ${PHRASE[v]}` }));
    const out = [];
    parts.forEach((p, i) => {
      if (i) out.push(i === parts.length - 1 ? (parts.length > 2 ? ', and ' : ' and ') : ', ');
      out.push(p);
    });
    const nFlag = pending ? 0 : state.sentences.filter(x => x.flags && x.flags.length).length;
    const reasonLine = nFlag ? [' ', el('span', { class: 't-reason' }, `Reasoning worth a second look in ${nFlag} sentence${nFlag === 1 ? '' : 's'}.`)] : [];
    // Sentences that weren't checked, and why, so the counts add up.
    const rest = pending ? [] : state.sentences.filter(x => !x.el && wordCount(x.text) >= 3);
    const c3 = rest.filter(x => x.kind === 'C3').length, c2 = rest.length - c3;
    const why = [c3 ? `${c3} hedged or stated as a view` : '', c2 ? `${c2} background with no figure or cause` : ''].filter(Boolean).join(', ');
    const restLine = rest.length ? [' ', el('span', { class: 'sum-rest', text: `${rest.length} other sentence${rest.length === 1 ? '' : 's'} not checked (${why}), so no source is needed.` })] : [];
    sum.replaceChildren(...(parts.length ? [...out, '.', ...reasonLine, ...restLine] : reasonLine.length ? [...reasonLine.slice(1), ...restLine] : ['Verdicts appear as each source comes back.']));
    sum.classList.remove('fresh'); void sum.offsetWidth; sum.classList.add('fresh');
  }

  function setProgress() {
    const r = state.total ? state.done / state.total : 1;
    $('bar').style.transform = `scaleX(${r})`;
    $('run').style.setProperty('--p', String(r));
    if (!state.finished) {
      $('run').textContent = state.total ? `Checking ${state.done} of ${state.total}` : 'Checking…';
      $('status').textContent = state.total ? `Checking sources against Crossref and Europe PMC: ${state.done} of ${state.total}` : '';
    }
  }

  function maybeFinish() {
    if (!state.finished || queue.length) return;
    stopTips();
    const today = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
    $('status').textContent = state.failed
      ? `${state.failed} source${state.failed === 1 ? '' : 's'} couldn’t be reached. Run the check again to retry them.`
      : `Checked against Crossref and Europe PMC on ${today}. Rule-based, abstracts only. Select a sentence or a note to see the evidence.`;
    $('progress').classList.add('done');
    const run = $('run');
    run.disabled = false;
    run.classList.remove('busy');
    run.textContent = 'Run check';
    renderDelta();
    saveHistory();
    syncRecheck();
  }

  /* ---------- since the last check: the count of things to look at, before and after */
  function renderDelta() {
    const d = $('delta');
    const prev = state.prev;
    if (!prev) { d.hidden = true; return; }
    const now = flagged().filter(s => ISSUE(s.shown)).length;
    const fixed = flagged().filter(s => s.was && ISSUE(s.was) && !ISSUE(s.shown)).length;
    const worse = flagged().filter(s => s.was && SEV[s.shown] > SEV[s.was]).length;
    const better = flagged().filter(s => s.was && ISSUE(s.shown) && SEV[s.shown] < SEV[s.was]).length;
    const kids = [el('span', { class: 'delta-h', text: 'Since the last check' }),
      el('span', { class: 'delta-n' }, el('s', { text: String(prev.issues) }), ' → ', el('b', { text: String(now) })),
      ` to look at`];
    if (fixed) kids.push(' · ', el('b', { class: 't-ok', text: `${fixed} fixed` }));
    if (better) kids.push(' · ', el('span', { class: 't-part', text: `${better} closer` }));
    if (worse) kids.push(' · ', el('span', { class: 't-over', text: `${worse} weaker than before` }));
    if (!now) kids.push(' · ', el('span', { class: 't-ok', text: 'nothing left to look at' }));
    d.replaceChildren(...kids);
    d.hidden = false;
    d.classList.remove('fresh'); void d.offsetWidth; d.classList.add('fresh');
  }

  /* ---------- recent checks, kept in this browser only */
  const HKEY = 'ea-history-v1';
  const readHistory = () => { try { return JSON.parse(localStorage.getItem(HKEY) || '[]') || []; } catch (e) { return []; } };
  const writeHistory = list => { try { localStorage.setItem(HKEY, JSON.stringify(list)); } catch (e) { /* storage off: history just isn't kept */ } };
  function saveHistory() {
    if (state.saved || !flagged().length) return;
    state.saved = true;
    const fl = flagged();
    const entry = { at: Date.now(), text: state.text, refs: state.refsText, claims: fl.length, issues: fl.filter(s => ISSUE(s.shown)).length };
    const list = readHistory().filter(h => h.text !== entry.text || h.refs !== entry.refs);
    list.unshift(entry);
    writeHistory(list.slice(0, 8));
    renderHistory();
  }
  function renderHistory() {
    const list = readHistory();
    const box = $('history');
    box.hidden = !list.length;
    if (!list.length) return;
    const fmt = t => new Date(t).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    $('history-list').replaceChildren(...list.slice(0, 5).map((h, k) => {
      const first = h.text.replace(/\s+/g, ' ').trim();
      const b = el('button', { type: 'button', class: 'history-item', 'data-k': String(k) },
        el('span', { class: 'history-text', text: first.length > 90 ? first.slice(0, 90) + '…' : first }),
        el('span', { class: 'history-meta' }, fmt(h.at), ' · ', `${h.claims} claim${h.claims === 1 ? '' : 's'}`, ' · ',
          el('span', { class: h.issues ? '' : 't-ok', text: h.issues ? `${h.issues} to look at` : 'all warranted' })));
      return el('li', {}, b);
    }));
  }

  /* ---------- while you wait: one line about what the check looks for */
  const TIPS = [
    'Look for “associated with” turning into “causes”. That is correlation stated as causation.',
    'A result from cells or mice is not yet a result in patients.',
    '“Warrants further investigation” in a source rarely means “works”.',
    'A study of one country does not show what happens in all countries.',
    'A modest effect in the source should not become a dramatic one in the summary.',
    'A real paper can still be cited for something it never said.',
  ];
  let tipTimer = null;
  function startTips() {
    stopTips();
    let tip = $('tip');
    if (!tip) { tip = el('p', { id: 'tip', class: 'wait-tip' }); $('status').after(tip); }
    let i = Math.floor(Math.random() * TIPS.length);
    const show = () => { tip.textContent = 'While you wait: ' + TIPS[i++ % TIPS.length]; tip.classList.remove('fresh'); void tip.offsetWidth; tip.classList.add('fresh'); };
    tip.hidden = false;
    show();
    tipTimer = setInterval(show, 4500);
  }
  function stopTips() {
    clearInterval(tipTimer); tipTimer = null;
    const tip = $('tip'); if (tip) tip.hidden = true;
  }
  function refLabel(r) {
    if (r.firstAuthor && r.year) return `${r.firstAuthor} ${r.year}`;
    if (r.doi) return r.doi;
    return `reference ${r.n}`;
  }

  /* ---------- references */
  function renderRefs() {
    const list = $('reflist');
    if (!state.refs.length) { list.replaceChildren(el('li', {}, el('span'), el('p', { class: 'ref-note', text: 'No references were given and no DOIs were found in the text.' }))); return; }
    if (list.children.length !== state.refs.length || !list.firstChild.dataset.r) {
      list.replaceChildren(...state.refs.map(r => el('li', { 'data-r': r.id }, el('span', { class: 'ref-n', text: r.inline ? 'doi' : String(r.n) }), el('div', { class: 'ref-body' }))));
    }
    state.refs.forEach((r, i) => {
      const st = r.state;
      const v = !st || !st.a ? (st && st.error ? 'ERR' : 'PENDING') : st.a.verdict;
      const body = list.children[i].querySelector('.ref-body');
      if (body.dataset.v === v) return;
      body.dataset.v = v;
      const kids = [el('p', { class: 'ref-raw', text: r.body }), el('span', { class: `ref-v t-${tone(v)}${v !== 'PENDING' ? ' enter' : ''}`, text: VERDICT[v].label })];
      if (st && st.a && st.a.mismatches.length) kids.push(el('p', { class: 'ref-note', text: st.a.mismatches.map(m => `${m.field}: cited ${m.cited}, record says ${m.record}.`).join(' ') }));
      if (st && st.a && st.a.minor && st.a.minor.length) kids.push(el('p', { class: 'ref-note', text: st.a.minor.map(m => `${m.field}: cited ${m.cited}, record says ${m.record}. ${m.note}`).join(' ') }));
      if (st && st.a && st.a.verdict === 'A4') kids.push(el('p', { class: 'ref-note', text: 'Retracted. Citing it is fine only when the text discusses the retraction.' }));
      if (st && st.a && (st.a.verdict === 'A3' || st.a.verdict === 'A5')) kids.push(el('p', { class: 'ref-note', text: st.a.reason }));
      if (st && st.error) kids.push(el('p', { class: 'ref-note', text: `Couldn’t check: ${st.error}, three tries. This says nothing about whether the paper exists. Run the check again later.` }));
      body.replaceChildren(...kids);
    });
  }

  /* ---------- selection + hover linking sentence ↔ note */
  function setSelected(idx) {
    for (const s of flagged()) { s.el.classList.remove('selected'); s.noteEl.classList.remove('selected'); }
    state.selected = idx;
    if (idx !== null) { const s = state.sentences[idx]; s.el.classList.add('selected'); s.noteEl.classList.add('selected'); }
  }
  function setHover(idx, on) {
    const s = state.sentences[idx];
    if (!s || !s.el) return;
    s.el.classList.toggle('hover', on);
    s.noteEl.classList.toggle('hover', on);
  }

  /* ---------- detail */
  let closingTimer = null;
  function openDetail(idx) {
    const s = state.sentences[idx];
    const v = s.shown;
    if (!v || v === 'PENDING') return;
    clearTimeout(closingTimer);
    setSelected(idx);
    const box = $('detail');
    const close = el('button', { type: 'button', class: 'close', text: 'Close' });
    close.addEventListener('click', closeDetail);
    const kids = [el('div', { class: 'detail-top' }, el('h3', { class: `detail-h t-${tone(v)}`, text: `${s.mark}. ${VERDICT[v].label}` }), close)];

    if (s.kind === 'R') {
      kids.push(el('div', { class: 'src' }, pane('The sentence', el('p', { class: 'pane-text' }, marked(s.text, s.flags.map(f => f.cue), 'cue-flag')),
        'No citation, and none needed for a verdict here. The reasoning is what to look at.')));
    } else if (s.kind === 'C1') {
      const src = el('div', { class: 'src' });
      src.append(el('div', { class: 'compare' },
        pane('The claim', el('p', { class: 'pane-text', text: s.text })),
        pane('What the source says', el('p', { class: 'pane-text pane-empty', text: 'No source is cited.' }))));
      const gap = gapFlag(s, v);
      if (gap) src.append(el('ul', { class: 'why' }, el('li', { text: `“${gap}” presents this as settled, with nothing cited.` })));
      src.append(needsBox('A source for the figure or the cause, or wording that presents it as your own view.'));
      kids.push(src);
    } else {
      for (const link of s.links) kids.push(sourceBlock(s, link));
    }
    const rw = rewriteBlock(s, v);
    if (rw) kids.push(rw);
    if (s.flags && s.flags.length) kids.push(reasoningBlock(s));
    const sug = suggestBlock(s, v);
    if (sug) kids.push(sug);
    const sheet = sheetMode();
    const grip = sheet ? el('div', { class: 'sheet-grip', role: 'button', tabindex: '0', 'aria-label': 'Close the evidence (or drag down)', title: 'Drag down to close' }, el('span')) : null;
    if (grip) { kids.unshift(grip); bindGrip(grip, box); }
    box.replaceChildren(...kids);
    // choreography: each block rises in turn
    let i = 0;
    box.querySelectorAll('.detail-top, .src > *').forEach(n => { n.classList.add('stag'); n.style.setProperty('--i', String(Math.min(i++, 12))); });
    box.hidden = false;
    box.classList.toggle('sheet', sheet);
    box.classList.remove('open', 'closing');
    box.style.transform = '';
    void box.offsetWidth;
    box.classList.add('open');
    box.focus({ preventScroll: true });
    if (sheet) {
      box.scrollTop = 0;
      const scrim = $('scrim');
      scrim.hidden = false; scrim.classList.remove('off'); void scrim.offsetWidth; scrim.classList.add('on');
      document.documentElement.classList.add('sheet-open');
    } else {
      box.scrollIntoView({ behavior: calm() ? 'auto' : 'smooth', block: 'start' });
    }
  }
  /** The handle on top of the sheet: press it and it darkens; pull it down far enough, or flick it, and the sheet closes. */
  function bindGrip(grip, box) {
    let y0 = null, t0 = 0, dy = 0;
    const end = () => {
      if (y0 === null) return;
      grip.classList.remove('held');
      box.style.transition = '';
      const fast = dy > 30 && dy / Math.max(1, Date.now() - t0) > 0.6;
      y0 = null;
      if (dy > 90 || fast) closeDetail(); else box.style.transform = '';
    };
    grip.addEventListener('pointerdown', e => {
      if (e.button > 0) return;
      e.preventDefault();
      y0 = e.clientY; t0 = Date.now(); dy = 0;
      grip.classList.add('held');
      box.style.transition = 'none';
      try { grip.setPointerCapture(e.pointerId); } catch (err) { /* capture is a nicety */ }
    });
    grip.addEventListener('pointermove', e => {
      if (y0 === null) return;
      dy = Math.max(0, e.clientY - y0);
      box.style.transform = `translateY(${dy}px)`;
    });
    grip.addEventListener('pointerup', end);
    grip.addEventListener('pointercancel', end);
    grip.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); closeDetail(); } });
  }
  /** Phones and the narrow extension panel: the evidence opens as a sheet over the text, so the sentence stays in view. */
  const sheetMode = () => !matchMedia('(min-width: 981px)').matches;

  /* ---------- a more careful wording, built from what the check found */
  function rewriteBlock(s, v) {
    if (s.kind === 'R') return null;
    const shifts = [];
    if (v === 'B2') for (const l of s.links || []) { const j = judgementOf(s, l); if (j) shifts.push(...j.shifts); }
    const gap = gapFlag(s, v);
    const rw = rewriteClaim(s.text, shifts, gap);
    if (!rw) return null;
    const show = el('p', { class: 'rw-text' });
    let pos = 0;
    for (const e of rw.edits) {
      show.append(s.text.slice(pos, e.at));
      if (e.len) show.append(el('del', { text: s.text.slice(e.at, e.at + e.len) }));
      if (e.ins) show.append(el('ins', { text: e.at === 0 ? e.ins[0].toUpperCase() + e.ins.slice(1) : e.ins }));
      pos = e.at + e.len;
    }
    show.append(s.text.slice(pos));
    const use = el('button', { type: 'button', class: 'sug-btn rw-use', text: s.edited ? 'In your text' : 'Use in my text' });
    if (s.edited) use.disabled = true;
    const copy = el('button', { type: 'button', class: 'link sug-copy', text: 'Copy' });
    const msg = el('span', { class: 'rw-msg', 'aria-live': 'polite' });
    use.addEventListener('click', () => {
      const ta = $('text');
      let at = ta.value.slice(s.start, s.end) === s.text ? s.start : ta.value.indexOf(s.text);
      if (at < 0) { msg.textContent = 'This sentence has changed in your text. Copy the wording instead.'; return; }
      ta.value = ta.value.slice(0, at) + rw.text + ta.value.slice(at + s.text.length);
      ta.dispatchEvent(new Event('input'));
      s.edited = true;
      s.el.classList.add('edited');
      fillNote(s, s.shown, false);
      layoutNotes();
      use.textContent = 'In your text'; use.disabled = true;
      msg.textContent = 'Re-check to see whether it holds up.';
      syncRecheck();
    });
    copy.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(rw.text); copy.textContent = 'Copied'; }
      catch (e) { copy.textContent = 'Couldn’t copy'; }
      setTimeout(() => { copy.textContent = 'Copy'; }, 1600);
    });
    return el('div', { class: 'src rewrite' },
      el('p', { class: 'needs-h', text: 'A more careful wording' }),
      el('p', { class: 'sug-note', text: s.kind === 'C1'
        ? 'Drops the wording that presents this as settled. It still needs a source. Read it before you use it.'
        : 'Undoes only what the check found, so it stays within what the source says. Read it before you use it.' }),
      show,
      el('div', { class: 'rw-actions' }, use, copy, msg));
  }
  /* ---------- better sources
   * Opt-in, one sentence at a time. Only the key words shown on screen go to Europe PMC.
   * Every candidate is put through the same judge() as the cited source, so a paper is
   * only called supporting when its own abstract says so. */
  const SUGGEST_FOR = new Set(['B6', 'B2', 'B3', 'B4', 'B5', 'A3', 'A5', 'A4', 'C1']);
  const CUE_RES = [LEX.causal, LEX.certain, LEX.intens, LEX.broad, LEX.hedge, LEX.assoc, LEX.opinion, LEX.reasoning, LEX.neg];
  const GENERIC = new Set(('other uses already immediately most many much some well often highly still across within without per fold ' +
    'nationwide cohort cohorts trial trials analysis analyses systematic review reviews meta-analysis sample samples survey surveys ' +
    'case cases series earlier later small large claims claim reported studied compared among given overall total ' +
    'analyzing analysing analyzed analysed found finding findings showed').split(' '));

  function claimKeywords(text) {
    const words = stripCitations(text).match(/[A-Za-z][A-Za-z0-9-]*[A-Za-z0-9]/g) || [];
    const seen = new Set();
    const out = [];
    words.forEach((w, i) => {
      const lw = w.toLowerCase();
      if (lw.length < 3 || STOP.has(lw) || GENERIC.has(lw) || seen.has(lw)) return;
      if (/ly$/.test(lw) && lw.length > 4) return; // "directly", "significantly": how it's said, not what it's about
      if (/ing$/.test(lw) && lw.length > 5 && !/^[A-Z]/.test(w)) return; // "cutting", "reducing": the verb, not the topic
      if (/^(?:million|billion|thousand|hundred|percent|people|persons|deaths|cases)$/.test(lw)) return;
      if (CUE_RES.some(re => re.test(w))) return; // the wording under audit is not a search term
      seen.add(lw);
      out.push({ w, i, score: (/[A-Z].*[A-Z]|\d/.test(w) ? 100 : 0) + w.length });
    });
    return out.sort((a, b) => b.score - a.score || a.i - b.i).slice(0, 5).map(x => x.w);
  }

  function epmcSearch(terms, size) {
    const u = new URL('https://www.ebi.ac.uk/europepmc/webservices/rest/search');
    u.searchParams.set('query', terms.map(t => `"${t.replace(/"/g, '')}"`).join(' AND '));
    u.searchParams.set('format', 'json');
    u.searchParams.set('resultType', 'core');
    u.searchParams.set('pageSize', String(size));
    return getJSON(u.toString(), 20000, 2);
  }

  async function findSources(s, kw, step) {
    const cited = new Set((s.links || [])
      .map(l => l.ref && l.ref.state && l.ref.state.a && l.ref.state.a.rec && l.ref.state.a.rec.doi)
      .filter(Boolean).map(d => d.toLowerCase()));
    const usable = j => ((j && j.resultList && j.resultList.result) || []).map(fromEPMC)
      .filter(r => r.abstract && !r.retracted && !(r.doi && cited.has(r.doi.toLowerCase())));
    // Two searches at once: the four strongest terms (precise) and the two strongest (wide).
    const tries = [kw.slice(0, 4)];
    if (kw.length > 2) tries.push(kw.slice(0, 2));
    step(`Searching Europe PMC for ${tries[0].join(' + ')}`);
    const settled = await Promise.allSettled(tries.map(t => epmcSearch(t, 10)));
    let pool = [], used = [], lastErr = null;
    settled.forEach((r, i) => {
      if (r.status !== 'fulfilled') { lastErr = r.reason; return; }
      const seen = new Set(pool.map(x => x.doi || x.title));
      const got = usable(r.value).filter(x => !seen.has(x.doi || x.title));
      if (got.length) used.push(tries[i].join(' AND '));
      pool = pool.concat(got);
    });
    if (!pool.length && lastErr) throw lastErr;
    if (!used.length) used = [tries[0].join(' AND ')];
    step(`Reading ${pool.length} abstract${pool.length === 1 ? '' : 's'} and checking each against your sentence`);
    const judged = pool.map(ev => ({ ev, j: judge(s.text, ev), claim: s.text }));
    // A sentence built on a figure is only backed by a paper that reports that figure.
    const figs = [...numbersIn(stripCitations(s.text))].filter(n => !/^(19|20)\d{2}$/.test(n) && (n.includes('.') || +n >= 100));
    const hasFig = x => !figs.length || figs.some(n => numbersIn(x.ev.abstract).has(n));
    const byScore = (a, b) => b.j.best.score - a.j.best.score;
    const supports = judged.filter(x => x.j.verdict === 'B1' && hasFig(x)).sort(byScore).slice(0, 3);
    const partial = supports.length ? [] : judged.filter(x => x.j.verdict === 'B6' && hasFig(x)).sort(byScore).slice(0, 3);
    const related = supports.length || partial.length ? [] : judged
      .filter(x => x.j.best && x.j.best.score >= (figs.length ? 0.45 : 0.3) && hasFig(x)).sort(byScore).slice(0, 3);
    return { kw: used, supports, partial, related, read: pool.length, figure: figs.length ? figureIn(stripCitations(s.text), figs[0]) : null };
  }

  function refString(ev) {
    return [ev.authorLine ? ev.authorLine + '.' : '', ev.title + '.', ev.journal ? ev.journal + '.' : '',
      ev.years[0] ? ev.years[0] + '.' : '', ev.doi ? 'doi:' + ev.doi : ''].filter(Boolean).join(' ');
  }

  /** BibTeX for Zotero, Mendeley or LaTeX. "Murray CJL" → "Murray, C. J. L." */
  function bibtex(ev) {
    const people = (ev.authorsFull && ev.authorsFull.length ? ev.authorsFull : ev.families || []).map(a => {
      const m = a.match(/^(.*\S)\s+([A-Z]{1,4})$/);
      return m ? `${m[1]}, ${m[2].split('').join('. ')}.` : a;
    });
    const clean = t => String(t || '').replace(/[{}]/g, '').replace(/\.$/, '');
    const fam = ((ev.families && ev.families[0]) || 'source').toLowerCase().normalize('NFKD').replace(/[^a-z]/g, '');
    const firstWord = (clean(ev.title).toLowerCase().match(/[a-z]{4,}/) || ['paper'])[0];
    const f = [['author', people.join(' and ')], ['title', `{${clean(ev.title)}}`], ['journal', clean(ev.journal)],
      ['year', ev.years[0] || ''], ['doi', ev.doi || ''], ['pmid', ev.pmid || '']].filter(([, v]) => v);
    return `@article{${fam}${ev.years[0] || ''}${firstWord},\n${f.map(([k, v]) => `  ${k} = {${v}}`).join(',\n')}\n}`;
  }
  function copyButton(label, getText) {
    const b = el('button', { type: 'button', class: 'link sug-copy', text: label });
    b.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(getText()); b.textContent = 'Copied'; }
      catch (e) { b.textContent = 'Couldn’t copy'; }
      setTimeout(() => { b.textContent = label; }, 1600);
    });
    return b;
  }

  function suggestItem(x, kind, k) {
    const ev = x.ev, j = x.j;
    const href = ev.doi ? 'https://doi.org/' + encodeURI(ev.doi)
      : ev.pmid ? 'https://europepmc.org/article/MED/' + encodeURIComponent(ev.pmid) : null;
    const copy = copyButton('Copy reference', () => refString(ev));
    const bib = copyButton('Copy BibTeX', () => bibtex(ev));
    const shift = kind === 'related' && j.shifts.find(sh => sh.sourceCue && sh.claimCue);
    const against = kind !== 'supports' && j.best && LEX.neg.test(j.best.text) !== LEX.neg.test(stripCitations(x.claim));
    const [tone, label] = kind === 'supports' ? ['t-ok', 'Supports this claim']
      : against ? ['t-bad', 'Points the other way']
      : kind === 'partial' ? ['t-part', 'Supports part of it']
      : j.verdict === 'B2' ? ['t-over', 'Supports a weaker version'] : ['t-gray', 'Related, not the same claim'];
    const li = el('li', { class: 'sug' },
      el('span', { class: `sug-v ${tone}`, text: label }),
      href ? el('a', { class: 'src-title', href, target: '_blank', rel: 'noopener noreferrer', text: ev.title }) : el('p', { class: 'src-title', text: ev.title }),
      el('p', { class: 'src-line', text: [ev.authorLine, ev.years[0], ev.journal].filter(Boolean).join(' · ') }),
      j.best && j.best.text ? el('blockquote', { class: 'sug-q', text: j.best.text }) : null,
      shift ? el('p', { class: 'sug-gap' }, 'Your sentence says ', el('code', { text: shift.claimCue }), '; this source says ', el('code', { text: shift.sourceCue }), '.') : null,
      el('p', { class: 'sug-foot' }, j.best ? `Abstract, ${j.best.label} of ${j.best.total}, quoted word for word · ` : '', copy, ' · ', bib));
    li.style.setProperty('--k', String(k));
    return li;
  }

  function suggestBlock(s, v) {
    if (!SUGGEST_FOR.has(v)) return null;
    const kw = claimKeywords(s.text);
    const wrap = el('div', { class: 'src suggest' });
    // Overclaimed against a real, matching source: the fix is the wording, not a new paper.
    const wordingIsTheFix = v === 'B2' && (s.links || []).some(l => { const j = judgementOf(s, l); return j && j.verdict === 'B2'; });
    const btn = el('button', { type: 'button', class: 'sug-btn', text: wordingIsTheFix ? 'Search anyway' : 'Find better sources' });
    const out = el('div', { class: 'sug-out', 'aria-live': 'polite' });
    wrap.append(...[
      el('p', { class: 'needs-h', text: v === 'C1' ? 'Sources that could back it' : wordingIsTheFix ? 'Other sources' : 'Better sources' }),
      wordingIsTheFix ? el('p', { class: 'sug-note', text: 'Your source is on topic; the sentence says more than it does. Rewording usually fixes this. A search only helps if you want a source for the stronger claim.' }) : null,
      el('p', { class: 'sug-note' }, 'Searches Europe PMC for papers whose abstract backs this sentence. ',
        el('b', { text: 'For now this works for biomedical and life-science topics only' }), '; other fields are coming. Only these words are sent: ',
        el('span', { class: 'mono', text: kw.join(', ') || 'none' }), '.'),
      btn, out].filter(Boolean));
    if (kw.length < 2) {
      btn.disabled = true;
      out.append(el('p', { class: 'sug-empty', text: 'This sentence has too few specific words to search on.' }));
      return wrap;
    }
    const show = res => {
      const kids = [];
      if (res.supports.length) {
        kids.push(el('ol', { class: 'sug-list' }, res.supports.map((x, k) => suggestItem(x, 'supports', k))));
      } else if (res.partial && res.partial.length) {
        kids.push(el('p', { class: 'sug-empty', text: 'No abstract backs all of the sentence. These back part of it.' }));
        kids.push(el('ol', { class: 'sug-list' }, res.partial.map((x, k) => suggestItem(x, 'partial', k))));
      } else {
        kids.push(el('p', {
          class: 'sug-empty', text: res.related.length
            ? 'No abstract backs the sentence as written. The closest papers are below: some may support a more careful version of it, and some may point the other way.'
            : res.figure
              ? `None of the papers found reports ${res.figure}. For a statistic, the right source is the study that produced the estimate, which is often the one you already cite.`
              : 'Nothing in Europe PMC backs this sentence. For now, better sources can only be found for biomedical and life-science topics, so a sentence from another field will usually come back empty here. Its citation was still checked above.',
        }));
        if (res.related.length) kids.push(el('ol', { class: 'sug-list' }, res.related.map((x, k) => suggestItem(x, 'related', k))));
      }
      kids.push(el('p', { class: 'sug-foot', text: `Read ${res.read} abstract${res.read === 1 ? '' : 's'} found by: ${res.kw.join('; ')}. Rule-based check against abstracts. Read the paper before citing it.` }));
      out.replaceChildren(...kids);
    };
    const WAIT_NOTES = [
      'Reading the abstracts, not just the titles.',
      'Every paper gets the same check your sentence got.',
      'Europe PMC is free and public, so it can be slow at busy hours.',
      'Good sources take a little digging.',
    ];
    const watch = job => {
      btn.disabled = true;
      btn.classList.add('busy');
      btn.textContent = 'Searching…';
      const msg = el('span', { class: 'sug-step' });
      const note = el('p', { class: 'sug-wait' });
      out.replaceChildren(el('div', { class: 'sug-loading', role: 'status' },
        el('span', { class: 'hl-line', 'aria-hidden': 'true' }, el('i'), el('i'), el('i')), msg), note);
      const paint = () => { msg.textContent = (job.step || 'Searching Europe PMC') + '…'; };
      job.onStep = () => { paint(); msg.classList.remove('fresh'); void msg.offsetWidth; msg.classList.add('fresh'); };
      paint();
      const tick = setInterval(() => {
        if (!out.isConnected) { clearInterval(tick); return; } // card closed: the search keeps going
        const secs = Math.round((Date.now() - job.started) / 1000);
        let text = '';
        if (secs >= 25) text = `${secs} s. Taking longer than usual. You can close this card and keep reading; the results will be here when you come back.`;
        else if (secs >= 4) text = WAIT_NOTES[Math.floor((secs - 4) / 5) % WAIT_NOTES.length];
        if (note.textContent !== text) { note.textContent = text; note.classList.remove('fresh'); void note.offsetWidth; note.classList.add('fresh'); }
      }, 1000);
      job.promise.then(res => {
        clearInterval(tick);
        if (!out.isConnected) return;
        btn.hidden = true;
        show(res);
      }, e => {
        clearInterval(tick);
        if (!out.isConnected) return;
        btn.disabled = false;
        btn.classList.remove('busy');
        btn.textContent = 'Try again';
        out.replaceChildren(el('p', { class: 'sug-empty', text: `Couldn’t search: ${(e && e.message) || 'network error'}. Try again in a moment.` }));
      });
    };
    if (s.suggest) { btn.hidden = true; show(s.suggest); }
    else if (s.suggestJob) watch(s.suggestJob); // reopened while a search was still running
    btn.addEventListener('click', () => {
      if (window.eaCount) window.eaCount('suggest'); // a count only, never the words
      const job = { started: Date.now(), step: '', onStep: null };
      job.promise = findSources(s, kw, t => { job.step = t; if (job.onStep) job.onStep(); })
        .then(res => { s.suggest = res; s.suggestJob = null; return res; },
              e => { s.suggestJob = null; throw e; });
      s.suggestJob = job;
      watch(job);
    });
    return wrap;
  }

  function closeDetail(instant) {
    const prev = state.selected;
    const box = $('detail');
    if (box.hidden) return;
    setSelected(null);
    const wasSheet = box.classList.contains('sheet');
    const scrim = $('scrim');
    document.documentElement.classList.remove('sheet-open');
    scrim.classList.remove('on'); scrim.classList.add('off');
    const done = () => { box.hidden = true; box.classList.remove('open', 'closing', 'sheet'); box.style.transform = ''; scrim.hidden = true; };
    if (instant === true) { clearTimeout(closingTimer); done(); return; }
    if (wasSheet) box.style.transform = 'translateY(105%)'; else box.classList.add('closing');
    closingTimer = setTimeout(done, calm() ? 0 : wasSheet ? 280 : 200);
    const s = state.sentences[prev];
    if (s && s.el) {
      s.el.focus({ preventScroll: true });
      if (!wasSheet) s.el.scrollIntoView({ block: 'center', behavior: calm() ? 'auto' : 'smooth' });
    }
  }

  function reasoningBlock(s) {
    return el('div', { class: 'src reasoning' },
      el('p', { class: 'needs-h', text: 'Reasoning to check' }),
      el('ul', { class: 'flags' }, s.flags.map(f => el('li', { class: 'flag' },
        el('div', { class: 'shift-head' }, el('span', { class: 'shift-name', text: f.name }), el('span', { class: 'shift-fallacy', text: f.fallacy })),
        el('p', { class: 'flag-why' }, el('mark', { class: 'cue-flag', text: f.cue }), ' ', f.why),
        el('p', { class: 'flag-ask', text: f.ask })))),
      el('p', { class: 'pane-foot', text: 'Found by word patterns. It can miss things and can flag sentences that are fine in context.' }));
  }

  function pane(label, body, foot) {
    return el('div', { class: 'pane' }, el('p', { class: 'pane-label', text: label }), body, foot ? el('p', { class: 'pane-foot', text: foot }) : null);
  }
  function needsBox(text) {
    return el('div', { class: 'needs' }, el('p', { class: 'needs-h', text: 'What would warrant it' }), el('p', { text }));
  }

  function sourceBlock(s, link) {
    const wrap = el('div', { class: 'src' });
    const ref = link.ref;
    const claimText = stripCitations(s.text);
    if (!ref) {
      wrap.append(el('p', { class: 'src-line', text: `Citation ${describeCite(link.cite)} has no matching entry in your references.` }));
      return wrap;
    }
    const st = ref.state || {};
    if (st.error) { wrap.append(el('p', { class: 'src-line', text: `${ref.body}: ${st.error}, three tries. This says nothing about whether the paper exists. Run the check again later.` })); return wrap; }
    if (!st.a) { wrap.append(el('p', { class: 'src-line', text: `${ref.body}: still checking.` })); return wrap; }
    const a = st.a, b = judgementOf(s, link), rec = a.rec;

    if (rec) {
      const href = rec.doi ? 'https://doi.org/' + encodeURI(rec.doi) : null;
      wrap.append(href ? el('a', { class: 'src-title', href, target: '_blank', rel: 'noopener noreferrer', text: rec.title }) : el('p', { class: 'src-title', text: rec.title }));
      wrap.append(el('p', { class: 'src-line' }, [rec.authorLine, rec.years.slice().sort()[0], rec.journal].filter(Boolean).join(' · '),
        rec.doi ? el('span', {}, ' · ', el('span', { class: 'mono', text: rec.doi })) : null));
    } else {
      wrap.append(el('p', { class: 'src-title', text: ref.title || ref.body }));
    }
    const facts = el('ul', { class: 'facts' }, el('li', {}, 'Cited as ', el('b', { text: describeCite(link.cite) })));
    facts.append(el('li', {}, 'Source: ', word(a.verdict)));
    if (a.how) facts.append(el('li', { text: a.how }));
    for (const m of a.mismatches) facts.append(el('li', { class: 't-over', text: `${m.field}: cited ${m.cited}, record ${m.record}` }));
    for (const m of a.minor || []) facts.append(el('li', { title: m.note, text: `${m.field}: cited ${m.cited}, record ${m.record} (minor)` }));
    if (b) facts.append(el('li', { text: b.depth === 'abstract' ? 'Compared with the abstract' : b.depth === 'title' ? 'No abstract; title only' : 'No evidence text' }));
    if (b && s.links.length > 1) facts.append(el('li', {}, 'Claim: ', word(b.verdict)));
    wrap.append(facts);

    if (a.verdict === 'A3') {
      wrap.append(el('ul', { class: 'why' }, el('li', { text: a.reason }),
        a.closest ? el('li', { text: `Closest record: “${a.closest.title}”${a.closest.doi ? ' (' + a.closest.doi + ')' : ''}. Check whether this is the intended paper.` }) : null));
      wrap.append(needsBox('A source that can be found. If it is a report or a book, link to it directly.'));
      return wrap;
    }
    if (a.verdict === 'A5') {
      wrap.append(el('ul', { class: 'why' }, el('li', { text: a.reason })));
      wrap.append(needsBox('Check the report yourself, and give its link so readers can too.'));
      return wrap;
    }
    if (a.verdict === 'A4') {
      wrap.append(el('ul', { class: 'why' }, el('li', { text: 'This paper has been retracted, so it can’t serve as evidence. Citing it is fine only when the text is about the retraction itself.' })));
      wrap.append(needsBox('Evidence from a paper that hasn’t been retracted.'));
      return wrap;
    }
    if (!b) return wrap;

    const claimCues = b.shifts.map(x => x.claimCue);
    const srcCues = b.shifts.filter(x => b.best && x.sourceSentence === b.best.text).map(x => x.sourceCue);
    const srcPane = b.best && b.best.text
      ? pane('What the source says', el('p', { class: 'pane-text' }, marked(b.best.text, srcCues, 'cue-src')),
          `Abstract (via ${b.via || 'Europe PMC'}), ${b.best.label} of ${b.best.total}, quoted word for word`)
      : pane('What the source says', el('p', { class: 'pane-text pane-empty', text: b.depth === 'title' ? 'No abstract available.' : 'Nothing to compare.' }));
    wrap.append(el('div', { class: 'compare' },
      pane('The claim', el('p', { class: 'pane-text' }, marked(claimText, claimCues, 'cue-claim'))),
      srcPane));

    if (b.shifts.length) {
      wrap.append(el('ul', { class: 'shifts' }, b.shifts.map((x, k) => {
        const info = SHIFT[x.type];
        const pair = el('div', { class: 'shift-pair' });
        if (x.sourceCue) pair.append(el('span', { class: 'cue', text: x.sourceCue }));
        else pair.append(el('span', { class: 'cue-cap', text: 'the source is narrower' }));
        pair.append(el('span', { class: 'cue-arrow', 'aria-label': 'became' }));
        if (x.claimCue) pair.append(el('span', { class: 'cue to', text: x.claimCue }));
        const li = el('li', { class: 'shift' },
          el('div', { class: 'shift-head' }, el('span', { class: 'shift-name', text: info.name }), el('span', { class: 'shift-fallacy', text: info.fallacy })),
          pair);
        li.style.setProperty('--s', String(k));
        if (x.sourceSentence && (!b.best || x.sourceSentence !== b.best.text)) {
          li.append(el('p', { class: 'pane-foot' }, 'Source: “', marked(x.sourceSentence, [x.sourceCue], 'cue-src'), '”'));
        }
        return li;
      })));
    }

    const why = [...b.reasons, ...b.notes];
    if (b.verdict === 'B2' && b.figuresFound && b.figuresFound.length) {
      why.unshift(`The figure is right: ${b.figuresFound.map(n => figureIn(claimText, n)).join(', ')} is in the abstract. What overreaches is the wording around it.`);
    }
    if (b.verdict === 'B1') why.unshift(`Abstract ${b.best.label} states the same finding, with no change in strength detected.`);
    const gap = gapFlag(s, s.shown);
    if (gap) why.push(`“${gap}” presents this as settled, which the evidence doesn’t support.`);
    if (why.length) wrap.append(el('ul', { class: 'why' }, why.map(t => el('li', { text: t }))));
    if (b.needs) wrap.append(needsBox(b.needs));
    return wrap;
  }

  /* ---------- run */
  async function pool(items, n, fn) {
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) { const item = items[i++]; await fn(item); }
    }));
  }
  /** Pair each flagged sentence with its closest sentence in the last run. A different text is not a re-check. */
  function matchPrevious(before) {
    const fl = state.sentences.filter(s => s.kind === 'cited' || s.kind === 'C1' || s.kind === 'R');
    let matched = 0;
    for (const s of fl) {
      const t = new Set(tokens(stripCitations(s.text)));
      let best = null, bestSim = 0;
      for (const p of before.items) {
        const inter = [...t].filter(x => p.tok.has(x)).length;
        const sim = inter / Math.max(1, new Set([...t, ...p.tok]).size);
        if (sim > bestSim) { bestSim = sim; best = p; }
      }
      if (best && bestSim >= 0.5) { s.was = best.v; matched++; }
    }
    if (fl.length && matched >= Math.ceil(fl.length / 2)) state.prev = before;
    else fl.forEach(s => { s.was = null; });
  }

  /* ---------- the input folds away once a check runs, and comes back with "Edit text" */
  function setCollapsed(on) {
    const body = $('compose-body');
    body.classList.toggle('collapsed', on);
    $('compose-bar').hidden = !on;
    $('edit-text').setAttribute('aria-expanded', String(!on));
    if (on) {
      const n = splitSentences($('text').value).length;
      const r = parseReferences($('refs').value).length;
      $('bar-text').replaceChildren(el('b', { text: 'Your text' }), ` · ${n} sentence${n === 1 ? '' : 's'} · ${r} reference${r === 1 ? '' : 's'}`);
    }
  }
  function editText() {
    setCollapsed(false);
    $('compose').scrollIntoView({ behavior: calm() ? 'auto' : 'smooth', block: 'start' });
    setTimeout(() => $('text').focus({ preventScroll: true }), calm() ? 0 : 320);
  }
  /** "Re-check" appears in the report once the text differs from what was checked. */
  function syncRecheck() {
    const b = $('recheck');
    const changed = state.finished && ($('text').value !== state.text || $('refs').value !== state.refsText);
    if (changed && b.hidden) { b.hidden = false; b.classList.remove('nudge'); void b.offsetWidth; b.classList.add('nudge'); }
    if (!changed) b.hidden = true;
  }

  function showError(msg) { const e = $('input-error'); e.textContent = msg || ''; e.hidden = !msg; }

  async function run() {
    const text = $('text').value;
    showError('');
    if (!text.trim()) { setCollapsed(false); showError('Paste some text first, or try an example.'); return; }
    if (text.length > CONFIG.maxChars) { showError(`The text is ${text.length.toLocaleString('en-US')} characters. Shorten it to ${CONFIG.maxChars.toLocaleString('en-US')} or fewer.`); return; }
    const refs = parseReferences($('refs').value);
    if (refs.length > CONFIG.maxRefs) { showError(`Check up to ${CONFIG.maxRefs} references at a time.`); return; }

    if (window.eaCount) window.eaCount('check-run'); // a count only, never the text
    clearTimeout(ticking); ticking = null; queue.length = 0;
    // The last run, kept so a re-check can show what changed.
    const before = state.finished && flagged().length
      ? { items: flagged().map(s => ({ tok: new Set(tokens(stripCitations(s.text))), v: s.shown })), issues: flagged().filter(s => ISSUE(s.shown)).length }
      : null;
    Object.assign(state, { selected: null, total: refs.length, done: 0, finished: false, failed: 0, summaryKey: '', prev: null, saved: false, refsText: $('refs').value });
    $('delta').hidden = true;
    closeDetail(true);
    setCollapsed(true);
    const runBtn = $('run');
    runBtn.disabled = true;
    runBtn.classList.add('busy');
    $('detail').hidden = true;
    $('progress').classList.remove('done');
    const report = $('report');
    const firstTime = report.hidden;
    report.hidden = false;
    if (firstTime) { report.classList.remove('reveal'); void report.offsetWidth; report.classList.add('reveal'); }

    state.text = text;
    state.sentences = splitSentences(text).map(s => {
      const cites = findCitations(s.text);
      let kind = cites.length ? 'cited' : classifyUncited(s.text);
      const flags = reasoningFlags(s.text, cites.length > 0);
      if (flags.length && kind !== 'cited' && kind !== 'C1') kind = 'R';
      return { ...s, cites, kind, flags };
    });
    linkCitations(state.sentences, refs);
    if (before) matchPrevious(before);
    state.refs = refs;
    for (const r of refs) r.state = { pending: true };
    buildDoc(); renderRefs(); renderSummary(); setProgress();
    report.scrollIntoView({ behavior: calm() ? 'auto' : 'smooth', block: 'start' });
    refresh(); // uncited claims and unlinked citations can land right away

    const claimsFor = r => state.sentences.filter(s => s.links && s.links.some(l => l.ref === r));
    startTips();
    const checkRef = async r => {
      try {
        const a = await checkSource(r);
        r.state = { pending: true, a };
        renderRefs();
        if (a.rec && (a.verdict === 'A1' || a.verdict === 'A2')) {
          const ev = await getEvidence(a.rec);
          if (a.rec.retracted) a.verdict = 'A4';
          const judgements = new Map();
          for (const s of claimsFor(r)) { const jd = judge(s.text, ev); jd.via = ev.via || 'Europe PMC'; judgements.set(s, jd); }
          r.state = { a, ev, judgements };
        } else {
          r.state = { a, judgements: new Map() };
        }
      } catch (e) {
        state.failed++;
        r.state = { error: e.message || 'network error' };
      }
    };
    await pool(refs, CONFIG.concurrency, async r => {
      if (!state.finished) $('status').textContent = `Looking up ${refLabel(r)} · ${state.done} of ${state.total} sources done`;
      await checkRef(r);
      state.done++;
      setProgress(); renderRefs(); refresh();
    });
    // Databases often recover within seconds: try the failures once more, one at a time.
    const failedRefs = refs.filter(r => r.state && r.state.error);
    if (failedRefs.length) {
      $('status').textContent = `${failedRefs.length} source${failedRefs.length === 1 ? '' : 's'} didn’t respond. Trying again, one at a time…`;
      await new Promise(res => setTimeout(res, 2500));
      for (const r of failedRefs) {
        state.failed--;
        await checkRef(r);
        renderRefs(); refresh();
      }
    }
    state.finished = true;
    setProgress();
    refresh();
    maybeFinish();
  }

  /* ---------- export */
  function reportData() {
    return {
      tool: 'Epistemic Audit', version: '0.1', mode: 'local (rules only)', generatedAt: new Date().toISOString(),
      sentences: state.sentences.map(s => ({
        n: s.mark || null,
        text: s.text,
        verdict: s.verdict ? VERDICT[s.verdict].label : 'Not flagged',
        reasoning: (s.flags || []).map(f => ({ pattern: f.name, fallacy: f.fallacy, cue: f.cue, question: f.ask })),
        assertiveWithWeakSupport: Boolean(gapFlag(s, s.verdict)),
        sources: (s.links || []).map(l => {
          const st = l.ref && l.ref.state;
          const b = judgementOf(s, l);
          return {
            citation: describeCite(l.cite),
            reference: l.ref ? l.ref.body : null,
            source: st && st.a ? { verdict: VERDICT[st.a.verdict].label, match: st.a.how, doi: st.a.rec && st.a.rec.doi, mismatches: st.a.mismatches } : null,
            warrant: b ? {
              verdict: VERDICT[b.verdict].label, evidenceDepth: b.depth,
              sourceSentence: (b.best && b.best.text) || null,
              shifts: b.shifts.map(x => ({ type: SHIFT[x.type].name, fallacy: SHIFT[x.type].fallacy, source: x.sourceCue, claim: x.claimCue })),
              reasons: [...b.reasons, ...b.notes], toBeWarranted: b.needs || null,
            } : null,
          };
        }),
      })),
      references: state.refs.map(r => ({ n: r.n, reference: r.body, verdict: r.state && r.state.a ? VERDICT[r.state.a.verdict].label : 'Couldn’t check', doi: r.state && r.state.a && r.state.a.rec ? r.state.a.rec.doi : r.doi, error: (r.state && r.state.error) || undefined })),
    };
  }
  function download(name, type, content) {
    const url = URL.createObjectURL(new Blob([content], { type }));
    const a = el('a', { href: url, download: name });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function toMarkdown(d) {
    const L = ['# Epistemic Audit report', '', `Generated ${d.generatedAt} · v${d.version} · ${d.mode}`, '', '## Claims', ''];
    for (const s of d.sentences) {
      if (s.verdict === 'Not flagged') continue;
      L.push(`${s.n}. **${s.verdict}**${s.assertiveWithWeakSupport ? ' · assertive, weakly supported' : ''}: ${s.text}`);
      for (const f of s.reasoning) L.push(`   - Reasoning to check: ${f.pattern} (${f.fallacy}), "${f.cue}". ${f.question}`);
      for (const src of s.sources) {
        L.push(`   - ${src.citation}: ${src.source ? src.source.verdict : 'no reference entry'}${src.warrant ? `; claim ${src.warrant.verdict.toLowerCase()}` : ''}`);
        if (src.warrant && src.warrant.sourceSentence) L.push(`     - Source says: "${src.warrant.sourceSentence}"`);
        if (src.warrant) for (const sh of src.warrant.shifts) L.push(`     - ${sh.type} (${sh.fallacy}): ${sh.source || '(narrower)'} → ${sh.claim || ''}`);
        if (src.warrant && src.warrant.toBeWarranted) L.push(`     - What would warrant it: ${src.warrant.toBeWarranted}`);
      }
    }
    L.push('', '## References', '');
    for (const r of d.references) L.push(`- [${r.n}] **${r.verdict}**: ${r.reference}`);
    L.push('', '_Rule-based check against abstracts. A reviewing aid, not a final judgment._');
    return L.join('\n');
  }

  /* ---------- wiring */
  $('text').addEventListener('input', updateCounter);
  document.querySelectorAll('[data-example]').forEach(b => b.addEventListener('click', () => {
    if ($('run').disabled) return;
    const ex = EXAMPLES[b.dataset.example];
    if (window.eaCount) window.eaCount('example-' + b.dataset.example);
    $('text').value = ex.text;
    $('refs').value = ex.refs;
    for (const id of ['text', 'refs']) { const t = $(id); t.classList.remove('filled'); void t.offsetWidth; t.classList.add('filled'); }
    updateCounter();
    run();
  }));
  $('run').addEventListener('click', run);
  $('recheck').addEventListener('click', run);
  $('edit-text').addEventListener('click', () => ($('compose-body').classList.contains('collapsed') ? editText() : setCollapsed(true)));
  for (const id of ['text', 'refs']) $(id).addEventListener('input', syncRecheck);
  $('scrim').addEventListener('click', () => closeDetail());
  // a sheet can be pulled down to close it
  (() => {
    const box = $('detail');
    let y0 = null, dy = 0;
    box.addEventListener('touchstart', e => {
      if (!box.classList.contains('sheet') || box.scrollTop > 0 || e.target.closest('.sheet-grip')) { y0 = null; return; }
      y0 = e.touches[0].clientY; dy = 0; box.style.transition = 'none';
    }, { passive: true });
    box.addEventListener('touchmove', e => {
      if (y0 === null) return;
      dy = Math.max(0, e.touches[0].clientY - y0);
      box.style.transform = `translateY(${dy}px)`;
    }, { passive: true });
    box.addEventListener('touchend', () => {
      if (y0 === null) return;
      box.style.transition = '';
      y0 = null;
      if (dy > 90) closeDetail(); else box.style.transform = '';
    });
  })();
  $('history-list').addEventListener('click', e => {
    const b = e.target.closest('.history-item');
    if (!b || $('run').disabled) return;
    const h = readHistory()[+b.dataset.k];
    if (!h) return;
    $('text').value = h.text; $('refs').value = h.refs || '';
    updateCounter();
    run();
  });
  let clearArm = null;
  $('history-clear').addEventListener('click', e => {
    const b = e.currentTarget;
    if (!clearArm) { b.textContent = 'Clear all?'; clearArm = setTimeout(() => { b.textContent = 'Clear'; clearArm = null; }, 3000); return; }
    clearTimeout(clearArm); clearArm = null; b.textContent = 'Clear';
    try { localStorage.removeItem(HKEY); } catch (err) { /* nothing stored */ }
    renderHistory();
  });
  renderHistory();
  const idxOf = e => { const t = e.target.closest('[data-i]'); return t ? +t.dataset.i : null; };
  $('manuscript').addEventListener('click', e => {
    const t = e.target.closest('.s.v, .note-btn');
    if (t) openDetail(+t.dataset.i);
  });
  $('manuscript').addEventListener('mouseover', e => { const i = idxOf(e); if (i !== null) setHover(i, true); });
  $('manuscript').addEventListener('mouseout', e => { const i = idxOf(e); if (i !== null) setHover(i, false); });
  $('doc').addEventListener('keydown', e => {
    const s = e.target.closest('.s.v');
    if (s && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openDetail(+s.dataset.i); }
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('detail').hidden) closeDetail(); });
  $('dl-json').addEventListener('click', () => download('epistemic-audit.json', 'application/json', JSON.stringify(reportData(), null, 2)));
  $('dl-md').addEventListener('click', () => download('epistemic-audit.md', 'text/markdown', toMarkdown(reportData())));
  let rz;
  addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(layoutNotes, 80); });
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(layoutNotes);
  updateCounter();
}

if (typeof module !== 'undefined') {
  module.exports = { strength, rewriteClaim, fmtNum, figureIn, looksGrey, reasoningFlags, splitSentences, findCitations, stripCitations, parseReferences, linkCitations, tokens, numbersIn, titleSim, cleanAbstract, judge, classifyUncited, fromCrossref, fromEPMC, checkSource, getEvidence, EXAMPLES, CONFIG };
}
