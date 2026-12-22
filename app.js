const CATEGORIES = [
  "Professional Friend",
  "Friend",
  "Close Friend",
  "Family",
  "Relative",
  "Other",
];
const STORAGE_KEY = "catcontact_rows_v1";
const THEME_KEY = "catcontact_theme_v1";
const CAP_LIMIT = 20;

const FREE_EMAIL_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "yahoo.in", "outlook.com",
  "hotmail.com", "live.com", "icloud.com", "rediffmail.com", "proton.me", "protonmail.com",
]);

const ORG_ABBR_RE = /\b(pvt|ltd|llp|llc|inc|corp|co|gmbh|plc|ag|sa|org|ngo|bank|univ|university|college|institute|hospital|clinic|placements|consultancy|consulting|solutions|systems|enterprises|industries|associates|agency|studio|services|logistics|exports|imports|helpline|support|desk|care)\b/i;
const ROLE_PREFIX_RE = /^(hr|admin|accounts|billing|finance|sales|marketing|support|help|info|careers|jobs|procurement|tenders|customs|legal|compliance)[._-]?/i;
const TOLL_FREE_RE = /^(1800|1860|0800|800|888|877|866|855|844|833)\d*/;

let contacts = [];
let capAfter20 = true;
let tokenClient = null;
const selectedIds = new Set();

const $ = (id) => document.getElementById(id);

function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add("hidden"), 3200);
}

function esc(v = "") {
  return String(v).replace(/[&<>"']/g, (m) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[m]));
}

function setTheme(mode) {
  document.body.setAttribute("data-theme", mode);
  localStorage.setItem(THEME_KEY, mode);
  $("themeToggleBtn").textContent = mode === "dark" ? "Light Mode" : "Dark Mode";
}

function unfoldVcf(raw) {
  return raw.replace(/\r\n/g, "\n").replace(/\n[ \t]/g, "");
}

function unescapeVcf(val = "") {
  return val.replace(/\\n/gi, " ").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\").trim();
}

function isValidEmail(s) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(s || "").trim());
}

function cleanPhone(s) {
  const digits = String(s || "").replace(/[^0-9+]/g, "");
  return digits.replace(/(?!^)\+/g, "");
}

function normalizeLookupToken(val = "") {
  return String(val || "").toLowerCase().replace(/[^a-z0-9@.+]/g, "");
}

function analyzeContactSignals(rec) {
  const name = String(rec.fullName || "").trim();
  const org = String(rec.organization || "").trim();
  const notes = String(rec.notes || "").trim();
  const labels = Array.isArray(rec.labels) ? rec.labels : [];
  const phones = Array.isArray(rec.phones) ? rec.phones : [];
  const emails = Array.isArray(rec.emails) ? rec.emails : [];

  const reasons = [];
  const score = {
    Family: 0,
    Relative: 0,
    "Close Friend": 0,
    "Professional Friend": 0,
    Friend: 0,
    Other: 0,
  };

  const textBlob = [name, org, notes, ...labels].join(" ").toLowerCase();

  if (ORG_ABBR_RE.test(name) || ORG_ABBR_RE.test(org)) {
    score["Professional Friend"] += 4;
    reasons.push("org/firm abbreviation");
  }
  if (/\b(founder|ceo|cto|cfo|director|manager|vp|head|lead|engineer|consultant|advocate|ca|doctor|dr\.?|broker|cha)\b/i.test(textBlob)) {
    score["Professional Friend"] += 2;
    reasons.push("role title");
  }

  for (const em of emails) {
    const parts = String(em).toLowerCase().split("@");
    if (parts.length !== 2) continue;
    const [local, domain] = parts;
    if (ROLE_PREFIX_RE.test(local)) {
      score["Professional Friend"] += 3;
      reasons.push(`prefix ${local}@`);
    }
    if (!FREE_EMAIL_DOMAINS.has(domain) && /\.[a-z]{2,}$/i.test(domain)) {
      const isEduGov = /\.(gov|edu|ac)(\.[a-z]{2})?$/i.test(domain);
      score["Professional Friend"] += isEduGov ? 4 : 3;
      reasons.push(isEduGov ? `inst ${domain}` : `domain ${domain}`);
    }
  }

  for (const ph of phones) {
    const digits = String(ph).replace(/\D/g, "");
    const localDigits = digits.startsWith("91") && digits.length === 12 ? digits.slice(2) : digits;
    if (TOLL_FREE_RE.test(digits) || TOLL_FREE_RE.test(localDigits)) {
      score["Professional Friend"] += 4;
      reasons.push(`toll-free ${digits.slice(0, 4)}xx`);
    } else if (/^(\d)\1{6,}$/.test(digits)) {
      score.Other += 2;
      reasons.push("repeated-digit pattern");
    }
  }

  if (/\b(mom|mother|dad|father|wife|husband|spouse|son|daughter|brother|sister|aai|baba|family)\b/i.test(textBlob)) {
    score.Family += 5;
    reasons.push("family cue");
  }
  if (/\b(uncle|aunt|cousin|nephew|niece|mama|kaka|mavshi|atya|relative)\b/i.test(textBlob)) {
    score.Relative += 5;
    reasons.push("relative cue");
  }
  if (/\b(bestie|close friend|inner circle|bro)\b/i.test(textBlob)) {
    score["Close Friend"] += 4;
    reasons.push("close-friend cue");
  }
  if (/\b(friend|buddy|college|school|batchmate)\b/i.test(textBlob)) {
    score.Friend += 3;
    reasons.push("friend cue");
  }

  const best = Object.entries(score).sort((a, b) => b[1] - a[1])[0];
  const suggestedCategory = best && best[1] > 0 ? best[0] : "Other";
  const confidence = best && best[1] >= 4 ? "High" : best && best[1] >= 2 ? "Medium" : "Low";

  return {
    suggestedCategory,
    confidence,
    suggestionReason: reasons.length ? `${confidence}: ${reasons.slice(0, 2).join(", ")}` : "Low: no signal",
  };
}

