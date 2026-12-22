const CATEGORIES = ["Merged", "Professional Friend", "Friend", "Close Friend", "Family", "Relative", "Other"];
const THEME_KEY = "catcontact_theme_v4";
const COL_KEY = "catcontact_cols_v4";
const CAP_LIMIT = 20;

const FREE_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "yahoo.in", "outlook.com",
  "hotmail.com", "live.com", "icloud.com", "rediffmail.com", "proton.me", "protonmail.com",
]);
const ORG_ABBR_RE = /\b(pvt|ltd|llp|llc|inc|corp|co|gmbh|plc|ag|sa|org|ngo|bank|univ|university|college|institute|hospital|clinic|placements|consultancy|consulting|solutions|systems|enterprises|industries|associates|agency|studio|services|logistics|exports|imports|helpline|support|desk|care)\b/i;
const ROLE_PREFIX_RE = /^(hr|admin|accounts|billing|finance|sales|marketing|support|help|info|careers|jobs|procurement|tenders|customs|legal|compliance)[._-]?/i;
const TOLL_FREE_RE = /^(1800|1860|0800|800|888|877|866|855|844|833)\d*/;

let contacts = [];
let mergeAudit = [];
let capAfter20 = true;
let showArchived = false;
let currentPage = 0;
let renderToken = 0;
let sqlJsPromise = null;
let passphraseResolver = null;
const selectedIds = new Set();

const $ = (id) => document.getElementById(id);

function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add("hidden"), 3800);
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

function requireConsent() {
  if (!$("consentCheckbox")?.checked) {
    toast("Tick 'I consent to local processing' first (GDPR / DPDPA).");
    return false;
  }
  return true;
}

function promptPassphrase(subtitle) {
  return new Promise((resolve) => {
    passphraseResolver = resolve;
    $("passSubtitle").textContent = subtitle;
    $("passphraseInput").value = "";
    $("passphraseModal").classList.remove("hidden");
    $("passphraseInput").focus();
  });
}

function closePassphraseModal(val = null) {
  $("passphraseModal").classList.add("hidden");
  const cb = passphraseResolver;
  passphraseResolver = null;
  if (cb) cb(val);
}

async function deriveAesKey(passphrase, salt, usage) {
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey("raw", enc.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: 250000, hash: "SHA-256" },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    [usage]
  );
}

