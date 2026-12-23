const CATEGORIES = ["Merged", "Professional Friend", "Friend", "Close Friend", "Family", "Relative", "Other"];
const THEME_KEY = "catcontact_theme_v6";
const COL_KEY = "catcontact_cols_v6";
const SESSION_CACHE_KEY = "catcontact_session_cache_v6";
const CONSENT_SESSION_KEY = "catcontact_consent_v6";
const DECLINED_SESSION_KEY = "catcontact_declined_v6";
const DEFAULT_GOOGLE_CLIENT_ID = "936661442646-gfmrj3tk35sfel72ejukj4vd9f08p6cp.apps.googleusercontent.com";
const CAP_LIMIT = 20;

const FREE_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "yahoo.in", "outlook.com",
  "hotmail.com", "live.com", "icloud.com", "rediffmail.com", "proton.me", "protonmail.com",
]);
const ORG_ABBR_RE = /\b(pvt|ltd|llp|llc|inc|corp|co|gmbh|plc|ag|sa|org|ngo|bank|univ|university|college|institute|hospital|clinic|placements|consultancy|consulting|solutions|systems|enterprises|industries|associates|agency|studio|services|logistics|exports|imports|helpline|support|desk|care)\b/i;
const ROLE_PREFIX_RE = /^(hr|admin|accounts|billing|finance|sales|marketing|support|help|info|careers|jobs|procurement|tenders|customs|legal|compliance)[._-]?/i;
const TOLL_FREE_RE = /^(1800|1860|0800|800|888|877|866|855|844|833)\d*/;

const cacheState = {
  contacts: [],
  mergeAudit: [],
  lastUpdated: "",
  sources: { vcf: 0, sheets: 0, json: 0, sqlite: 0, gmail: 0 },
};

const columnFilters = {
  fullName: "", phones: "", emails: "", organization: "",
  source: "", originalCategory: "", suggestedCategory: "",
  suggestionReason: "", notes: "",
};

let capAfter20 = true;
let showArchived = false;
let currentPage = 0;
let renderToken = 0;
let sqlJsPromise = null;
let tokenClient = null;
let passphraseResolver = null;
const selectedIds = new Set();

const $ = (id) => document.getElementById(id);

function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add("hidden"), 4000);
}