function hydrateContact(rec) {
  const originalCategory = CATEGORIES.includes(rec.originalCategory)
    ? rec.originalCategory
    : (CATEGORIES.includes(rec.category) ? rec.category : "Other");
  const sig = analyzeContactSignals(rec);
  return {
    ...rec,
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
    const phones = new Set();
    const emails = new Set();

    for (const line of card.split("\n")) {
      const idx = line.indexOf(":");
      if (idx === -1) continue;
      const prop = line.slice(0, idx).toUpperCase();
      const val = unescapeVcf(line.slice(idx + 1));
      if (!val) continue;

      if (prop.startsWith("FN") && !fullName) fullName = val;
      else if (prop.startsWith("ORG")) org = val.replace(/;+/g, " • ");
      else if (prop.startsWith("NOTE")) notes = val;
      else if (prop.startsWith("TEL")) {
        const p = cleanPhone(val);
        if (p.length >= 6) phones.add(p);
      } else if (prop.startsWith("EMAIL")) {
        const em = val.toLowerCase();
        if (isValidEmail(em)) emails.add(em);
      }
    }

    if (!fullName && !phones.size && !emails.size) continue;
    out.push(hydrateContact({
      id: crypto.randomUUID(),
      fullName: fullName || [...emails][0] || [...phones][0],
      phones: [...phones],
      emails: [...emails],
      organization: org,
      source: `VCF: ${sourceName}`,
      labels: [],
      notes,
      originalCategory: "Other",
      category: "Other",
      confidence: "Low",
    }));
  }
  return out;
}

function saveContacts() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(contacts));
}

function mergeContacts(incoming) {
  const map = new Map();
  const keyOf = (c) => (c.emails[0] || c.phones[0] || c.fullName).toLowerCase().trim();

  for (const existing of contacts) map.set(keyOf(existing), hydrateContact(existing));
  for (const item of incoming) {
    const k = keyOf(item);
    if (!map.has(k)) {
      map.set(k, hydrateContact(item));
    } else {
      const prev = map.get(k);
      map.set(k, hydrateContact({
        ...prev,
        phones: [...new Set([...prev.phones, ...item.phones])],
        emails: [...new Set([...prev.emails, ...item.emails])],
        organization: prev.organization || item.organization,
        notes: [prev.notes, item.notes].filter(Boolean).join(" | "),
        labels: [...new Set([...prev.labels, ...item.labels])],
      }));
    }
  }
  contacts = [...map.values()];
  saveContacts();
  render();
}

