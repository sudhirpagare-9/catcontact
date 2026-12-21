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

let contacts = [];
let capAfter20 = true;
let tokenClient = null;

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
    out.push(classifyContact({
      id: crypto.randomUUID(),
      fullName: fullName || [...emails][0] || [...phones][0],
      phones: [...phones],
      emails: [...emails],
      organization: org,
      source: `VCF: ${sourceName}`,
      labels: [],
      notes,
      category: "Other",
      confidence: "Low",
    }));
  }
  return out;
}

function classifyContact(rec) {
  if (rec.confidence === "Manual") return rec;
  const blob = [rec.fullName, rec.organization, rec.notes, ...(rec.labels || [])].join(" ").toLowerCase();
  const has = (list) => list.some((k) => new RegExp(`\\b${k}\\b`, "i").test(blob));

  if (has(["mom", "mother", "dad", "father", "wife", "husband", "spouse", "son", "daughter", "brother", "sister", "aai", "baba"])) {
    return { ...rec, category: "Family", confidence: "High" };
  }
  if (has(["uncle", "aunt", "cousin", "nephew", "niece", "mama", "kaka", "mavshi", "relative"])) {
    return { ...rec, category: "Relative", confidence: "High" };
  }
  if (has(["bestie", "close friend", "inner circle", "bro"])) {
    return { ...rec, category: "Close Friend", confidence: "Medium" };
  }
  if (has(["client", "vendor", "manager", "director", "founder", "hr", "pvt", "ltd", "corp", "office", "linkedin", "support", "helpline"])) {
    return { ...rec, category: "Professional Friend", confidence: "Medium" };
  }
  if (has(["friend", "buddy", "college", "school"])) {
    return { ...rec, category: "Friend", confidence: "Medium" };
  }
  return { ...rec, category: "Other", confidence: "Low" };
}

function mergeContacts(incoming) {
  const map = new Map();
  const keyOf = (c) => (c.emails[0] || c.phones[0] || c.fullName).toLowerCase().trim();

  for (const existing of contacts) map.set(keyOf(existing), existing);
  for (const item of incoming) {
    const k = keyOf(item);
    if (!map.has(k)) {
      map.set(k, item);
    } else {
      const prev = map.get(k);
      map.set(k, {
        ...prev,
        phones: [...new Set([...prev.phones, ...item.phones])],
        emails: [...new Set([...prev.emails, ...item.emails])],
        organization: prev.organization || item.organization,
        notes: [prev.notes, item.notes].filter(Boolean).join(" | "),
        labels: [...new Set([...prev.labels, ...item.labels])],
      });
    }
  }
  contacts = [...map.values()];
  localStorage.setItem(STORAGE_KEY, JSON.stringify(contacts));
  render();
}

function render() {
  const q = $("searchInput").value.trim().toLowerCase();
  const cat = $("categoryFilter").value;

  const filtered = contacts.filter((c) => {
    if (cat !== "ALL" && c.category !== cat) return false;
    if (!q) return true;
    return [c.fullName, c.organization, c.notes, c.category, c.source, ...c.phones, ...c.emails]
      .join(" ")
      .toLowerCase()
      .includes(q);
  });

  $("kpiTotal").textContent = contacts.length.toLocaleString();
  $("kpiInner").textContent = contacts.filter((c) => c.category === "Family" || c.category === "Close Friend").length.toLocaleString();
  $("kpiPro").textContent = contacts.filter((c) => c.category === "Professional Friend").length.toLocaleString();
  $("kpiReview").textContent = contacts.filter((c) => c.confidence === "Low").length.toLocaleString();
  $("exportXlsxBtn").disabled = contacts.length === 0;

  const scrollBox = $("tableScrollBox");
  const shouldCap = capAfter20 && filtered.length > CAP_LIMIT;
  scrollBox.classList.toggle("is-capped", shouldCap);
  scrollBox.classList.toggle("is-expanded", !shouldCap);
  $("toggleScrollLimitBtn").textContent = capAfter20 ? `Window: ${CAP_LIMIT} Rows (Scroll)` : "Window: All Rows";
  $("visibleCountLabel").textContent = shouldCap
    ? `Showing ${filtered.length} matched (scroll box after ${CAP_LIMIT} rows)`
    : `Showing ${filtered.length} of ${contacts.length} contacts`;

  const tbody = $("contactsBody");
  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="9" class="empty">No matching contacts found.</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered.map((c, idx) => `
    <tr data-id="${esc(c.id)}">
      <td>${idx + 1}</td>
      <td contenteditable="true" data-field="fullName">${esc(c.fullName)}</td>
      <td contenteditable="true" data-field="phones">${esc(c.phones.join(" | "))}</td>
      <td contenteditable="true" data-field="emails">${esc(c.emails.join(" | "))}</td>
      <td contenteditable="true" data-field="organization">${esc(c.organization)}</td>
      <td>${esc(c.source)}</td>
      <td>
        <select class="row-select">
          ${CATEGORIES.map((opt) => `<option value="${opt}" ${c.category === opt ? "selected" : ""}>${opt}</option>`).join("")}
        </select>
      </td>
      <td><span class="pill ${esc(c.confidence.toLowerCase())}">${esc(c.confidence)}</span></td>
      <td contenteditable="true" data-field="notes">${esc(c.notes)}</td>
    </tr>
  `).join("");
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
    "Category": c.category,
    "Confidence": c.confidence,
    "Notes": c.notes,
  }));

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(rows);
  ws["!cols"] = [
    { wch: 6 }, { wch: 26 }, { wch: 24 }, { wch: 28 },
    { wch: 26 }, { wch: 20 }, { wch: 22 }, { wch: 13 }, { wch: 32 },
  ];
  XLSX.utils.book_append_sheet(wb, ws, "Contacts");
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
      const mapped = (data.connections || []).map((p) => classifyContact({
        id: crypto.randomUUID(),
        fullName: p.names?.[0]?.displayName || "Unnamed",
        phones: (p.phoneNumbers || []).map((x) => cleanPhone(x.value)).filter((x) => x.length >= 6),
        emails: (p.emailAddresses || []).map((x) => String(x.value || "").toLowerCase()).filter(isValidEmail),
        organization: [p.organizations?.[0]?.name, p.organizations?.[0]?.title].filter(Boolean).join(" • "),
        source: "Google Contacts",
        labels: [],
        notes: p.biographies?.[0]?.value || "",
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

$("contactsBody").addEventListener("change", (e) => {
  if (!e.target.classList.contains("row-select")) return;
  const id = e.target.closest("tr")?.dataset.id;
  const row = contacts.find((c) => c.id === id);
  if (!row) return;
  row.category = e.target.value;
  row.confidence = "Manual";
  localStorage.setItem(STORAGE_KEY, JSON.stringify(contacts));
  render();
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
  localStorage.setItem(STORAGE_KEY, JSON.stringify(contacts));
}, true);

$("searchInput").addEventListener("input", render);
$("categoryFilter").addEventListener("change", render);
$("reclassifyBtn").addEventListener("click", () => {
  contacts = contacts.map((c) => classifyContact({ ...c, confidence: "Low" }));
  localStorage.setItem(STORAGE_KEY, JSON.stringify(contacts));
  render();
  toast("Re-ran categorization rules.");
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
  localStorage.removeItem(STORAGE_KEY);
  render();
  toast("Cleared local contacts.");
});

setTheme(localStorage.getItem(THEME_KEY) || "dark");
try {
  const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
  if (Array.isArray(saved)) contacts = saved;
} catch (_) {}
render();