function esc(v = "") {
  return String(v).replace(/[&<>"']/g, (m) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[m]));
}

function setTheme(mode) {
  document.body.setAttribute("data-theme", mode);
  $("themeSelect").value = mode;
  localStorage.setItem(THEME_KEY, mode);
}

function isConsented() {
  return Boolean($("consentCheckbox")?.checked);
}

function syncConsentGate() {
  const ok = isConsented();
  if ($("connectGoogleBtn")) $("connectGoogleBtn").disabled = !ok;
  if ($("vcfFileInput")) $("vcfFileInput").disabled = !ok;
  if ($("importEncryptedInput")) $("importEncryptedInput").disabled = !ok;
  if ($("dropZone")) $("dropZone").classList.toggle("is-consent-locked", !ok);
  if ($("unlockVaultLabel")) $("unlockVaultLabel").classList.toggle("is-consent-locked", !ok);
  if ($("exportEncryptedBtn")) $("exportEncryptedBtn").disabled = !ok || cacheState.contacts.length === 0;
  if ($("exportXlsxBtn")) $("exportXlsxBtn").disabled = !ok || cacheState.contacts.length === 0;
}

function applyConsentState(accepted, showModalIfFalse = false) {
  if ($("consentCheckbox")) $("consentCheckbox").checked = accepted;
  if ($("modalConsentCheckbox")) $("modalConsentCheckbox").checked = accepted;
  if ($("consentAcceptBtn")) $("consentAcceptBtn").disabled = !accepted;
  try {
    if (accepted) {
      sessionStorage.setItem(CONSENT_SESSION_KEY, "1");
      sessionStorage.removeItem(DECLINED_SESSION_KEY);
    } else {
      sessionStorage.removeItem(CONSENT_SESSION_KEY);
    }
  } catch (_) {}
  syncConsentGate();
  if ($("consentModal")) {
    $("consentModal").classList.toggle("hidden", accepted || !showModalIfFalse);
  }
}

function lockAppCompletely() {
  cacheState.contacts = [];
  cacheState.mergeAudit = [];
  cacheState.sources = { vcf: 0, sheets: 0, json: 0, sqlite: 0, gmail: 0 };
  selectedIds.clear();
  try {
    sessionStorage.removeItem(SESSION_CACHE_KEY);
    sessionStorage.removeItem(CONSENT_SESSION_KEY);
    sessionStorage.setItem(DECLINED_SESSION_KEY, "1");
  } catch (_) {}

  applyConsentState(false, false);
  $("consentModal")?.classList.add("hidden");
  $("declinedLockScreen")?.classList.remove("hidden");
  document.querySelector("main.shell")?.classList.add("hidden");
  document.querySelector("header.topbar")?.classList.add("hidden");
  syncSessionCache();
  render();

  try { window.open("", "_self"); window.close(); } catch (_) {}
  try { window.close(); } catch (_) {}
}

function restoreConsentModalFromDeclined() {
  try { sessionStorage.removeItem(DECLINED_SESSION_KEY); } catch (_) {}
  $("declinedLockScreen")?.classList.add("hidden");
  document.querySelector("main.shell")?.classList.remove("hidden");
  document.querySelector("header.topbar")?.classList.remove("hidden");
  applyConsentState(false, true);
}

function requireConsent() {
  if (!isConsented()) {
    $("consentModal")?.classList.remove("hidden");
    toast("Accept Privacy Policy & Terms first to proceed.");
    return false;
  }
  return true;
}

function syncSessionCache() {
  cacheState.lastUpdated = new Date().toLocaleTimeString();
  try {
    if (cacheState.contacts.length <= 2500) {
      sessionStorage.setItem(SESSION_CACHE_KEY, JSON.stringify({
        contacts: cacheState.contacts,
        mergeAudit: cacheState.mergeAudit,
        sources: cacheState.sources,
        lastUpdated: cacheState.lastUpdated,
      }));
    }
  } catch (_) {}
  $("cacheStatusLabel").textContent = cacheState.contacts.length
    ? `Cache: ${cacheState.contacts.length} rows (${cacheState.lastUpdated})`
    : "Cache: Empty";
}

function isValidEmail(s) { return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(s || "").trim()); }
function cleanPhone(s) { return String(s || "").replace(/[^0-9+]/g, "").replace(/(?!^)\+/g, ""); }
function phoneTail10(p) { const d = String(p || "").replace(/\D/g, ""); return d.length >= 10 ? d.slice(-10) : ""; }
function normalizeLookupToken(val = "") { return String(val || "").toLowerCase().replace(/[^a-z0-9@.+]/g, ""); }
function unfoldVcf(raw) { return raw.replace(/\r\n/g, "\n").replace(/\n[ \t]/g, ""); }
function unescapeVcf(val = "") { return val.replace(/\\n/gi, " ").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\").trim(); }

function analyzeContactSignals(rec) {
  const name = String(rec.fullName || "").trim();
  const org = String(rec.organization || "").trim();
  const notes = String(rec.notes || "").trim();
  const labels = Array.isArray(rec.labels) ? rec.labels : [];
  const phones = Array.isArray(rec.phones) ? rec.phones : [];
  const emails = Array.isArray(rec.emails) ? rec.emails : [];
  const reasons = [];
  const score = { "Professional Friend": 0, Friend: 0, "Close Friend": 0, Family: 0, Relative: 0, Other: 0 };
  const blob = [name, org, notes, ...labels].join(" ").toLowerCase();

  if (/\b(mom|mother|dad|father|wife|husband|spouse|son|daughter|brother|sister|aai|baba|family)\b/i.test(blob)) { score.Family += 5; reasons.push("family"); }
  if (/\b(uncle|aunt|cousin|nephew|niece|mama|kaka|mavshi|atya|relative)\b/i.test(blob)) { score.Relative += 5; reasons.push("relative"); }
  if (/\b(bestie|close friend|inner circle|bro)\b/i.test(blob)) { score["Close Friend"] += 4; reasons.push("close-friend"); }
  if (/\b(friend|buddy|college|school|batchmate)\b/i.test(blob)) { score.Friend += 3; reasons.push("friend"); }
  if (ORG_ABBR_RE.test(name) || ORG_ABBR_RE.test(org)) { score["Professional Friend"] += 4; reasons.push("org-abbr"); }
  if (/\b(founder|ceo|cto|cfo|director|manager|vp|head|lead|engineer|consultant|advocate|ca|doctor|dr\.?|broker|cha)\b/i.test(blob)) { score["Professional Friend"] += 2; reasons.push("role"); }

  for (const em of emails) {
    const [local, domain] = String(em).toLowerCase().split("@");
    if (!domain) continue;
    if (ROLE_PREFIX_RE.test(local || "")) { score["Professional Friend"] += 3; reasons.push(`dept:${local}`); }
    if (!FREE_DOMAINS.has(domain) && /\.[a-z]{2,}$/i.test(domain)) {
      const isInst = /\.(gov|edu|ac)(\.[a-z]{2})?$/i.test(domain);
      score["Professional Friend"] += isInst ? 4 : 3;
      reasons.push(isInst ? `inst:${domain}` : `org:${domain}`);
    } else if (FREE_DOMAINS.has(domain) && score["Professional Friend"] === 0 && score.Family === 0 && score.Relative === 0) {
      score.Friend += 1;
      reasons.push(`mail:${domain}`);
    }
  }

  for (const ph of phones) {
    const digits = String(ph).replace(/\D/g, "");
    const localDigits = digits.startsWith("91") && digits.length === 12 ? digits.slice(2) : digits;
    if (TOLL_FREE_RE.test(digits) || TOLL_FREE_RE.test(localDigits)) { score["Professional Friend"] += 4; reasons.push(`svc:${digits.slice(0, 4)}`); }
    else if (/^(\d)\1{6,}$/.test(digits)) { score.Other += 2; reasons.push("placeholder"); }
  }

  const best = Object.entries(score).sort((a, b) => b[1] - a[1])[0];
  const suggestedCategory = best && best[1] > 0 ? best[0] : "Other";
  const confidence = best && best[1] >= 4 ? "High" : best && best[1] >= 2 ? "Medium" : "Low";
  return { suggestedCategory, confidence, suggestionReason: reasons.length ? `${confidence}: ${reasons.slice(0, 2).join(", ")}` : "Low: no signal" };
}

function hydrateContact(rec) {
  const originalCategory = CATEGORIES.includes(rec.originalCategory) ? rec.originalCategory : (CATEGORIES.includes(rec.category) ? rec.category : "Other");
  const sig = analyzeContactSignals(rec);
  return { ...rec, recordStatus: rec.recordStatus || "Active", mergedIntoId: rec.mergedIntoId || "", sourceIds: Array.isArray(rec.sourceIds) ? rec.sourceIds : [], originalCategory, suggestedCategory: sig.suggestedCategory, suggestionReason: sig.suggestionReason, confidence: rec.confidence === "Manual" ? "Manual" : sig.confidence, category: originalCategory };
}

function recomputeAllSuggestions() {
  cacheState.contacts = cacheState.contacts.map((c) => hydrateContact(c));
  syncSessionCache();
}

function parseVcfContacts(rawText, sourceName) {
  const cards = unfoldVcf(rawText).split(/BEGIN:VCARD/i).slice(1);
  const out = [];
  for (const card of cards) {
    let fullName = "", org = "", notes = "";
    const phones = new Set(), emails = new Set();
    for (const line of card.split("\n")) {
      const idx = line.indexOf(":");
      if (idx === -1) continue;
      const prop = line.slice(0, idx).toUpperCase(), val = unescapeVcf(line.slice(idx + 1));
      if (!val) continue;
      if (prop.startsWith("FN") && !fullName) fullName = val;
      else if (prop.startsWith("ORG")) org = val.replace(/;+/g, " • ");
      else if (prop.startsWith("NOTE")) notes = val;
      else if (prop.startsWith("TEL")) { const p = cleanPhone(val); if (p.length >= 6) phones.add(p); }
      else if (prop.startsWith("EMAIL")) { const em = val.toLowerCase(); if (isValidEmail(em)) emails.add(em); }
    }
    if (!fullName && !phones.size && !emails.size) continue;
    out.push(hydrateContact({ id: crypto.randomUUID(), fullName: fullName || [...emails][0] || [...phones][0], phones: [...phones], emails: [...emails], organization: org, source: `VCF: ${sourceName}`, labels: [], notes, originalCategory: "Other", confidence: "Low" }));
  }
  return out;
}

function mapGenericObjectToContact(obj, sourceLabel) {
  const entries = Object.entries(obj || {});
  const pick = (patterns) => { for (const [k, v] of entries) { if (v != null && String(v).trim() !== "" && patterns.some((re) => re.test(k))) return String(v).trim(); } return ""; };
  let fullName = pick([/^(full.?name|display.?name|name|contact.?name|fn)$/i, /name/i]);
  if (!fullName) fullName = [pick([/^first.?name|given/i]), pick([/^last.?name|family|surname/i])].filter(Boolean).join(" ").trim();
  const phones = [...new Set(pick([/phone|mobile|tel|cell|whatsapp|number/i]).split(/[|,;\/]+/).map(cleanPhone).filter((p) => p.length >= 6))];
  const emails = [...new Set(pick([/e-?mail|mail/i]).split(/[|,;\s]+/).map((e) => e.trim().toLowerCase()).filter(isValidEmail))];
  const org = pick([/org|company|firm|business|employer|title|role|designation/i]);
  const notes = pick([/note|remark|comment|bio|desc/i]);
  const origCat = pick([/category|group|label|type|relation/i]);
  if (!fullName && !phones.length && !emails.length) return null;
  return hydrateContact({ id: crypto.randomUUID(), fullName: fullName || emails[0] || phones[0], phones, emails, organization: org, source: sourceLabel, labels: [], notes, originalCategory: CATEGORIES.includes(origCat) ? origCat : "Other", confidence: CATEGORIES.includes(origCat) ? "Manual" : "Low" });
}

async function parseSpreadsheetFile(file) {
  const wb = XLSX.read(await file.arrayBuffer(), { type: "array" });
  const out = [];
  for (const s of wb.SheetNames) for (const row of XLSX.utils.sheet_to_json(wb.Sheets[s], { defval: "" })) { const r = mapGenericObjectToContact(row, `Sheet: ${file.name} (${s})`); if (r) out.push(r); }
  return out;
}

function getSqlJs() {
  if (!sqlJsPromise) { if (typeof window.initSqlJs !== "function") throw new Error("SQLite reader loading."); sqlJsPromise = window.initSqlJs({ locateFile: (f) => `https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.10.3/${f}` }); }
  return sqlJsPromise;
}

async function parseSqliteDbFile(file) {
  const SQL = await getSqlJs();
  const db = new SQL.Database(new Uint8Array(await file.arrayBuffer()));
  const out = [];
  try {
    const tblRes = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'");
    for (const [tbl] of (tblRes[0]?.values || [])) {
      const res = db.exec(`SELECT * FROM "${String(tbl).replace(/"/g, '""')}" LIMIT 5000`);
      if (!res.length) continue;
      const { columns, values } = res[0];
      if (!columns.some((c) => /name|phone|mobile|tel|mail|contact|org|company/i.test(c))) continue;
      for (const vals of values) { const r = mapGenericObjectToContact(Object.fromEntries(columns.map((c, i) => [c, vals[i]])), `SQLite: ${file.name} (${tbl})`); if (r) out.push(r); }
    }
  } finally { db.close(); }
  return out;
}

async function parseJsonFile(file) {
  const data = JSON.parse(await file.text());
  const arr = Array.isArray(data) ? data : (data.contacts || data.connections || data.data || [data]);
  return arr.map((item) => mapGenericObjectToContact(item, `JSON: ${file.name}`)).filter(Boolean);
}

function connectGmailOAuth() {
  if (!requireConsent()) return;
  if (!window.google?.accounts?.oauth2) return toast("Google Identity script still loading.");
  const hint = ($("googleEmailInput")?.value || "").trim().toLowerCase();
  tokenClient = window.google.accounts.oauth2.initTokenClient({
    client_id: DEFAULT_GOOGLE_CLIENT_ID,
    scope: "https://www.googleapis.com/auth/contacts.readonly",
    callback: async (resp) => {
      if (resp.error) return toast(resp.error === "access_denied" ? "Gmail OAuth blocked (403): add tester or use file import." : `Gmail OAuth error: ${resp.error}`);
      const groups = new Map();
      try { const gr = await fetch("https://people.googleapis.com/v1/contactGroups", { headers: { Authorization: `Bearer ${resp.access_token}` } }); if (gr.ok) for (const g of ((await gr.json()).contactGroups || [])) groups.set(g.resourceName, g.formattedName || g.name || ""); } catch (_) {}
      const r = await fetch("https://people.googleapis.com/v1/people/me/connections?personFields=names,phoneNumbers,emailAddresses,organizations,biographies,memberships&pageSize=200", { headers: { Authorization: `Bearer ${resp.access_token}` } });
      if (!r.ok) return toast("People API fetch failed.");
      const data = await r.json();
      const mapped = (data.connections || []).map((p) => hydrateContact({ id: crypto.randomUUID(), fullName: p.names?.[0]?.displayName || "Unnamed", phones: (p.phoneNumbers || []).map((x) => cleanPhone(x.value)).filter((x) => x.length >= 6), emails: (p.emailAddresses || []).map((x) => String(x.value || "").toLowerCase()).filter(isValidEmail), organization: [p.organizations?.[0]?.name, p.organizations?.[0]?.title].filter(Boolean).join(" • "), source: "Gmail OAuth", labels: (p.memberships || []).map((m) => groups.get(m.contactGroupMembership?.contactGroupResourceName)).filter(Boolean), notes: p.biographies?.[0]?.value || "", originalCategory: "Other", confidence: "Low" }));
      cacheState.contacts = [...cacheState.contacts, ...mapped];
      cacheState.sources.gmail += mapped.length;
      recomputeAllSuggestions(); render(); toast(`Fetched & cached ${mapped.length} Gmail contacts.`);
    },
  });
  tokenClient.requestAccessToken(hint ? { prompt: "select_account", login_hint: hint } : { prompt: "select_account" });
}

function findDuplicateClusters() {
  const active = cacheState.contacts.filter((c) => c.recordStatus !== "Archived");
  const parent = new Map(active.map((c) => [c.id, c.id]));
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); };
  const keyToId = new Map();
  for (const c of active) for (const k of [...c.emails.map((e) => `em:${e.toLowerCase()}`), ...c.phones.map(phoneTail10).filter(Boolean).map((t) => `ph:${t}`)]) { if (keyToId.has(k)) union(keyToId.get(k), c.id); else keyToId.set(k, c.id); }
  const groups = new Map();
  for (const c of active) { const r = find(c.id); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(c); }
  return [...groups.values()].filter((g) => g.length > 1);
}