async function exportEncryptedVault() {
  if (!contacts.length || !requireConsent()) return;
  const pass = await promptPassphrase("Encrypt vault locally with AES-256-GCM (min 8 chars).");
  if (!pass || pass.length < 8) return toast("Passphrase must be at least 8 characters.");

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesKey(pass, salt, "encrypt");
  const plain = new TextEncoder().encode(JSON.stringify({ exportedAt: new Date().toISOString(), contacts, mergeAudit }));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain);

  const out = new Uint8Array(salt.length + iv.length + cipher.byteLength);
  out.set(salt, 0);
  out.set(iv, salt.length);
  out.set(new Uint8Array(cipher), salt.length + iv.length);

  const blob = new Blob([out], { type: "application/octet-stream" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `contacts-vault-${new Date().toISOString().slice(0, 10)}.enc`;
  a.click();
  URL.revokeObjectURL(a.href);
  toast("Saved encrypted vault (.enc).");
}

async function importEncryptedVault(file) {
  if (!file || !requireConsent()) return;
  const pass = await promptPassphrase("Enter passphrase to unlock vault (.enc).");
  if (!pass) return;

  const buf = new Uint8Array(await file.arrayBuffer());
  if (buf.length < 29) return toast("Invalid encrypted vault file.");
  const salt = buf.slice(0, 16), iv = buf.slice(16, 28), cipher = buf.slice(28);

  try {
    const key = await deriveAesKey(pass, salt, "decrypt");
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, cipher);
    const parsed = JSON.parse(new TextDecoder().decode(plain));
    if (!Array.isArray(parsed.contacts)) return toast("Vault payload invalid.");
    contacts = parsed.contacts.map(hydrateContact);
    mergeAudit = Array.isArray(parsed.mergeAudit) ? parsed.mergeAudit : [];
    render();
    toast(`Unlocked ${contacts.length} contact(s) into memory.`);
  } catch (_) {
    toast("Wrong passphrase or corrupted vault.");
  }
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
  const score = { Merged: 0, "Professional Friend": 0, Friend: 0, "Close Friend": 0, Family: 0, Relative: 0, Other: 0 };
  const blob = [name, org, notes, ...labels].join(" ").toLowerCase();

  if (/\b(mom|mother|dad|father|wife|husband|spouse|son|daughter|brother|sister|aai|baba|family)\b/i.test(blob)) { score.Family += 5; reasons.push("family cue"); }
  if (/\b(uncle|aunt|cousin|nephew|niece|mama|kaka|mavshi|atya|relative)\b/i.test(blob)) { score.Relative += 5; reasons.push("relative cue"); }
  if (/\b(bestie|close friend|inner circle|bro)\b/i.test(blob)) { score["Close Friend"] += 4; reasons.push("close-friend cue"); }
  if (/\b(friend|buddy|college|school|batchmate)\b/i.test(blob)) { score.Friend += 3; reasons.push("friend cue"); }
  if (ORG_ABBR_RE.test(name) || ORG_ABBR_RE.test(org)) { score["Professional Friend"] += 4; reasons.push("firm/org abbr"); }
  if (/\b(founder|ceo|cto|cfo|director|manager|vp|head|lead|engineer|consultant|advocate|ca|doctor|dr\.?|broker|cha)\b/i.test(blob)) { score["Professional Friend"] += 2; reasons.push("role title"); }

  for (const em of emails) {
    const [local, domain] = String(em).toLowerCase().split("@");
    if (!domain) continue;
    if (ROLE_PREFIX_RE.test(local || "")) { score["Professional Friend"] += 3; reasons.push(`dept ${local}@`); }
    if (!FREE_DOMAINS.has(domain) && /\.[a-z]{2,}$/i.test(domain)) {
      const isInst = /\.(gov|edu|ac)(\.[a-z]{2})?$/i.test(domain);
      score["Professional Friend"] += isInst ? 4 : 3;
      reasons.push(isInst ? `inst ${domain}` : `org ${domain}`);
    } else if (FREE_DOMAINS.has(domain) && score["Professional Friend"] === 0 && score.Family === 0 && score.Relative === 0) {
      score.Friend += 1;
      reasons.push(`personal ${domain}`);
    }
  }

  for (const ph of phones) {
    const digits = String(ph).replace(/\D/g, "");
    const localDigits = digits.startsWith("91") && digits.length === 12 ? digits.slice(2) : digits;
    if (TOLL_FREE_RE.test(digits) || TOLL_FREE_RE.test(localDigits)) { score["Professional Friend"] += 4; reasons.push(`service ${digits.slice(0, 4)}xx`); }
    else if (/^(\d)\1{6,}$/.test(digits)) { score.Other += 2; reasons.push("placeholder digits"); }
  }

  const best = Object.entries(score).filter(([k]) => k !== "Merged").sort((a, b) => b[1] - a[1])[0];
  const suggestedCategory = best && best[1] > 0 ? best[0] : "Other";
  const confidence = best && best[1] >= 4 ? "High" : best && best[1] >= 2 ? "Medium" : "Low";
  return { suggestedCategory, confidence, suggestionReason: reasons.length ? `${confidence}: ${reasons.slice(0, 2).join(", ")}` : "Low: no signal" };
}