function getFilteredContacts() {
  const q = $("searchInput").value.trim().toLowerCase();
  const origCat = $("categoryFilter").value;
  const sugCat = $("suggestedFilter").value;

  return contacts.filter((c) => {
    if (origCat !== "ALL" && (c.originalCategory || c.category) !== origCat) return false;
    if (sugCat !== "ALL" && c.suggestedCategory !== sugCat) return false;
    if (!q) return true;
    return [
      c.fullName, c.organization, c.notes, c.source,
      c.originalCategory, c.suggestedCategory, c.suggestionReason,
      ...c.phones, ...c.emails,
    ].join(" ").toLowerCase().includes(q);
  });
}

function render() {
  const filtered = getFilteredContacts();

  $("kpiTotal").textContent = contacts.length.toLocaleString();
  $("kpiInner").textContent = contacts.filter((c) => {
    const cat = c.originalCategory || c.category;
    return cat === "Family" || cat === "Close Friend";
  }).length.toLocaleString();
  $("kpiPro").textContent = contacts.filter((c) => (c.originalCategory || c.category) === "Professional Friend").length.toLocaleString();
  $("kpiReview").textContent = contacts.filter((c) => (c.originalCategory || c.category) === "Other").length.toLocaleString();
  $("exportXlsxBtn").disabled = contacts.length === 0;

  const scrollBox = $("tableScrollBox");
  const shouldCap = capAfter20 && filtered.length > CAP_LIMIT;
  scrollBox.classList.toggle("is-capped", shouldCap);
  scrollBox.classList.toggle("is-expanded", !shouldCap);
  $("toggleScrollLimitBtn").textContent = capAfter20 ? `Window: ${CAP_LIMIT} Rows (Scroll)` : "Window: All Rows";
  $("visibleCountLabel").textContent = shouldCap
    ? `Showing ${filtered.length} matched (scroll after ${CAP_LIMIT} rows)`
    : `Showing ${filtered.length} of ${contacts.length} contacts`;

  const visibleSelected = filtered.filter((c) => selectedIds.has(c.id)).length;
  $("selectedCountLabel").textContent = String(selectedIds.size);
  $("applyBulkSelectedBtn").disabled = selectedIds.size === 0;
  $("selectAllVisibleCb").checked = filtered.length > 0 && visibleSelected === filtered.length;

  const tbody = $("contactsBody");
  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="11" class="empty">No matching contacts found.</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered.map((c, idx) => {
    const orig = c.originalCategory || c.category || "Other";
    const sug = c.suggestedCategory || "Other";
    const checked = selectedIds.has(c.id) ? "checked" : "";

    return `
      <tr data-id="${esc(c.id)}">
        <td><input type="checkbox" class="row-cb" ${checked} aria-label="Select ${esc(c.fullName)}" /></td>
        <td>${idx + 1}</td>
        <td contenteditable="true" data-field="fullName">${esc(c.fullName)}</td>
        <td contenteditable="true" data-field="phones">${esc(c.phones.join(" | "))}</td>
        <td contenteditable="true" data-field="emails">${esc(c.emails.join(" | "))}</td>
        <td contenteditable="true" data-field="organization">${esc(c.organization)}</td>
        <td>${esc(c.source)}</td>
        <td>
          <select class="row-select" aria-label="Original category for ${esc(c.fullName)}">
            ${CATEGORIES.map((opt) => `<option value="${opt}" ${orig === opt ? "selected" : ""}>${opt}</option>`).join("")}
          </select>
        </td>
        <td>
          <div class="suggest-wrap">
            <span class="suggest-tag">${esc(sug)}</span>
            <button type="button" class="btn btn-ghost btn-sm accept-one-btn" data-id="${esc(c.id)}">Use</button>
          </div>
        </td>
        <td class="reason-text">${esc(c.suggestionReason || "")}</td>
        <td contenteditable="true" data-field="notes">${esc(c.notes)}</td>
      </tr>
    `;
  }).join("");
}

function applyBulkCategory(categoryValue, matcherFn) {
  let updated = 0;
  contacts = contacts.map((c) => {
    if (!matcherFn(c)) return c;
    updated += 1;
    return {
      ...c,
      originalCategory: categoryValue,
      category: categoryValue,
      confidence: "Manual",
    };
  });
  saveContacts();
  render();
  toast(`Updated ${updated} contact(s) to "${categoryValue}".`);
}