function mergeClusterNonDestructive(clusterIds) {
  const idSet = new Set(clusterIds);
  const sources = cacheState.contacts.filter((c) => idSet.has(c.id) && c.recordStatus !== "Archived");
  if (sources.length < 2) return;
  const mergedId = `mrg_${crypto.randomUUID().slice(0, 8)}`;
  const primary = [...sources].sort((a, b) => (b.fullName || "").length - (a.fullName || "").length)[0];
  cacheState.contacts = cacheState.contacts.map((c) => (idSet.has(c.id) ? { ...c, recordStatus: "Archived", mergedIntoId: mergedId } : c));
  cacheState.contacts.unshift(hydrateContact({ id: mergedId, fullName: primary.fullName, phones: [...new Set(sources.flatMap((s) => s.phones))], emails: [...new Set(sources.flatMap((s) => s.emails))], organization: [...new Set(sources.map((s) => s.organization).filter(Boolean))].join(" • "), source: `Merged (${sources.length} originals)`, labels: [...new Set(sources.flatMap((s) => s.labels || []))], notes: [...new Set(sources.map((s) => s.notes).filter(Boolean))].join(" | "), originalCategory: "Merged", confidence: "Manual", recordStatus: "Merged", sourceIds: sources.map((s) => s.id) }));
  cacheState.mergeAudit.push({ mergedId, mergedAt: new Date().toISOString(), sourceIds: sources.map((s) => s.id), sourceNames: sources.map((s) => s.fullName) });
  recomputeAllSuggestions(); render(); openMergeModal(); toast(`Created Merged record (${sources.length} originals preserved).`);
}