function hydrateContact(rec) {
  const originalCategory = CATEGORIES.includes(rec.originalCategory)
    ? rec.originalCategory
    : (CATEGORIES.includes(rec.category) ? rec.category : "Other");
  const sig = analyzeContactSignals(rec);
  return {
    ...rec,
    recordStatus: rec.recordStatus || "Active",
    mergedIntoId: rec.mergedIntoId || "",
    sourceIds: Array.isArray(rec.sourceIds) ? rec.sourceIds : [],
    originalCategory,
    suggestedCategory: sig.suggestedCategory,
    suggestionReason: sig.suggestionReason,
    confidence: rec.confidence === "Manual" ? "Manual" : sig.confidence,
    category: originalCategory,
  };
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
      const prop = line.slice(0, idx).toUpperCase();
      const val = unescapeVcf(line.slice(idx + 1));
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
  const pick = (patterns) => {
    for (const [k, v] of entries) {
      if (v == null || String(v).trim() === "") continue;
      if (patterns.some((re) => re.test(k))) return String(v).trim();
    }
    return "";
  };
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
  for (const sheetName of wb.SheetNames) {
    for (const row of XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { defval: "" })) {
      const rec = mapGenericObjectToContact(row, `Sheet: ${file.name} (${sheetName})`);
      if (rec) out.push(rec);
    }
  }
  return out;
}

function getSqlJs() {
  if (!sqlJsPromise) {
    if (typeof window.initSqlJs !== "function") throw new Error("SQLite reader loading.");
    sqlJsPromise = window.initSqlJs({ locateFile: (f) => `https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.10.3/${f}` });
  }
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
      for (const vals of values) {
        const rec = mapGenericObjectToContact(Object.fromEntries(columns.map((c, i) => [c, vals[i]])), `SQLite: ${file.name} (${tbl})`);
        if (rec) out.push(rec);
      }
    }
  } finally { db.close(); }
  return out;
}

async function parseJsonFile(file) {
  const data = JSON.parse(await file.text());
  const arr = Array.isArray(data) ? data : (data.contacts || data.connections || data.data || [data]);
  return arr.map((item) => mapGenericObjectToContact(item, `JSON: ${file.name}`)).filter(Boolean);
}

function findDuplicateClusters() {
  const active = contacts.filter((c) => c.recordStatus !== "Archived");
  const parent = new Map(active.map((c) => [c.id, c.id]));
  const find = (x) => {
    while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); }
    return x;
  };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); };

  const keyToId = new Map();
  for (const c of active) {
    const keys = [
      ...c.emails.map((e) => `em:${e.toLowerCase()}`),
      ...c.phones.map((p) => phoneTail10(p)).filter(Boolean).map((t) => `ph:${t}`),
    ];
    for (const k of keys) {
      if (keyToId.has(k)) union(keyToId.get(k), c.id);
      else keyToId.set(k, c.id);
    }
  }

  const groups = new Map();
  for (const c of active) {
    const r = find(c.id);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(c);
  }
  return [...groups.values()].filter((g) => g.length > 1);
}

function mergeClusterNonDestructive(clusterIds) {
  const idSet = new Set(clusterIds);
  const sources = contacts.filter((c) => idSet.has(c.id) && c.recordStatus !== "Archived");
  if (sources.length < 2) return;

  const mergedId = `mrg_${crypto.randomUUID().slice(0, 8)}`;
  const primary = [...sources].sort((a, b) => (b.fullName || "").length - (a.fullName || "").length)[0];
  const phones = [...new Set(sources.flatMap((s) => s.phones))];
  const emails = [...new Set(sources.flatMap((s) => s.emails))];
  const orgs = [...new Set(sources.map((s) => s.organization).filter(Boolean))];
  const notes = [...new Set(sources.map((s) => s.notes).filter(Boolean))].join(" | ");

  // Keep every original source record untouched, only marking it Archived with mergedIntoId
  contacts = contacts.map((c) => (idSet.has(c.id) ? { ...c, recordStatus: "Archived", mergedIntoId: mergedId } : c));

  const mergedRecord = hydrateContact({
    id: mergedId,
    fullName: primary.fullName,
    phones,
    emails,
    organization: orgs.join(" • "),
    source: `Merged (${sources.length} originals)`,
    labels: [...new Set(sources.flatMap((s) => s.labels || []))],
    notes,
    originalCategory: "Merged",
    confidence: "Manual",
    recordStatus: "Merged",
    sourceIds: sources.map((s) => s.id),
  });

  contacts.unshift(mergedRecord);
  mergeAudit.push({
    mergedId,
    mergedAt: new Date().toISOString(),
    sourceIds: sources.map((s) => s.id),
    sourceNames: sources.map((s) => s.fullName),
  });

  render();
  openMergeModal();
  toast(`Created Merged record (${sources.length} originals preserved).`);
}