function exportToExcel() {
  if (!contacts.length || !window.XLSX) return;
  const rows = contacts.map((c, i) => ({
    "#": i + 1,
    "Full Name": c.fullName,
    "Phones": c.phones.join(" | "),
    "Emails": c.emails.join(" | "),
    "Organization / Role": c.organization,
    "Source": c.source,
    "Original Category": c.originalCategory || c.category || "Other",
    "Suggested Category": c.suggestedCategory || "Other",
    "Signal / Reason": c.suggestionReason || "",
    "Notes": c.notes,
  }));

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(rows);
  ws["!cols"] = [
    { wch: 6 }, { wch: 26 }, { wch: 24 }, { wch: 28 },
    { wch: 26 }, { wch: 20 }, { wch: 22 }, { wch: 22 }, { wch: 30 }, { wch: 32 },
  ];
  XLSX.utils.book_append_sheet(wb, ws, "Contacts");
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.json_to_sheet(CATEGORIES.map((Category) => ({ Category }))),
    "Categories"
  );
  XLSX.writeFile(wb, `contacts-categorized-${new Date().toISOString().slice(0, 10)}.xlsx`);
  toast("Exported editable Excel workbook (.xlsx).");
}

function connectGoogle() {
  const clientId = $("googleClientIdInput").value.trim();
  if (!clientId) return toast("Enter a Google OAuth Client ID first.");
  if (!window.google?.accounts?.oauth2) return toast("Google Identity script still loading.");

  tokenClient = window.google.accounts.oauth2.initTokenClient({
    client_id: clientId,
    scope: "https://www.googleapis.com/auth/contacts.readonly",
    callback: async (resp) => {
      if (resp.error) return toast(`Google OAuth error: ${resp.error}`);
      const r = await fetch(
        "https://people.googleapis.com/v1/people/me/connections?personFields=names,phoneNumbers,emailAddresses,organizations,biographies&pageSize=200",
        { headers: { Authorization: `Bearer ${resp.access_token}` } }
      );
      if (!r.ok) return toast("Google Contacts fetch failed; verify OAuth test user/scope.");
      const data = await r.json();
      const mapped = (data.connections || []).map((p) => hydrateContact({
        id: crypto.randomUUID(),
        fullName: p.names?.[0]?.displayName || "Unnamed",
        phones: (p.phoneNumbers || []).map((x) => cleanPhone(x.value)).filter((x) => x.length >= 6),
        emails: (p.emailAddresses || []).map((x) => String(x.value || "").toLowerCase()).filter(isValidEmail),
        organization: [p.organizations?.[0]?.name, p.organizations?.[0]?.title].filter(Boolean).join(" • "),
        source: "Google Contacts",
        labels: [],
        notes: p.biographies?.[0]?.value || "",
        originalCategory: "Other",
        category: "Other",
        confidence: "Low",
      }));
      mergeContacts(mapped);
      toast(`Imported ${mapped.length} contacts from Google.`);
    },
  });
  tokenClient.requestAccessToken();
}

async function handleFiles(fileList) {
  const parsed = [];
  for (const f of fileList) {
    if (!/\.vcf$/i.test(f.name) && !/vcard/i.test(f.type)) continue;
    parsed.push(...parseVcfContacts(await f.text(), f.name));
  }
  if (!parsed.length) return toast("No valid .vcf contacts found in selected file(s).");
  mergeContacts(parsed);
  toast(`Imported ${parsed.length} contact(s).`);
}

$("vcfFileInput").addEventListener("change", (e) => handleFiles(e.target.files));
$("dropZone").addEventListener("dragover", (e) => { e.preventDefault(); $("dropZone").classList.add("is-dragover"); });
$("dropZone").addEventListener("dragleave", () => $("dropZone").classList.remove("is-dragover"));
$("dropZone").addEventListener("drop", (e) => { e.preventDefault(); $("dropZone").classList.remove("is-dragover"); handleFiles(e.dataTransfer.files); });

$("selectAllVisibleCb").addEventListener("change", (e) => {
  const vis = getFilteredContacts();
  if (e.target.checked) vis.forEach((c) => selectedIds.add(c.id));
  else vis.forEach((c) => selectedIds.delete(c.id));
  render();
});