function openMergeModal() {
  const clusters = findDuplicateClusters();
  $("mergeClustersList").innerHTML = clusters.length ? clusters.map((g, i) => `<div class="cluster-item"><div class="modal-head"><strong>Cluster #${i + 1} (${g.length})</strong><button type="button" class="btn btn-primary btn-sm do-merge-btn" data-ids="${esc(g.map((x) => x.id).join(","))}">Merge (Keep Originals)</button></div><div class="cluster-sources">${g.map((c) => `<div>• <strong>${esc(c.fullName)}</strong> — ${esc(c.phones.join(", ") || "—")} — ${esc(c.emails.join(", ") || "—")}</div>`).join("")}</div></div>`).join("") : `<p class="muted">No duplicate clusters detected.</p>`;
  $("mergeModal").classList.remove("hidden");
}

function getVisibleContacts() {
  return cacheState.contacts.filter((c) => {
    if (!showArchived && c.recordStatus === "Archived") return false;
    for (const [col, qRaw] of Object.entries(columnFilters)) {
      const q = qRaw.trim().toLowerCase(); if (!q) continue;
      const val = col === "phones" ? c.phones.join(" ") : col === "emails" ? c.emails.join(" ") : String(c[col] || "");
      if (col === "originalCategory" || col === "suggestedCategory") { if (val !== qRaw) return false; }
      else if (!val.toLowerCase().includes(q)) return false;
    }
    return true;
  });
}

