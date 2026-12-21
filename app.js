const CATEGORIES = ["Close Friend", "Friend", "Professional Friend", "Family", "Relative", "Other"];
const STORAGE_KEY = "contactpulse_rows_v1";
let contacts = [];
let tokenClient = null;

const el = (id) => document.getElementById(id);

function showToast(msg) {
  const t = el("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => t.classList.add("hidden"), 3000);
}

function unfoldVcf(text) {
  return text.replace(/\r\n/g, "\n").replace(/\n[ \t]/g, "");
}

function unescapeVcf(val = "") {
  return val.replace(/\\n/gi, " ").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\").trim();
}

function parseVcfContacts(rawText, sourceName) {
  const cards = unfoldVcf(rawText).split(/BEGIN:VCARD/i).slice(1);
  return cards.map((card) => {
    const lines = card.split("\n");
    let fullName = "", org = "", notes = "";
    const phones = new Set(), emails = new Set();

    for (const line of lines) {
      const idx = line.indexOf(":");
      if (idx === -1) continue;
      const prop = line.slice(0, idx).toUpperCase();
      const val = unescapeVcf(line.slice(idx + 1));
      if (!val) continue;
      if (prop.startsWith("FN") && !fullName) fullName = val;
      else if (prop.startsWith("ORG")) org = val.replace(/;+/g, " • ");
      else if (prop.startsWith("NOTE")) notes = val;
      else if (prop.startsWith("TEL")) phones.add(val.replace(/\s+/g, ""));
      else if (prop.startsWith("EMAIL")) emails.add(val.toLowerCase());
    }

    if (!fullName && !phones.size && !emails.size) return null;
    const rec = {
      id: crypto.randomUUID(),
      fullName: fullName || [...emails][0] || [...phones][0] || "Unnamed",
      phones: [...phones],
      emails: [...emails],
      organization: org,
      source: `VCF: ${sourceName}`,
      labels: [],
      notes,
      category: "Other",
      confidence: "Low",
    };
    return classifyContact(rec);
  }).filter(Boolean);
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
  if (has(["bestie", "bro", "yaar", "close friend", "inner circle"])) {
    return { ...rec, category: "Close Friend", confidence: "Medium" };
  }
  if (has(["client", "vendor", "manager", "director", "founder", "hr", "pvt", "ltd", "corp", "office", "linkedin"])) {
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
  const q = el("searchInput").value.trim().toLowerCase();
  const cat = el("categoryFilter").value;
  const rows = contacts.filter((c) => {
    if (cat !== "ALL" && c.category !== cat) return false;
    if (!q) return true;
    return [c.fullName, c.organization, c.notes, c.category, ...c.phones, ...c.emails].join(" ").toLowerCase().includes(q);
  });

  el("kpiTotal").textContent = contacts.length;
  el("kpiInner").textContent = contacts.filter((c) => c.category === "Close Friend" || c.category === "Family").length;
  el("kpiPro").textContent = contacts.filter((c) => c.category === "Professional Friend").length;
  el("kpiReview").textContent = contacts.filter((c) => c.confidence === "Low").length;
  el("exportXlsxBtn").disabled = contacts.length === 0;

  const tbody = el("contactsBody");
  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="8" class="empty">No matching contacts.</td></tr>`;
    return;
  }

  tbody.innerHTML = rows.map((c) => `
    <tr data-id="${c.id}">
      <td contenteditable="true" data-field="fullName">${esc(c.fullName)}</td>
      <td contenteditable="true" data-field="phones">${esc(c.phones.join(" | "))}</td>
      <td contenteditable="true" data-field="emails">${esc(c.emails.join(" | "))}</td>
      <td contenteditable="true" data-field="organization">${esc(c.organization)}</td>
      <td>${esc(c.source)}</td>
      <td>
        <select class="cat-select">
          ${CATEGORIES.map((opt) => `<option value="${opt}" ${c.category === opt ? "selected" : ""}>${opt}</option>`).join("")}
        </select>
      </td>
      <td><span class="pill ${c.confidence.toLowerCase()}">${c.confidence}</span></td>
      <td contenteditable="true" data-field="notes">${esc(c.notes)}</td>
    </tr>
  `).join("");
}

function esc(s = "") {
  return String(s).replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
}

async function handleVcfFiles(fileList) {
  const parsed = [];
  for (const f of fileList) {
    const txt = await f.text();
    parsed.push(...parseVcfContacts(txt, f.name));
  }
  mergeContacts(parsed);
  showToast(`Imported ${parsed.length} contact(s) from VCF.`);
}

function exportXlsx() {
  const mainData = contacts.map((c) => ({
    Name: c.fullName,
    Phones: c.phones.join(" | "),
    Emails: c.emails.join(" | "),
    Organization: c.organization,
    Source: c.source,
    Labels: c.labels.join(", "),
    Category: c.category,
    Confidence: c.confidence,
    Notes: c.notes,
  }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(mainData), "Contacts");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(CATEGORIES.map((Category) => ({ Category }))), "Categories");
  XLSX.writeFile(wb, `contacts-${new Date().toISOString().slice(0, 10)}.xlsx`);
  showToast("Downloaded editable .xlsx workbook.");
}

function connectGoogle() {
  const clientId = el("googleClientIdInput").value.trim();
  if (!clientId) return showToast("Enter a Google OAuth Client ID first.");
  if (!window.google?.accounts?.oauth2) return showToast("Google Identity script still loading.");
  tokenClient = window.google.accounts.oauth2.initTokenClient({
    client_id: clientId,
    scope: "https://www.googleapis.com/auth/contacts.readonly",
    callback: async (resp) => {
      if (resp.error) return showToast(`Google OAuth error: ${resp.error}`);
      const r = await fetch("https://people.googleapis.com/v1/people/me/connections?personFields=names,phoneNumbers,emailAddresses,organizations,biographies&pageSize=200", {
        headers: { Authorization: `Bearer ${resp.access_token}` },
      });
      if (!r.ok) return showToast("Failed to fetch Google Contacts (check OAuth test users/scopes).");
      const data = await r.json();
      const mapped = (data.connections || []).map((p) => classifyContact({
        id: crypto.randomUUID(),
        fullName: p.names?.[0]?.displayName || "Unnamed",
        phones: (p.phoneNumbers || []).map((x) => x.value).filter(Boolean),
        emails: (p.emailAddresses || []).map((x) => x.value).filter(Boolean),
        organization: [p.organizations?.[0]?.name, p.organizations?.[0]?.title].filter(Boolean).join(" • "),
        source: "Google Contacts",
        labels: [],
        notes: p.biographies?.[0]?.value || "",
        category: "Other",
        confidence: "Low",
      }));
      mergeContacts(mapped);
      showToast(`Imported ${mapped.length} Google contacts.`);
    },
  });
  tokenClient.requestAccessToken();
}

el("vcfFileInput").addEventListener("change", (e) => handleVcfFiles(e.target.files));
el("dropZone").addEventListener("dragover", (e) => { e.preventDefault(); el("dropZone").classList.add("dragover"); });
el("dropZone").addEventListener("dragleave", () => el("dropZone").classList.remove("dragover"));
el("dropZone").addEventListener("drop", (e) => { e.preventDefault(); el("dropZone").classList.remove("dragover"); handleVcfFiles(e.dataTransfer.files); });
el("contactsBody").addEventListener("change", (e) => {
  if (!e.target.classList.contains("cat-select")) return;
  const id = e.target.closest("tr").dataset.id;
  const item = contacts.find((c) => c.id === id);
  if (item) { item.category = e.target.value; item.confidence = "Manual"; localStorage.setItem(STORAGE_KEY, JSON.stringify(contacts)); render(); }
});
el("contactsBody").addEventListener("blur", (e) => {
  const cell = e.target.closest("td[contenteditable]");
  if (!cell) return;
  const id = cell.closest("tr").dataset.id;
  const field = cell.dataset.field;
  const item = contacts.find((c) => c.id === id);
  if (!item) return;
  const val = cell.textContent.trim();
  if (field === "phones" || field === "emails") item[field] = val ? val.split("|").map((s) => s.trim()).filter(Boolean) : [];
  else item[field] = val;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(contacts));
}, true);
el("searchInput").addEventListener("input", render);
el("categoryFilter").addEventListener("change", render);
el("reclassifyBtn").addEventListener("click", () => { contacts = contacts.map((c) => classifyContact({ ...c, confidence: "Low" })); localStorage.setItem(STORAGE_KEY, JSON.stringify(contacts)); render(); showToast("Re-ran classification rules."); });
el("exportXlsxBtn").addEventListener("click", exportXlsx);
el("connectGoogleBtn").addEventListener("click", connectGoogle);
el("clearAllBtn").addEventListener("click", () => { contacts = []; localStorage.removeItem(STORAGE_KEY); render(); });
el("loadSampleBtn").addEventListener("click", () => {
  mergeContacts([
    classifyContact({ id: crypto.randomUUID(), fullName: "Aai", phones: ["+919800000001"], emails: [], organization: "", source: "Sample", labels: [], notes: "Mother", category: "Other", confidence: "Low" }),
    classifyContact({ id: crypto.randomUUID(), fullName: "Rohan Mehta", phones: ["+919800000002"], emails: ["rohan@acme.in"], organization: "Acme Logistics • Manager", source: "Sample", labels: [], notes: "Vendor contact", category: "Other", confidence: "Low" }),
  ]);
});

try { contacts = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]"); } catch (_) {}
render();