$("contactsBody").addEventListener("change", (e) => {
  const tr = e.target.closest("tr");
  const id = tr?.dataset.id;
  if (!id) return;

  if (e.target.classList.contains("row-cb")) {
    if (e.target.checked) selectedIds.add(id);
    else selectedIds.delete(id);
    render();
    return;
  }

  if (e.target.classList.contains("row-select")) {
    const row = contacts.find((c) => c.id === id);
    if (!row) return;
    row.originalCategory = e.target.value;
    row.category = e.target.value;
    row.confidence = "Manual";
    saveContacts();
    render();
  }
});

$("contactsBody").addEventListener("click", (e) => {
  const btn = e.target.closest(".accept-one-btn");
  if (!btn) return;
  const id = btn.dataset.id;
  const row = contacts.find((c) => c.id === id);
  if (!row) return;
  row.originalCategory = row.suggestedCategory || "Other";
  row.category = row.originalCategory;
  row.confidence = "Manual";
  saveContacts();
  render();
  toast(`Applied suggestion "${row.originalCategory}" to ${row.fullName}.`);
});

$("contactsBody").addEventListener("blur", (e) => {
  const cell = e.target.closest("td[contenteditable]");
  if (!cell) return;
  const id = cell.closest("tr")?.dataset.id;
  const field = cell.dataset.field;
  const row = contacts.find((c) => c.id === id);
  if (!row || !field) return;

  const text = cell.textContent.trim();
  if (field === "phones") row.phones = text ? text.split("|").map(cleanPhone).filter((x) => x.length >= 6) : [];
  else if (field === "emails") row.emails = text ? text.split("|").map((x) => x.trim().toLowerCase()).filter(isValidEmail) : [];
  else row[field] = text;

  const updated = hydrateContact(row);
  contacts = contacts.map((c) => (c.id === id ? updated : c));
  saveContacts();
  render();
}, true);

$("applyBulkSelectedBtn").addEventListener("click", () => {
  if (!selectedIds.size) return;
  applyBulkCategory($("bulkCategorySelect").value, (c) => selectedIds.has(c.id));
});

$("applyBulkListBtn").addEventListener("click", () => {
  const tokens = new Set(
    $("bulkListInput").value.split(/[\s,;|]+/).map(normalizeLookupToken).filter(Boolean)
  );
  if (!tokens.size) return toast("Paste one or more phone numbers or emails first.");
  applyBulkCategory($("bulkCategorySelect").value, (c) => {
    const hay = [
      ...c.phones.map(normalizeLookupToken),
      ...c.emails.map(normalizeLookupToken),
      normalizeLookupToken(c.fullName),
    ];
    return hay.some((h) => h && tokens.has(h));
  });
});

$("acceptAllSuggestionsBtn").addEventListener("click", () => {
  let count = 0;
  contacts = contacts.map((c) => {
    if (c.confidence === "Low" || !c.suggestedCategory) return c;
    count += 1;
    return {
      ...c,
      originalCategory: c.suggestedCategory,
      category: c.suggestedCategory,
      confidence: "Manual",
    };
  });
  saveContacts();
  render();
  toast(`Accepted ${count} suggested category assignment(s).`);
});

$("searchInput").addEventListener("input", render);
$("categoryFilter").addEventListener("change", render);
$("suggestedFilter").addEventListener("change", render);
$("reclassifyBtn").addEventListener("click", () => {
  contacts = contacts.map((c) => hydrateContact({ ...c, confidence: "Low" }));
  saveContacts();
  render();
  toast("Re-evaluated email, phone, and organization signals.");
});
$("toggleScrollLimitBtn").addEventListener("click", () => {
  capAfter20 = !capAfter20;
  render();
});
$("themeToggleBtn").addEventListener("click", () => {
  const cur = document.body.getAttribute("data-theme") || "dark";
  setTheme(cur === "dark" ? "light" : "dark");
});
$("exportXlsxBtn").addEventListener("click", exportToExcel);
$("connectGoogleBtn").addEventListener("click", connectGoogle);
$("clearAllBtn").addEventListener("click", () => {
  contacts = [];
  selectedIds.clear();
  localStorage.removeItem(STORAGE_KEY);
  render();
  toast("Cleared local contacts.");
});

setTheme(localStorage.getItem(THEME_KEY) || "dark");
try {
  const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
  if (Array.isArray(saved)) contacts = saved.map(hydrateContact);
} catch (_) {}
render();