function updateKpisAndAnalytics() {
  const pool = cacheState.contacts.filter((c) => c.recordStatus !== "Archived");
  const total = pool.length;
  $("kpiTotal").textContent = total.toLocaleString();
  $("kpiMerged").textContent = pool.filter((c) => c.originalCategory === "Merged").length.toLocaleString();
  $("kpiPro").textContent = pool.filter((c) => (c.suggestedCategory || c.originalCategory) === "Professional Friend").length.toLocaleString();
  const scoreSum = pool.reduce((acc, c) => acc + (c.fullName ? 25 : 0) + (c.phones.length ? 30 : 0) + (c.emails.length ? 25 : 0) + (c.organization ? 20 : 0), 0);
  $("kpiCompleteness").textContent = total ? `${Math.round(scoreSum / total)}%` : "0%";
  $("chartTotalHint").textContent = `${total.toLocaleString()} active`;
  const src = cacheState.sources;
  $("sourceMixHint").textContent = `VCF ${src.vcf} • Gmail ${src.gmail} • Sheet ${src.sheets}`;

  const counts = Object.fromEntries(CATEGORIES.map((k) => [k, 0]));
  const conf = { High: 0, Medium: 0, Manual: 0, Low: 0 };
  let corp = 0, free = 0, withPhone = 0;
  for (const c of pool) {
    const k = c.originalCategory === "Merged" ? "Merged" : (c.suggestedCategory || "Other");
    counts[k] = (counts[k] || 0) + 1; conf[c.confidence] = (conf[c.confidence] || 0) + 1;
    if (c.phones.length) withPhone += 1;
    for (const em of c.emails) { const dom = em.split("@")[1] || ""; if (FREE_DOMAINS.has(dom)) free += 1; else if (dom) corp += 1; }
  }
  const maxCat = Math.max(1, ...Object.values(counts));
  $("categoryBars").innerHTML = CATEGORIES.map((cat) => `<div class="bar-row"><span>${esc(cat)}</span><div class="bar-track"><div class="bar-fill" style="width:${Math.round(((counts[cat] || 0) / maxCat) * 100)}%"></div></div><strong>${counts[cat] || 0}</strong></div>`).join("");
  const maxDom = Math.max(1, corp, free, withPhone);
  $("domainBars").innerHTML = [["Corporate Email", corp], ["Free Email", free], ["Has Phone", withPhone]].map(([l, v]) => `<div class="bar-row"><span>${l}</span><div class="bar-track"><div class="bar-fill" style="width:${Math.round((v / maxDom) * 100)}%"></div></div><strong>${v}</strong></div>`).join("");

  const colors = { High: "#10b981", Medium: "#f59e0b", Manual: "#0284c7", Low: "#94a3b8" };
  const circ = 2 * Math.PI * 44; let offset = 0;
  const arcs = total > 0 ? Object.entries(conf).filter(([, v]) => v > 0).map(([k, v]) => { const len = (v / total) * circ; const el = `<circle cx="70" cy="70" r="44" fill="none" stroke="${colors[k]}" stroke-width="16" stroke-dasharray="${len} ${circ}" stroke-dashoffset="${-offset}" transform="rotate(-90 70 70)" />`; offset += len; return el; }).join("") : `<circle cx="70" cy="70" r="44" fill="none" stroke="#94a3b8" stroke-width="16" />`;
  $("confidenceDonut").innerHTML = `${arcs}<text x="70" y="74" text-anchor="middle" fill="currentColor" font-size="16" font-weight="800">${total}</text>`;
  $("confidenceLegend").innerHTML = Object.entries(conf).map(([k, v]) => `<div class="legend-item"><span class="legend-dot" style="background:${colors[k]}"></span><span>${k}: <strong>${v}</strong></span></div>`).join("");
}

function buildRowHtml(c, idx) {
  const archived = c.recordStatus === "Archived";
  return `<tr data-id="${esc(c.id)}" class="${archived ? "is-archived" : ""}"><td><input type="checkbox" class="row-cb" ${selectedIds.has(c.id) ? "checked" : ""} aria-label="Select ${esc(c.fullName)}" /></td><td>${idx + 1}</td><td contenteditable="true" data-field="fullName">${esc(c.fullName)}</td><td contenteditable="true" data-field="phones">${esc(c.phones.join(" | "))}</td><td contenteditable="true" data-field="emails">${esc(c.emails.join(" | "))}</td><td contenteditable="true" data-field="organization">${esc(c.organization)}</td><td>${esc(c.source)}${archived ? " [Archived]" : ""}</td><td><select class="row-select">${CATEGORIES.map((opt) => `<option value="${opt}" ${c.originalCategory === opt ? "selected" : ""}>${opt}</option>`).join("")}</select></td><td><div class="suggest-wrap"><span class="suggest-tag">${esc(c.suggestedCategory || "Other")}</span><button type="button" class="btn btn-ghost btn-sm accept-one-btn" data-id="${esc(c.id)}">Use</button></div></td><td class="reason-text">${esc(c.suggestionReason || "")}</td><td contenteditable="true" data-field="notes">${esc(c.notes)}</td></tr>`;
}