function openMergeModal() {
  const clusters = findDuplicateClusters();
  const list = $("mergeClustersList");
  if (!clusters.length) {
    list.innerHTML = `<p class="muted">No duplicate clusters detected among active contacts.</p>`;
  } else {
    list.innerHTML = clusters.map((g, i) => `
      <div class="cluster-item">
        <div class="modal-head">
          <strong>Cluster #${i + 1} (${g.length} records)</strong>
          <button type="button" class="btn btn-primary btn-sm do-merge-btn" data-ids="${esc(g.map((x) => x.id).join(","))}">
            Create Merged Record (Keep Originals)
          </button>
        </div>
        <div class="cluster-sources">
          ${g.map((c) => `<div>• <strong>${esc(c.fullName)}</strong> — ${esc(c.phones.join(", ") || "no phone")} — ${esc(c.emails.join(", ") || "no email")} <em>(${esc(c.originalCategory)})</em></div>`).join("")}
        </div>
      </div>
    `).join("");
  }
  $("mergeModal").classList.remove("hidden");
}

function getVisibleContacts() {
  const q = $("searchInput").value.trim().toLowerCase();
  const origCat = $("categoryFilter").value;
  const sugCat = $("suggestedFilter").value;

  return contacts.filter((c) => {
    if (!showArchived && c.recordStatus === "Archived") return false;
    if (origCat !== "ALL" && c.originalCategory !== origCat) return false;
    if (sugCat !== "ALL" && c.suggestedCategory !== sugCat) return false;
    if (!q) return true;
    return [c.fullName, c.organization, c.notes, c.source, c.originalCategory, c.suggestedCategory, c.suggestionReason, ...c.phones, ...c.emails].join(" ").toLowerCase().includes(q);
  });
}

function updateKpis() {
  const activePool = contacts.filter((c) => c.recordStatus !== "Archived");
  const eff = (c) => (c.confidence === "Manual" ? c.originalCategory : c.suggestedCategory) || "Other";
  $("kpiTotal").textContent = activePool.length.toLocaleString();
  $("kpiMerged").textContent = activePool.filter((c) => c.originalCategory === "Merged").length.toLocaleString();
  $("kpiPro").textContent = activePool.filter((c) => eff(c) === "Professional Friend").length.toLocaleString();
  $("kpiReview").textContent = activePool.filter((c) => c.confidence === "Low" || eff(c) === "Other").length.toLocaleString();
}