function render() {
  const token = ++renderToken;
  const filtered = getVisibleContacts();
  const clusters = findDuplicateClusters();
  updateKpisAndAnalytics();
  syncConsentGate();
  $("clusterCountBadge").textContent = String(clusters.length);
  $("openMergeModalBtn").disabled = clusters.length === 0;

  const totalPages = Math.max(1, Math.ceil(filtered.length / CAP_LIMIT));
  if (currentPage >= totalPages) currentPage = totalPages - 1;
  if (currentPage < 0) currentPage = 0;

  const shouldCap = capAfter20 && filtered.length > CAP_LIMIT;
  $("tableScrollBox").classList.toggle("is-capped", shouldCap);
  $("tableScrollBox").classList.toggle("is-expanded", !shouldCap);
  $("toggleScrollLimitBtn").textContent = capAfter20 ? `Window: ${CAP_LIMIT}` : "Window: All";
  $("prevPageBtn").disabled = !shouldCap || currentPage <= 0;
  $("nextPageBtn").disabled = !shouldCap || currentPage >= totalPages - 1;
  $("pageIndicator").textContent = `${currentPage + 1} / ${totalPages}`;
  $("visibleCountLabel").textContent = `${filtered.length} rows`;

  const slice = shouldCap ? filtered.slice(currentPage * CAP_LIMIT, (currentPage + 1) * CAP_LIMIT) : filtered;
  const visibleSelected = slice.filter((c) => selectedIds.has(c.id)).length;
  $("selectedCountLabel").textContent = String(selectedIds.size);
  $("applyBulkSelectedBtn").disabled = selectedIds.size === 0;
  $("selectAllVisibleCb").checked = slice.length > 0 && visibleSelected === slice.length;

  const tbody = $("contactsBody");
  if (!filtered.length) { tbody.innerHTML = `<tr><td colspan="11" class="empty">Accept consent above, then upload a contact file or connect Gmail OAuth.</td></tr>`; return; }
  if (shouldCap || slice.length <= 250) { const base = shouldCap ? currentPage * CAP_LIMIT : 0; tbody.innerHTML = slice.map((c, i) => buildRowHtml(c, base + i)).join(""); return; }

  tbody.innerHTML = ""; let i = 0;
  const pump = () => { if (token !== renderToken) return; const chunk = slice.slice(i, i + 250); if (!chunk.length) return; tbody.insertAdjacentHTML("beforeend", chunk.map((c, off) => buildRowHtml(c, i + off)).join("")); i += 250; if (i < slice.length) requestAnimationFrame(pump); };
  requestAnimationFrame(pump);
}

function initColumnResizers() {
  const cols = [...document.querySelectorAll("#contactsTable colgroup col")];
  const defaults = cols.map((col) => parseInt(col.style.width, 10) || 150);
  const saved = JSON.parse(localStorage.getItem(COL_KEY) || "null");
  if (Array.isArray(saved) && saved.length === cols.length) cols.forEach((c, i) => { c.style.width = `${saved[i]}px`; });
  document.querySelectorAll("#contactsTable thead th .col-resizer").forEach((handle, idx) => {
    handle.addEventListener("mousedown", (e) => {
      e.preventDefault(); const startX = e.clientX, startW = cols[idx].getBoundingClientRect().width; handle.classList.add("is-active");
      const onMove = (ev) => { cols[idx].style.width = `${Math.max(46, Math.round(startW + (ev.clientX - startX)))}px`; };
      const onUp = () => { handle.classList.remove("is-active"); document.removeEventListener("mousemove", onMove); document.removeEventListener("mouseup", onUp); localStorage.setItem(COL_KEY, JSON.stringify(cols.map((c) => Math.round(c.getBoundingClientRect().width)))); };
      document.addEventListener("mousemove", onMove); document.addEventListener("mouseup", onUp);
    });
  });
  $("resetColumnsBtn").addEventListener("click", () => { cols.forEach((c, i) => { c.style.width = `${defaults[i]}px`; }); localStorage.removeItem(COL_KEY); toast("Reset columns to default widths."); });
}

function applyBulkCategory(cat, matcher) {
  let updated = 0;
  cacheState.contacts = cacheState.contacts.map((c) => (matcher(c) ? (updated += 1, { ...c, originalCategory: cat, category: cat, confidence: "Manual" }) : c));
  syncSessionCache(); render(); toast(`Updated ${updated} contact(s) to "${cat}".`);
}

function exportToExcel() {
  if (!cacheState.contacts.length || !window.XLSX || !requireConsent()) return;
  const active = cacheState.contacts.filter((c) => c.recordStatus !== "Archived");
  const archived = cacheState.contacts.filter((c) => c.recordStatus === "Archived");
  const mapRows = (list) => list.map((c, i) => ({ "#": i + 1, ID: c.id, Status: c.recordStatus, "Merged Into": c.mergedIntoId || "", "Full Name": c.fullName, Phones: c.phones.join(" | "), Emails: c.emails.join(" | "), Organization: c.organization, Source: c.source, "Original Category": c.originalCategory, "Suggested Category": c.suggestedCategory, "Signal / Reason": c.suggestionReason, Notes: c.notes }));
  const catCounts = Object.fromEntries(CATEGORIES.map((k) => [k, 0]));
  for (const c of active) catCounts[c.originalCategory] = (catCounts[c.originalCategory] || 0) + 1;
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(mapRows(active)), "Contacts");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(cacheState.mergeAudit), "Merged_Audit");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(mapRows(archived)), "Archived_Sources");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(CATEGORIES.map((Category) => ({ Category, Count: catCounts[Category] || 0 }))), "Summary");
  XLSX.writeFile(wb, `contacts-intelligence-${new Date().toISOString().slice(0, 10)}.xlsx`);
  toast("Exported Excel workbook (.xlsx).");
}