function renderAnalytics() {
  const pool = contacts.filter((c) => c.recordStatus !== "Archived");
  const total = pool.length;
  $("chartTotalHint").textContent = `${total.toLocaleString()} active`;

  const counts = Object.fromEntries(CATEGORIES.map((k) => [k, 0]));
  const conf = { High: 0, Medium: 0, Manual: 0, Low: 0 };
  let corpCount = 0, freeCount = 0;

  for (const c of pool) {
    const k = c.originalCategory === "Merged" ? "Merged" : (c.suggestedCategory || "Other");
    counts[k] = (counts[k] || 0) + 1;
    conf[c.confidence] = (conf[c.confidence] || 0) + 1;
    for (const em of c.emails) {
      const dom = em.split("@")[1] || "";
      if (FREE_DOMAINS.has(dom)) freeCount += 1; else if (dom) corpCount += 1;
    }
  }

  const maxCat = Math.max(1, ...Object.values(counts));
  $("categoryBars").innerHTML = CATEGORIES.map((cat) => `<div class="bar-row"><span>${esc(cat)}</span><div class="bar-track"><div class="bar-fill" style="width:${Math.round(((counts[cat] || 0) / maxCat) * 100)}%"></div></div><strong>${counts[cat] || 0}</strong></div>`).join("");

  const maxDom = Math.max(1, corpCount, freeCount);
  $("domainBars").innerHTML = [["Corporate / Org", corpCount], ["Free / Personal", freeCount]].map(([l, v]) => `<div class="bar-row"><span>${l}</span><div class="bar-track"><div class="bar-fill" style="width:${Math.round((v / maxDom) * 100)}%"></div></div><strong>${v}</strong></div>`).join("");

  const colors = { High: "#10b981", Medium: "#f59e0b", Manual: "#0284c7", Low: "#94a3b8" };
  const circ = 2 * Math.PI * 44;
  let offset = 0;
  const arcs = total > 0 ? Object.entries(conf).filter(([, v]) => v > 0).map(([k, v]) => {
    const len = (v / total) * circ;
    const svgEl = `<circle cx="70" cy="70" r="44" fill="none" stroke="${colors[k]}" stroke-width="16" stroke-dasharray="${len} ${circ}" stroke-dashoffset="${-offset}" transform="rotate(-90 70 70)" />`;
    offset += len;
    return svgEl;
  }).join("") : `<circle cx="70" cy="70" r="44" fill="none" stroke="#94a3b8" stroke-width="16" />`;

  $("confidenceDonut").innerHTML = `${arcs}<text x="70" y="74" text-anchor="middle" fill="currentColor" font-size="16" font-weight="800">${total}</text>`;
  $("confidenceLegend").innerHTML = Object.entries(conf).map(([k, v]) => `<div class="legend-item"><span class="legend-dot" style="background:${colors[k]}"></span><span>${k}: <strong>${v}</strong></span></div>`).join("");
}

function buildRowHtml(c, idx) {
  const archived = c.recordStatus === "Archived";
  const checked = selectedIds.has(c.id) ? "checked" : "";
  return `
    <tr data-id="${esc(c.id)}" class="${archived ? "is-archived" : ""}">
      <td><input type="checkbox" class="row-cb" ${checked} aria-label="Select ${esc(c.fullName)}" /></td>
      <td>${idx + 1}</td>
      <td contenteditable="true" data-field="fullName">${esc(c.fullName)}</td>
      <td contenteditable="true" data-field="phones">${esc(c.phones.join(" | "))}</td>
      <td contenteditable="true" data-field="emails">${esc(c.emails.join(" | "))}</td>
      <td contenteditable="true" data-field="organization">${esc(c.organization)}</td>
      <td>${esc(c.source)}${archived ? " [Archived]" : ""}</td>
      <td><select class="row-select">${CATEGORIES.map((opt) => `<option value="${opt}" ${c.originalCategory === opt ? "selected" : ""}>${opt}</option>`).join("")}</select></td>
      <td><div class="suggest-wrap"><span class="suggest-tag">${esc(c.suggestedCategory || "Other")}</span><button type="button" class="btn btn-ghost btn-sm accept-one-btn" data-id="${esc(c.id)}">Use</button></div></td>
      <td class="reason-text">${esc(c.suggestionReason || "")}</td>
      <td contenteditable="true" data-field="notes">${esc(c.notes)}</td>
    </tr>
  `;
}