async function handleFiles(fileList) {
  if (!requireConsent()) return;
  const parsed = [], skipped = [];
  for (const f of fileList) {
    const ext = (f.name.split(".").pop() || "").toLowerCase();
    try {
      if (ext === "vcf" || ext === "vcard" || /vcard/i.test(f.type)) { const rows = parseVcfContacts(await f.text(), f.name); parsed.push(...rows); cacheState.sources.vcf += rows.length; }
      else if (["csv", "tsv", "txt", "xlsx", "xls", "ods"].includes(ext)) { const rows = await parseSpreadsheetFile(f); parsed.push(...rows); cacheState.sources.sheets += rows.length; }
      else if (ext === "json") { const rows = await parseJsonFile(f); parsed.push(...rows); cacheState.sources.json += rows.length; }
      else if (["db", "sqlite", "sqlite3"].includes(ext)) { const rows = await parseSqliteDbFile(f); parsed.push(...rows); cacheState.sources.sqlite += rows.length; }
      else if (ext === "mdb" || ext === "accdb") skipped.push(`${f.name} (export to .xlsx/.csv first)`);
      else skipped.push(`${f.name} (unsupported)`);
    } catch (err) { skipped.push(`${f.name} (${err.message || "error"})`); }
  }
  if (parsed.length) { cacheState.contacts = [...cacheState.contacts, ...parsed]; recomputeAllSuggestions(); render(); toast(`Cached & categorized ${parsed.length} contact(s).${skipped.length ? ` Skipped: ${skipped.join("; ")}` : ""}`); }
  else toast(skipped.length ? `Skipped: ${skipped.join("; ")}` : "No valid contacts found.");
}

async function deriveAesKey(passphrase, salt, usage) {
  const baseKey = await crypto.subtle.importKey("raw", new TextEncoder().encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations: 250000, hash: "SHA-256" }, baseKey, { name: "AES-GCM", length: 256 }, false, [usage]);
}
function promptPassphrase(subtitle) { return new Promise((resolve) => { passphraseResolver = resolve; $("passSubtitle").textContent = subtitle; $("passphraseInput").value = ""; $("passphraseModal").classList.remove("hidden"); $("passphraseInput").focus(); }); }
function closePassphraseModal(val = null) { $("passphraseModal").classList.add("hidden"); const cb = passphraseResolver; passphraseResolver = null; if (cb) cb(val); }

async function exportEncryptedVault() {
  if (!cacheState.contacts.length || !requireConsent()) return;
  const pass = await promptPassphrase("Encrypt vault locally with AES-256-GCM (min 8 chars).");
  if (!pass || pass.length < 8) return toast("Passphrase must be at least 8 characters.");
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesKey(pass, salt, "encrypt");
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify({ contacts: cacheState.contacts, mergeAudit: cacheState.mergeAudit })));
  const out = new Uint8Array(salt.length + iv.length + cipher.byteLength); out.set(salt, 0); out.set(iv, 16); out.set(new Uint8Array(cipher), 28);
  const blob = new Blob([out], { type: "application/octet-stream" }); const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = `contacts-vault-${new Date().toISOString().slice(0, 10)}.enc`; a.click(); URL.revokeObjectURL(a.href);
  toast("Saved encrypted vault (.enc).");
}

async function importEncryptedVault(file) {
  if (!file || !requireConsent()) return;
  const pass = await promptPassphrase("Enter passphrase to unlock vault (.enc).");
  if (!pass) return;
  const buf = new Uint8Array(await file.arrayBuffer());
  if (buf.length < 29) return toast("Invalid vault file.");
  try {
    const key = await deriveAesKey(pass, buf.slice(0, 16), "decrypt");
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: buf.slice(16, 28) }, key, buf.slice(28));
    const parsed = JSON.parse(new TextDecoder().decode(plain));
    if (!Array.isArray(parsed.contacts)) return toast("Vault payload invalid.");
    cacheState.contacts = parsed.contacts.map(hydrateContact); cacheState.mergeAudit = Array.isArray(parsed.mergeAudit) ? parsed.mergeAudit : [];
    recomputeAllSuggestions(); render(); toast(`Unlocked ${cacheState.contacts.length} contact(s) into cache.`);
  } catch (_) { toast("Wrong passphrase or corrupted vault."); }
}

$("modalConsentCheckbox")?.addEventListener("change", (e) => { $("consentAcceptBtn").disabled = !e.target.checked; });
$("consentAcceptBtn")?.addEventListener("click", () => { applyConsentState(true, false); toast("Consent granted. Upload and Gmail OAuth unlocked."); });
$("consentDeclineBtn")?.addEventListener("click", lockAppCompletely);
$("reopenConsentBtn")?.addEventListener("click", restoreConsentModalFromDeclined);
$("consentCheckbox")?.addEventListener("change", (e) => { applyConsentState(e.target.checked, false); toast(e.target.checked ? "Consent granted." : "Consent withdrawn; tools locked."); });

$("vcfFileInput").addEventListener("change", (e) => handleFiles(e.target.files));
$("dropZone").addEventListener("dragover", (e) => { e.preventDefault(); if (isConsented()) $("dropZone").classList.add("is-dragover"); });
$("dropZone").addEventListener("dragleave", () => $("dropZone").classList.remove("is-dragover"));
$("dropZone").addEventListener("drop", (e) => { e.preventDefault(); $("dropZone").classList.remove("is-dragover"); handleFiles(e.dataTransfer.files); });
$("connectGoogleBtn").addEventListener("click", connectGmailOAuth);
$("openMergeModalBtn").addEventListener("click", openMergeModal);
$("closeMergeModalBtn").addEventListener("click", () => $("mergeModal").classList.add("hidden"));
$("mergeClustersList").addEventListener("click", (e) => { const btn = e.target.closest(".do-merge-btn"); if (btn) mergeClusterNonDestructive(btn.dataset.ids.split(",").filter(Boolean)); });
$("showArchivedCb").addEventListener("change", (e) => { showArchived = e.target.checked; currentPage = 0; render(); });
document.querySelectorAll(".col-filter").forEach((inp) => { const evt = inp.tagName === "SELECT" ? "change" : "input"; inp.addEventListener(evt, () => { columnFilters[inp.dataset.col] = inp.value; currentPage = 0; render(); }); });
$("clearFiltersBtn").addEventListener("click", () => { Object.keys(columnFilters).forEach((k) => { columnFilters[k] = ""; }); document.querySelectorAll(".col-filter").forEach((inp) => { inp.value = ""; }); currentPage = 0; render(); toast("Cleared column filters."); });
$("selectAllVisibleCb").addEventListener("change", (e) => { const vis = getVisibleContacts(); vis.forEach((c) => (e.target.checked ? selectedIds.add(c.id) : selectedIds.delete(c.id))); render(); });
$("contactsBody").addEventListener("change", (e) => { const id = e.target.closest("tr")?.dataset.id; if (!id) return; if (e.target.classList.contains("row-cb")) { e.target.checked ? selectedIds.add(id) : selectedIds.delete(id); render(); return; } if (e.target.classList.contains("row-select")) { const row = cacheState.contacts.find((c) => c.id === id); if (row) { row.originalCategory = e.target.value; row.category = e.target.value; row.confidence = "Manual"; syncSessionCache(); render(); } } });
$("contactsBody").addEventListener("click", (e) => { const btn = e.target.closest(".accept-one-btn"); if (!btn) return; const row = cacheState.contacts.find((c) => c.id === btn.dataset.id); if (row) { row.originalCategory = row.suggestedCategory || "Other"; row.category = row.originalCategory; row.confidence = "Manual"; syncSessionCache(); render(); toast(`Applied "${row.originalCategory}".`); } });
$("contactsBody").addEventListener("blur", (e) => { const cell = e.target.closest("td[contenteditable]"); if (!cell) return; const id = cell.closest("tr")?.dataset.id, field = cell.dataset.field; const row = cacheState.contacts.find((c) => c.id === id); if (!row || !field) return; const text = cell.textContent.trim(); if (field === "phones") row.phones = text ? text.split("|").map(cleanPhone).filter((x) => x.length >= 6) : []; else if (field === "emails") row.emails = text ? text.split("|").map((x) => x.trim().toLowerCase()).filter(isValidEmail) : []; else row[field] = text; cacheState.contacts = cacheState.contacts.map((c) => (c.id === id ? hydrateContact(row) : c)); syncSessionCache(); updateKpisAndAnalytics(); }, true);
$("applyBulkSelectedBtn").addEventListener("click", () => applyBulkCategory($("bulkCategorySelect").value, (c) => selectedIds.has(c.id)));
$("applyBulkListBtn").addEventListener("click", () => { const tokens = new Set($("bulkListInput").value.split(/[\s,;|]+/).map(normalizeLookupToken).filter(Boolean)); if (!tokens.size) return toast("Paste phone numbers or emails first."); applyBulkCategory($("bulkCategorySelect").value, (c) => [...c.phones, ...c.emails, c.fullName].map(normalizeLookupToken).some((h) => h && tokens.has(h))); });
$("acceptAllSuggestionsBtn").addEventListener("click", () => { let count = 0; cacheState.contacts = cacheState.contacts.map((c) => (c.recordStatus !== "Archived" && c.confidence !== "Low" && c.suggestedCategory ? (count += 1, { ...c, originalCategory: c.suggestedCategory, category: c.suggestedCategory, confidence: "Manual" }) : c)); syncSessionCache(); render(); toast(`Accepted ${count} suggestion(s).`); });
$("prevPageBtn").addEventListener("click", () => { currentPage = Math.max(0, currentPage - 1); render(); });
$("nextPageBtn").addEventListener("click", () => { currentPage += 1; render(); });
$("toggleScrollLimitBtn").addEventListener("click", () => { capAfter20 = !capAfter20; render(); });
$("themeSelect").addEventListener("change", (e) => setTheme(e.target.value));
$("exportXlsxBtn").addEventListener("click", exportToExcel);
$("exportEncryptedBtn").addEventListener("click", exportEncryptedVault);
$("importEncryptedInput").addEventListener("change", (e) => importEncryptedVault(e.target.files?.[0]));
const wipeAll = () => { cacheState.contacts = []; cacheState.mergeAudit = []; cacheState.sources = { vcf: 0, sheets: 0, json: 0, sqlite: 0, gmail: 0 }; selectedIds.clear(); try { sessionStorage.removeItem(SESSION_CACHE_KEY); } catch (_) {} syncSessionCache(); render(); toast("Wiped session cache."); };
$("wipeMemoryBtn").addEventListener("click", wipeAll);
$("clearAllBtn").addEventListener("click", wipeAll);
$("passCancelBtn").addEventListener("click", () => closePassphraseModal(null));
$("passConfirmBtn").addEventListener("click", () => closePassphraseModal($("passphraseInput").value));

setTheme(localStorage.getItem(THEME_KEY) || "daylight-sky");
initColumnResizers();

const wasDeclined = (() => { try { return sessionStorage.getItem(DECLINED_SESSION_KEY) === "1"; } catch (_) { return false; } })();
if (wasDeclined) {
  lockAppCompletely();
} else {
  const priorConsent = (() => { try { return sessionStorage.getItem(CONSENT_SESSION_KEY) === "1"; } catch (_) { return false; } })();
  applyConsentState(priorConsent, !priorConsent);
  syncSessionCache();
  render();
}