function render() {
  const token = ++renderToken;
  const filtered = getVisibleContacts();
  const clusters = findDuplicateClusters();

  updateKpis();
  $("clusterCountBadge").textContent = String(clusters.length);
  $("openMergeModalBtn").disabled = clusters.length === 0;
  $("exportXlsxBtn").disabled = contacts.length === 0;
  $("exportEncryptedBtn").disabled = contacts.length === 0;

  const totalPages = Math.max(1, Math.ceil(filtered.length / CAP_LIMIT));
  if (currentPage >= totalPages) currentPage = totalPages - 1;
  if (currentPage < 0) currentPage = 0;

  const shouldCap = capAfter20 && filtered.length > CAP_LIMIT;
  $("tableScrollBox").classList.toggle("is-capped", shouldCap);
  $("tableScrollBox").classList.toggle("is-expanded", !shouldCap);
  $("toggleScrollLimitBtn").textContent = capAfter20 ? `Window: ${CAP_LIMIT} Rows` : "Window: All Rows";
  $("prevPageBtn").disabled = !shouldCap || currentPage <= 0;
  $("nextPageBtn").disabled = !shouldCap || currentPage >= totalPages - 1;
  $("pageIndicator").textContent = `Page ${currentPage + 1} / ${totalPages}`;
  $("visibleCountLabel").textContent = shouldCap
    ? `Showing ${Math.min(CAP_LIMIT, filtered.length - currentPage * CAP_LIMIT)} of ${filtered.length}`
    : `Showing ${filtered.length} records`;

  const slice = shouldCap ? filtered.slice(currentPage * CAP_LIMIT, (currentPage + 1) * CAP_LIMIT) : filtered;
  const visibleSelected = slice.filter((c) => selectedIds.has(c.id)).length;
  $("selectedCountLabel").textContent = String(selectedIds.size);
  $("applyBulkSelectedBtn").disabled = selectedIds.size === 0;
  $("selectAllVisibleCb").checked = slice.length > 0 && visibleSelected === slice.length;

  renderAnalytics();

  const tbody = $("contactsBody");
  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="11" class="empty">Tick consent above, then upload a contact file.</td></tr>`;
    return;
  }

  if (shouldCap || slice.length <= 250) {
    const base = shouldCap ? currentPage * CAP_LIMIT : 0;
    tbody.innerHTML = slice.map((c, i) => buildRowHtml(c, base + i)).join("");
    return;
  }

  tbody.innerHTML = "";
  let i = 0;
  const pump = () => {
    if (token !== renderToken) return;
    const chunk = slice.slice(i, i + 250);
    if (!chunk.length) return;
    tbody.insertAdjacentHTML("beforeend", chunk.map((c, off) => buildRowHtml(c, i + off)).join(""));
    i += 250;
    if (i < slice.length) requestAnimationFrame(pump);
  };
  requestAnimationFrame(pump);
}

function initColumnResizers() {
  const cols = [...document.querySelectorAll("#contactsTable colgroup col")];
  const defaults = cols.map((col) => parseInt(col.style.width, 10) || 150);
  const saved = JSON.parse(localStorage.getItem(COL_KEY) || "null");
  if (Array.isArray(saved) && saved.length === cols.length) cols.forEach((c, i) => { c.style.width = `${saved[i]}px`; });

  document.querySelectorAll("#contactsTable thead th .col-resizer").forEach((handle, idx) => {
    handle.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const startX = e.clientX, startW = cols[idx].getBoundingClientRect().width;
      handle.classList.add("is-active");
      const onMove = (ev) => { cols[idx].style.width = `${Math.max(46, Math.round(startW + (ev.clientX - startX)))}px`; };
      const onUp = () => {
        handle.classList.remove("is-active");
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        localStorage.setItem(COL_KEY, JSON.stringify(cols.map((c) => Math.round(c.getBoundingClientRect().width))));
      };
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    });
  });

  $("resetColumnsBtn").addEventListener("click", () => {
    cols.forEach((c, i) => { c.style.width = `${defaults[i]}px`; });
    localStorage.removeItem(COL_KEY);
    toast("Reset columns to default widths.");
  });
}

function exportToExcel() {
  if (!contacts.length || !window.XLSX) return;
  const active = contacts.filter((c) => c.recordStatus !== "Archived");
  const archived = contacts.filter((c) => c.recordStatus === "Archived");

  const toSheetRows = (list) => list.map((c, i) => ({
    "#": i + 1, "ID": c.id, "Status": c.recordStatus, "Merged Into": c.mergedIntoId || "",
    "Full Name": c.fullName, "Phones": c.phones.join(" | "), "Emails": c.emails.join(" | "),
    "Organization / Role": c.organization, "Source": c.source,
    "Original Category": c.originalCategory, "Suggested Category": c.suggestedCategory,
    "Signal / Reason": c.suggestionReason, "Notes": c.notes,
  }));

  const catCounts = Object.fromEntries(CATEGORIES.map((k) => [k, 0]));
  for (const c of active) catCounts[c.originalCategory] = (catCounts[c.originalCategory] || 0) + 1;

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(toSheetRows(active)), "Contacts");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(mergeAudit), "Merged_Audit");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(toSheetRows(archived)), "Archived_Sources");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(CATEGORIES.map((Category) => ({ Category, Count: catCounts[Category] || 0 }))), "Summary");
  XLSX.writeFile(wb, `contacts-safe-merge-${new Date().toISOString().slice(0, 10)}.xlsx`);
  toast("Exported Contacts, Merged_Audit, Archived_Sources & Summary (.xlsx).");
}

function applyBulkCategory(cat, matcher) {
  let updated = 0;
  contacts = contacts.map((c) => (matcher(c) ? (updated += 1, { ...c, originalCategory: cat, category: cat, confidence: "Manual" }) : c));
  render();
  toast(`Updated ${updated} contact(s) to "${cat}".`);
}

async function handleFiles(fileList) {
  if (!requireConsent()) return;
  const parsed = [], skipped = [];
  for (const f of fileList) {
    const ext = (f.name.split(".").pop() || "").toLowerCase();
    try {
      if (ext === "vcf" || ext === "vcard" || /vcard/i.test(f.type)) parsed.push(...parseVcfContacts(await f.text(), f.name));
      else if (["csv", "tsv", "txt", "xlsx", "xls", "ods"].includes(ext)) parsed.push(...(await parseSpreadsheetFile(f)));
      else if (ext === "json") parsed.push(...(await parseJsonFile(f)));
      else if (["db", "sqlite", "sqlite3"].includes(ext)) parsed.push(...(await parseSqliteDbFile(f)));
      else if (ext === "mdb" || ext === "accdb") skipped.push(`${f.name} (export to .xlsx/.csv first)`);
      else skipped.push(`${f.name} (unsupported)`);
    } catch (err) { skipped.push(`${f.name} (${err.message || "error"})`); }
  }
  if (parsed.length) {
    contacts = [...contacts, ...parsed];
    render();
    toast(`Imported ${parsed.length} contact(s).${skipped.length ? ` Skipped: ${skipped.join("; ")}` : ""}`);
  } else toast(skipped.length ? `Skipped: ${skipped.join("; ")}` : "No valid contacts found.");
}

$("vcfFileInput").addEventListener("change", (e) => handleFiles(e.target.files));
$("dropZone").addEventListener("dragover", (e) => { e.preventDefault(); $("dropZone").classList.add("is-dragover"); });
$("dropZone").addEventListener("dragleave", () => $("dropZone").classList.remove("is-dragover"));
$("dropZone").addEventListener("drop", (e) => { e.preventDefault(); $("dropZone").classList.remove("is-dragover"); handleFiles(e.dataTransfer.files); });
$("openMergeModalBtn").addEventListener("click", openMergeModal);
$("closeMergeModalBtn").addEventListener("click", () => $("mergeModal").classList.add("hidden"));
$("mergeClustersList").addEventListener("click", (e) => {
  const btn = e.target.closest(".do-merge-btn");
  if (!btn) return;
  mergeClusterNonDestructive(btn.dataset.ids.split(",").filter(Boolean));
});
$("showArchivedCb").addEventListener("change", (e) => { showArchived = e.target.checked; currentPage = 0; render(); });
$("selectAllVisibleCb").addEventListener("change", (e) => { const vis = getVisibleContacts(); vis.forEach((c) => (e.target.checked ? selectedIds.add(c.id) : selectedIds.delete(c.id))); render(); });
$("contactsBody").addEventListener("change", (e) => {
  const id = e.target.closest("tr")?.dataset.id;
  if (!id) return;
  if (e.target.classList.contains("row-cb")) { e.target.checked ? selectedIds.add(id) : selectedIds.delete(id); render(); return; }
  if (e.target.classList.contains("row-select")) { const row = contacts.find((c) => c.id === id); if (row) { row.originalCategory = e.target.value; row.category = e.target.value; row.confidence = "Manual"; render(); } }
});
$("contactsBody").addEventListener("click", (e) => {
  const btn = e.target.closest(".accept-one-btn");
  if (!btn) return;
  const row = contacts.find((c) => c.id === btn.dataset.id);
  if (row) { row.originalCategory = row.suggestedCategory || "Other"; row.category = row.originalCategory; row.confidence = "Manual"; render(); toast(`Applied "${row.originalCategory}" to ${row.fullName}.`); }
});
$("contactsBody").addEventListener("blur", (e) => {
  const cell = e.target.closest("td[contenteditable]");
  if (!cell) return;
  const id = cell.closest("tr")?.dataset.id, field = cell.dataset.field;
  const row = contacts.find((c) => c.id === id);
  if (!row || !field) return;
  const text = cell.textContent.trim();
  if (field === "phones") row.phones = text ? text.split("|").map(cleanPhone).filter((x) => x.length >= 6) : [];
  else if (field === "emails") row.emails = text ? text.split("|").map((x) => x.trim().toLowerCase()).filter(isValidEmail) : [];
  else row[field] = text;
  contacts = contacts.map((c) => (c.id === id ? hydrateContact(row) : c));
  updateKpis();
  renderAnalytics();
}, true);

$("applyBulkSelectedBtn").addEventListener("click", () => applyBulkCategory($("bulkCategorySelect").value, (c) => selectedIds.has(c.id)));
$("applyBulkListBtn").addEventListener("click", () => {
  const tokens = new Set($("bulkListInput").value.split(/[\s,;|]+/).map(normalizeLookupToken).filter(Boolean));
  if (!tokens.size) return toast("Paste phone numbers or emails first.");
  applyBulkCategory($("bulkCategorySelect").value, (c) => [...c.phones, ...c.emails, c.fullName].map(normalizeLookupToken).some((h) => h && tokens.has(h)));
});
$("acceptAllSuggestionsBtn").addEventListener("click", () => {
  let count = 0;
  contacts = contacts.map((c) => (c.recordStatus !== "Archived" && c.confidence !== "Low" && c.suggestedCategory ? (count += 1, { ...c, originalCategory: c.suggestedCategory, category: c.suggestedCategory, confidence: "Manual" }) : c));
  render();
  toast(`Accepted ${count} suggestion(s).`);
});

$("searchInput").addEventListener("input", () => { currentPage = 0; render(); });
$("categoryFilter").addEventListener("change", () => { currentPage = 0; render(); });
$("suggestedFilter").addEventListener("change", () => { currentPage = 0; render(); });
$("reclassifyBtn").addEventListener("click", () => { contacts = contacts.map((c) => hydrateContact({ ...c, confidence: "Low" })); render(); toast("Re-evaluated signals."); });
$("prevPageBtn").addEventListener("click", () => { currentPage = Math.max(0, currentPage - 1); render(); });
$("nextPageBtn").addEventListener("click", () => { currentPage += 1; render(); });
$("toggleScrollLimitBtn").addEventListener("click", () => { capAfter20 = !capAfter20; render(); });
$("themeSelect").addEventListener("change", (e) => setTheme(e.target.value));
$("exportXlsxBtn").addEventListener("click", exportToExcel);
$("exportEncryptedBtn").addEventListener("click", exportEncryptedVault);
$("importEncryptedInput").addEventListener("change", (e) => importEncryptedVault(e.target.files?.[0]));
$("wipeMemoryBtn").addEventListener("click", () => { contacts = []; mergeAudit = []; selectedIds.clear(); render(); toast("Wiped contact memory."); });
$("clearAllBtn").addEventListener("click", () => { contacts = []; mergeAudit = []; selectedIds.clear(); render(); toast("Cleared table."); });
$("passCancelBtn").addEventListener("click", () => closePassphraseModal(null));
$("passConfirmBtn").addEventListener("click", () => closePassphraseModal($("passphraseInput").value));

setTheme(localStorage.getItem(THEME_KEY) || "daylight-sky");
initColumnResizers();
render();
