import { auth, googleProvider, db } from "./firebase.js";
import {
  onAuthStateChanged, signInWithPopup, signOut
} from "https://www.gstatic.com/firebasejs/13.1.0/firebase-auth.js";
import {
  collection, addDoc, doc, updateDoc, deleteDoc, onSnapshot,
  query, orderBy, serverTimestamp, getDoc, getDocs, setDoc, writeBatch
} from "https://www.gstatic.com/firebasejs/13.1.0/firebase-firestore.js";

const $ = (id) => document.getElementById(id);
const startupView = $("startupView");
const loginView = $("loginView");
const appView = $("appView");
const dashboardSkeleton = $("dashboardSkeleton");
const dashboardContent = $("dashboardContent");
const transactionDialog = $("transactionDialog");
const reportDialog = $("reportDialog");
const confirmDialog = $("confirmDialog");
const saveMonthDialog = $("saveMonthDialog");
const savedDetailsDialog = $("savedDetailsDialog");

let currentUser = null;
let transactions = [];
let savedLists = [];
let savedListListener = null;
let activeSavedDetails = null;
let savingMonth = false;
let stopListening = null;
let toastTimer = null;
let lastSyncedAt = null;
let dataLoadFailed = false;
let isSaving = false;
let confirmResolver = null;

const money = (value) => new Intl.NumberFormat("en-IN", {
  style: "currency", currency: "INR", maximumFractionDigits: 2
}).format(Number(value) || 0);

const localDate = (date = new Date()) => {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
};
const currentMonth = () => localDate().slice(0, 7);
const selectedMonth = () => $("monthFilter").value || currentMonth();
const activeTransactions = () => transactions.filter(t => !t.archived);
const monthTransactions = (month = selectedMonth()) => activeTransactions().filter(t => (t.date || "").slice(0, 7) === month);
const sum = (items, type) => items
  .filter(t => t.type === type)
  .reduce((total, t) => total + (Number(t.amount) || 0), 0);
const escapeHtml = (value = "") => String(value).replace(/[&<>"']/g, c => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
}[c]));

function monthTitle(month) {
  const parsed = new Date(`${month}-01T12:00:00`);
  return Number.isNaN(parsed.getTime())
    ? month
    : parsed.toLocaleDateString("en-IN", { month: "long", year: "numeric" });
}

function setMessage(id, text, isError = false) {
  const el = $(id);
  el.textContent = text;
  el.classList.toggle("error", isError);
}

function showToast(message, type = "success") {
  const region = $("toastRegion");
  region.innerHTML = "";
  const toast = document.createElement("div");
  toast.className = `toast ${type === "error" ? "toast-error" : "toast-success"}`;
  toast.textContent = message;
  region.append(toast);
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toast.remove(), 3600);
}

function showConfirm({ title, message, confirmText = "Confirm", danger = true }) {
  if (confirmResolver) settleConfirm(false);
  $("confirmTitle").textContent = title;
  $("confirmMessage").textContent = message;
  $("confirmAcceptBtn").textContent = confirmText;
  $("confirmAcceptBtn").classList.toggle("danger", danger);
  return new Promise(resolve => {
    confirmResolver = resolve;
    confirmDialog.showModal();
    $("confirmCancelBtn").focus();
  });
}

function settleConfirm(accepted) {
  if (!confirmResolver) return;
  const resolve = confirmResolver;
  confirmResolver = null;
  if (confirmDialog.open) confirmDialog.close();
  resolve(accepted);
}

$("confirmCancelBtn").addEventListener("click", () => settleConfirm(false));
$("confirmAcceptBtn").addEventListener("click", () => settleConfirm(true));
confirmDialog.addEventListener("cancel", event => {
  event.preventDefault();
  settleConfirm(false);
});
confirmDialog.addEventListener("click", event => {
  if (event.target === confirmDialog) settleConfirm(false);
});

// Show the CREDS intro once per browser session. The Firebase auth flow continues underneath.
const introScreen = $("introScreen");
let showIntro = true;
try {
  showIntro = sessionStorage.getItem("creds-intro-seen") !== "1";
  if (showIntro) sessionStorage.setItem("creds-intro-seen", "1");
} catch { /* If storage is unavailable, show the intro for this page load. */ }
if (introScreen) {
  if (showIntro) {
    window.setTimeout(() => {
      introScreen.classList.add("intro-dismissed");
      window.setTimeout(() => introScreen.remove(), 450);
    }, 1750);
  } else {
    introScreen.remove();
  }
}

function setTheme(theme) {
  const safeTheme = theme === "dark" ? "dark" : "light";
  document.documentElement.dataset.theme = safeTheme;
  try { localStorage.setItem("creds-theme", safeTheme); } catch { /* Theme remains active for this session. */ }
  $("themeBtn").textContent = safeTheme === "dark" ? "☀" : "◐";
  $("themeBtn").title = safeTheme === "dark" ? "Switch to light theme" : "Switch to dark theme";
  $("themeBtn").setAttribute("aria-label", $("themeBtn").title);
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.content = safeTheme === "dark" ? "#171b18" : "#f6f7f4";
}

let savedTheme = "light";
try { savedTheme = localStorage.getItem("creds-theme") || "light"; } catch { /* Use the default theme. */ }
setTheme(savedTheme);
$("themeBtn").addEventListener("click", () => {
  setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
});

function showStartup() {
  startupView.classList.remove("hidden");
  loginView.classList.add("hidden");
  appView.classList.add("hidden");
}
function showLogin() {
  startupView.classList.add("hidden");
  loginView.classList.remove("hidden");
  appView.classList.add("hidden");
}
function showApp() {
  startupView.classList.add("hidden");
  loginView.classList.add("hidden");
  appView.classList.remove("hidden");
}
function setDashboardLoading(isLoading) {
  dashboardSkeleton.classList.toggle("hidden", !isLoading);
  dashboardContent.classList.toggle("hidden", isLoading);
}

function setConnectionStatus(state, syncLabel) {
  const dot = $("connectionDot");
  const text = $("connectionText");
  dot.classList.remove("is-online", "is-offline", "is-syncing");
  if (state === "offline") {
    dot.classList.add("is-offline");
    text.textContent = "Offline";
    $("syncText").textContent = "Showing saved data when available";
    return;
  }
  if (state === "syncing") {
    dot.classList.add("is-syncing");
    text.textContent = "Connecting";
    $("syncText").textContent = syncLabel || "Syncing your records…";
    return;
  }
  dot.classList.add("is-online");
  text.textContent = "Online";
  $("syncText").textContent = syncLabel || (lastSyncedAt
    ? `Last synced ${lastSyncedAt.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })}`
    : "Connected");
}

window.addEventListener("offline", () => setConnectionStatus("offline"));
window.addEventListener("online", () => setConnectionStatus("syncing", "Connection restored; syncing…"));

function populateMonthOptions() {
  const select = $("monthFilter");
  const keepValue = select.value || currentMonth();
  const months = new Set([currentMonth(), keepValue]);
  for (const transaction of activeTransactions()) {
    const month = String(transaction.date || "").slice(0, 7);
    if (/^\d{4}-\d{2}$/.test(month)) months.add(month);
  }
  const sorted = [...months].sort((a, b) => b.localeCompare(a));
  select.innerHTML = sorted.map(month =>
    `<option value="${escapeHtml(month)}">${escapeHtml(monthTitle(month))}</option>`
  ).join("");
  select.value = sorted.includes(keepValue) ? keepValue : currentMonth();
  if (!select.value && sorted.length) select.value = sorted[0];
}

$("loginBtn").addEventListener("click", async () => {
  const button = $("loginBtn");
  button.disabled = true;
  $("loginSpinner").classList.remove("hidden");
  $("loginButtonText").textContent = "Opening Google…";
  setMessage("loginMessage", "");
  try {
    await signInWithPopup(auth, googleProvider);
  } catch (error) {
    const message = error.code === "auth/popup-blocked"
      ? "Your browser blocked the sign-in window. Allow pop-ups and try again."
      : error.code === "auth/unauthorized-domain"
        ? "This website domain is not authorised in Firebase Authentication."
        : error.message || "Could not sign in. Please try again.";
    setMessage("loginMessage", message, true);
  } finally {
    button.disabled = false;
    $("loginSpinner").classList.add("hidden");
    $("loginButtonText").textContent = "Continue with Google";
  }
});

async function performLogout() {
  try {
    await signOut(auth);
  } catch (error) {
    showToast(error.message || "Could not sign out.", "error");
  }
}

$("settingsBtn").addEventListener("click", () => {
  $("dashboardPage").classList.add("hidden");
  $("settingsPage").classList.remove("hidden");
  renderSavedLists();
  window.scrollTo({ top: 0, behavior: "smooth" });
});
$("settingsBackBtn").addEventListener("click", () => {
  $("settingsPage").classList.add("hidden");
  $("dashboardPage").classList.remove("hidden");
  window.scrollTo({ top: 0, behavior: "smooth" });
});
$("settingsLogoutBtn").addEventListener("click", performLogout);

$("logoutBtn").addEventListener("click", async () => {
  const button = $("logoutBtn");
  button.disabled = true;
  button.textContent = "Signing out…";
  await performLogout();
  button.disabled = false;
  button.textContent = "Sign out";
});

// Auth resolution is separate from Firestore loading so the app never flashes
// another account's data while Firebase restores the current session.
showStartup();
onAuthStateChanged(auth, user => {
  if (stopListening) {
    stopListening();
    stopListening = null;
  }
  if (savedListListener) {
    savedListListener();
    savedListListener = null;
  }

  currentUser = user || null;
  savedLists = [];
  transactions = [];
  dataLoadFailed = false;
  lastSyncedAt = null;

  if (!user) {
    setDashboardLoading(false);
    showLogin();
    $("logoutBtn").disabled = false;
    $("logoutBtn").textContent = "Sign out";
    $("settingsPage").classList.add("hidden");
    $("dashboardPage").classList.remove("hidden");
    $("transactionRows").innerHTML = '<tr><td colspan="5" class="empty-state">Sign in to load your transactions.</td></tr>';
    setConnectionStatus(navigator.onLine ? "syncing" : "offline", "Sign in to continue");
    return;
  }

  showApp();
  setDashboardLoading(true);
  setConnectionStatus(navigator.onLine ? "syncing" : "offline", "Loading your transactions…");
  $("userName").textContent = user.displayName || user.email || "";
  $("settingsName").textContent = user.displayName || "CREDS user";
  $("settingsEmail").textContent = user.email || "";
  $("settingsAvatarFallback").textContent = (user.displayName || user.email || "C").trim().charAt(0).toUpperCase();
  const settingsPhoto = $("settingsPhoto");
  if (user.photoURL) {
    settingsPhoto.src = user.photoURL;
    settingsPhoto.classList.remove("hidden");
    $("settingsAvatarFallback").classList.add("hidden");
    settingsPhoto.onerror = () => {
      settingsPhoto.classList.add("hidden");
      $("settingsAvatarFallback").classList.remove("hidden");
    };
  } else {
    settingsPhoto.removeAttribute("src");
    settingsPhoto.classList.add("hidden");
    $("settingsAvatarFallback").classList.remove("hidden");
  }
  const photo = $("userPhoto");
  if (user.photoURL) {
    photo.src = user.photoURL;
    photo.classList.remove("hidden");
    photo.onerror = () => photo.classList.add("hidden");
  } else {
    photo.removeAttribute("src");
    photo.classList.add("hidden");
  }
  $("monthFilter").value = currentMonth();
  $("searchInput").value = "";
  $("settingsPage").classList.add("hidden");
  $("dashboardPage").classList.remove("hidden");
  listenToTransactions();
  listenToSavedLists();
}, error => {
  showLogin();
  setMessage("loginMessage", error.message || "Could not restore your sign-in session.", true);
});

function listenToTransactions() {
  if (!currentUser) return;
  // V1/V2 compatibility: keep the exact collection path and transaction shape.
  const ref = collection(db, "users", currentUser.uid, "transactions");
  const q = query(ref, orderBy("date", "desc"));

  stopListening = onSnapshot(q, { includeMetadataChanges: true }, snapshot => {
    transactions = snapshot.docs.map(item => ({ id: item.id, ...item.data() }));
    dataLoadFailed = false;
    populateMonthOptions();
    setDashboardLoading(false);
    render();
    setMessage("dataMessage", "");

    if (!navigator.onLine) {
      setConnectionStatus("offline");
    } else if (snapshot.metadata.fromCache) {
      setConnectionStatus("online", "Showing saved data; waiting for server sync");
    } else {
      lastSyncedAt = new Date();
      setConnectionStatus("online", `Synced ${lastSyncedAt.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })}`);
    }
  }, error => {
    dataLoadFailed = true;
    setDashboardLoading(false);
    render();
    if (error.code === "permission-denied") {
      setMessage("dataMessage", "Firebase denied access to this account. Check that Firestore Rules allow this user to read users/{uid}/transactions.", true);
    } else {
      setMessage("dataMessage", `Could not load transactions: ${error.message || "Please check your connection."}`, true);
    }
    setConnectionStatus(navigator.onLine ? "online" : "offline", "Data could not be refreshed");
  });
}

function render() {
  if (dataLoadFailed) {
    $("transactionRows").innerHTML = '<tr><td colspan="5" class="empty-state">Transactions could not be loaded. Check the message below and try refreshing the page.</td></tr>';
    return;
  }

  // Archived transactions remain in the all-time balance; only active entries
  // appear in the dashboard table and monthly active totals.
  const totalPurchases = sum(transactions, "purchase");
  const totalPayments = sum(transactions, "payment");
  const active = activeTransactions();
  const monthItems = monthTransactions();
  const purchases = sum(monthItems, "purchase");
  const payments = sum(monthItems, "payment");

  $("totalBalance").textContent = money(totalPurchases - totalPayments);
  $("monthPurchases").textContent = money(purchases);
  $("monthPayments").textContent = money(payments);
  $("reportPurchases").textContent = money(purchases);
  $("reportPayments").textContent = money(payments);
  $("reportNet").textContent = money(purchases - payments);
  $("reportMonthLabel").textContent = monthTitle(selectedMonth());
  $("reportDialogMessage").textContent = `Selected month: ${monthTitle(selectedMonth())}`;

  const term = $("searchInput").value.trim().toLowerCase();
  const visible = [...active]
    .filter(t => `${t.description || ""} ${t.type || ""} ${t.date || ""}`.toLowerCase().includes(term))
    .sort((a, b) => (b.date || "").localeCompare(a.date || ""));

  if (!transactions.length) {
    $("transactionRows").innerHTML = `
      <tr><td colspan="5" class="empty-state">
        <span class="empty-state-icon" aria-hidden="true">＋</span>
        <strong>No transactions yet</strong>
        <span>Add your first purchase or payment to get started.</span>
      </td></tr>`;
    return;
  }
  if (!visible.length) {
    $("transactionRows").innerHTML = '<tr><td colspan="5" class="empty-state">No matching transactions. Try another search.</td></tr>';
    return;
  }

  $("transactionRows").innerHTML = visible.map(t => `
    <tr data-month="${escapeHtml(String(t.date || "").slice(0, 7))}">
      <td>${escapeHtml(formatDate(t.date))}${t.originalDate ? `<small class="original-date">Original: ${escapeHtml(formatDate(t.originalDate))}</small>` : ""}</td>
      <td>${escapeHtml(t.description || (t.type === "payment" ? "Payment" : "Purchase"))}</td>
      <td><span class="type-pill">${t.type === "payment" ? "Payment" : "Purchase"}</span></td>
      <td class="right ${t.type === "payment" ? "amount-payment" : "amount-purchase"}">${t.type === "payment" ? "− " : "+ "}${money(Number(t.amount))}</td>
      <td class="right"><span class="row-actions">
        <button type="button" data-edit="${escapeHtml(t.id)}" aria-label="Edit transaction">Edit</button>
        <button type="button" class="delete" data-delete="${escapeHtml(t.id)}" aria-label="Delete transaction">Delete</button>
      </span></td>
    </tr>`).join("");
}

function formatDate(value) {
  if (!value) return "—";
  const parsed = new Date(`${value}T12:00:00`);
  return Number.isNaN(parsed.getTime())
    ? value
    : parsed.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
}

$("monthFilter").addEventListener("change", () => {
  render();
});
$("searchInput").addEventListener("input", render);

function openEntry(type, transaction = null) {
  $("transactionForm").reset();
  $("editId").value = transaction?.id || "";
  $("entryType").value = transaction?.type || type;
  $("entryAmount").value = transaction?.amount ?? "";
  $("entryDate").value = transaction?.date || localDate();
  $("entryDescription").value = transaction?.description || "";
  const editing = !!transaction;
  $("dialogEyebrow").textContent = editing ? "EDIT ENTRY" : "NEW ENTRY";
  $("dialogTitle").textContent = editing ? "Edit transaction" : (type === "payment" ? "Record payment" : "Add purchase");
  $("saveButtonText").textContent = editing ? "Save changes" : "Save entry";
  $("saveSpinner").classList.add("hidden");
  $("saveEntryBtn").disabled = false;
  isSaving = false;
  setMessage("formMessage", "");
  transactionDialog.showModal();
  $("entryAmount").focus();
}

$("addPurchaseBtn").addEventListener("click", () => openEntry("purchase"));
$("addPaymentBtn").addEventListener("click", () => openEntry("payment"));
$("closeDialogBtn").addEventListener("click", () => { if (!isSaving) transactionDialog.close(); });
$("cancelDialogBtn").addEventListener("click", () => { if (!isSaving) transactionDialog.close(); });
transactionDialog.addEventListener("cancel", event => {
  if (isSaving) event.preventDefault();
});

$("transactionForm").addEventListener("submit", async event => {
  event.preventDefault();
  if (isSaving || !currentUser) return;

  const amount = Number($("entryAmount").value);
  if (!Number.isFinite(amount) || amount <= 0) {
    setMessage("formMessage", "Enter an amount greater than zero.", true);
    return;
  }
  const record = {
    type: $("entryType").value,
    amount: Math.round(amount * 100) / 100,
    date: $("entryDate").value,
    description: $("entryDescription").value.trim(),
    updatedAt: serverTimestamp()
  };
  if (!record.date) {
    setMessage("formMessage", "Choose a date.", true);
    return;
  }

  isSaving = true;
  const saveButton = $("saveEntryBtn");
  saveButton.disabled = true;
  $("saveSpinner").classList.remove("hidden");
  $("saveButtonText").textContent = "Saving…";
  setMessage("formMessage", "Saving your entry…");

  try {
    const ref = collection(db, "users", currentUser.uid, "transactions");
    const id = $("editId").value;
    if (id) {
      await updateDoc(doc(ref, id), record);
      showToast("Transaction updated.");
    } else {
      await addDoc(ref, { ...record, createdAt: serverTimestamp() });
      showToast(record.type === "payment" ? "Payment recorded." : "Purchase added.");
    }
    transactionDialog.close();
  } catch (error) {
    const message = error.code === "permission-denied"
      ? "Firebase blocked this change. Please check your Firestore Rules."
      : error.message || "Could not save this entry. Please try again.";
    setMessage("formMessage", message, true);
  } finally {
    isSaving = false;
    saveButton.disabled = false;
    $("saveSpinner").classList.add("hidden");
    $("saveButtonText").textContent = $("editId").value ? "Save changes" : "Save entry";
  }
});

$("transactionRows").addEventListener("click", async event => {
  const clickedButton = event.target.closest("button");
  const editId = clickedButton?.dataset.edit;
  const deleteId = clickedButton?.dataset.delete;
  if (editId) {
    const found = transactions.find(t => t.id === editId);
    if (found) openEntry(found.type, found);
  }
  if (deleteId) {
    const found = transactions.find(t => t.id === deleteId);
    if (!found || !currentUser) return;
    const label = found.description || found.type;
    const confirmed = await showConfirm({
      title: "Delete transaction?",
      message: `Delete “${label}” for ${money(found.amount)}? This cannot be undone.`,
      confirmText: "Delete entry",
      danger: true
    });
    if (!confirmed) return;
    clickedButton.disabled = true;
    try {
      await deleteDoc(doc(db, "users", currentUser.uid, "transactions", deleteId));
      showToast("Transaction deleted.");
    } catch (error) {
      showToast(error.code === "permission-denied"
        ? "Firebase blocked deletion. Check your Firestore Rules."
        : (error.message || "Could not delete transaction."), "error");
      clickedButton.disabled = false;
    }
  }
});


function savedMonthsRef() {
  return collection(db, "users", currentUser.uid, "savedMonths");
}
function savedMonthRef(month) {
  return doc(db, "users", currentUser.uid, "savedMonths", month);
}
function savedRecordsRef(month) {
  return collection(db, "users", currentUser.uid, "savedMonths", month, "records");
}
function listenToSavedLists() {
  if (!currentUser) return;
  savedListListener = onSnapshot(savedMonthsRef(), snapshot => {
    savedLists = snapshot.docs.map(item => ({ id: item.id, ...item.data() }))
      .sort((a, b) => (b.month || b.id).localeCompare(a.month || a.id));
    renderSavedLists();
  }, error => {
    setMessage("savedListsMessage",
      error.code === "permission-denied"
        ? "Saved Lists access was denied. Publish the updated Firestore Rules from README.md."
        : (error.message || "Could not load Saved Lists."),
      true
    );
  });
}
function renderSavedLists() {
  const container = $("savedListsContainer");
  if (!container) return;
  if (!savedLists.length) {
    container.innerHTML = '<div class="saved-empty"><span class="saved-empty-icon">▤</span><strong>No saved lists yet</strong><p>Use “Add all list” to save a month here.</p></div>';
    return;
  }
  container.innerHTML = savedLists.map(item => {
    const status = item.status === "archived" ? "Archived" :
      item.status === "restored" ? "Restored" :
      item.status === "ready-to-clear" ? "Needs finishing" :
      item.status === "saved" ? "Saved copy" : "Needs retry";
    const badgeClass = item.status === "archived" ? "saved-badge archived" : "saved-badge";
    const outstanding = Number(item.purchases || 0) - Number(item.payments || 0);
    return `<article class="saved-list-item">
      <div class="saved-list-top">
        <div><h3>${escapeHtml(monthTitle(item.month || item.id))}</h3><span class="${badgeClass}">${status}</span></div>
        <strong>${escapeHtml(money(outstanding))}</strong>
      </div>
      <div class="saved-list-totals">
        <span>Purchases <b>${escapeHtml(money(item.purchases))}</b></span>
        <span>Payments <b>${escapeHtml(money(item.payments))}</b></span>
      </div>
      <p class="muted small-text">${item.status === "restored" ? "Restored to the active dashboard; this saved copy remains available." : item.mode === "copy" ? "Original transactions remain active." : "Saved records are excluded from the active list."}</p>
      <div class="saved-list-actions">
        <button type="button" class="button secondary" data-view-saved="${escapeHtml(item.id)}">View details</button>
        ${item.status === "archived" ? `<button type="button" class="button primary" data-restore-saved="${escapeHtml(item.id)}">Restore</button>` : ""}
        ${item.status === "ready-to-clear" ? `<button type="button" class="button primary" data-finish-archive="${escapeHtml(item.id)}">Finish clearing</button>` : ""}
        ${item.status === "saving" || item.status === "saving-copy" ? `<button type="button" class="button primary" data-retry-saved="${escapeHtml(item.id)}">Retry save</button>` : ""}
      </div>
    </article>`;
  }).join("");
}
function activeMonths() {
  return [...new Set(activeTransactions().map(t => String(t.date || "").slice(0, 7)).filter(m => /^\d{4}-\d{2}$/.test(m)))]
    .sort((a, b) => b.localeCompare(a));
}
function updateSaveMonthPreview() {
  const month = $("saveMonthSelect").value;
  const items = activeTransactions().filter(t => (t.date || "").slice(0, 7) === month);
  const purchases = sum(items, "purchase");
  const payments = sum(items, "payment");
  $("saveMonthTotals").innerHTML = `
    <div><span>Purchases</span><strong>${escapeHtml(money(purchases))}</strong></div>
    <div><span>Payments</span><strong>${escapeHtml(money(payments))}</strong></div>
    <div><span>Outstanding</span><strong>${escapeHtml(money(purchases - payments))}</strong></div>
    <p class="muted small-text">${items.length} active transaction(s) will be included.</p>`;
}
function openSaveMonthDialog() {
  const months = activeMonths();
  if (!months.length) {
    showToast("There are no active transactions to save.", "error");
    return;
  }
  $("saveMonthSelect").innerHTML = months.map(month =>
    `<option value="${escapeHtml(month)}">${escapeHtml(monthTitle(month))}</option>`
  ).join("");
  $("saveMonthMessage").textContent = "";
  updateSaveMonthPreview();
  saveMonthDialog.showModal();
}
$("addSavedListBtn").addEventListener("click", openSaveMonthDialog);
$("saveMonthSelect").addEventListener("change", updateSaveMonthPreview);
$("closeSaveMonthBtn").addEventListener("click", () => saveMonthDialog.close());
$("cancelSaveMonthBtn").addEventListener("click", () => saveMonthDialog.close());
saveMonthDialog.addEventListener("click", event => {
  if (event.target === saveMonthDialog) saveMonthDialog.close();
});

async function writeArchiveRecords(month, items) {
  const records = savedRecordsRef(month);
  // Firestore batches are capped below 500 writes.
  for (let offset = 0; offset < items.length; offset += 400) {
    const batch = writeBatch(db);
    for (const item of items.slice(offset, offset + 400)) {
      const { id, ...data } = item;
      batch.set(doc(records, id), { ...data, originalId: id });
    }
    await batch.commit();
  }
}
async function setArchivedFlags(month, items) {
  for (let offset = 0; offset < items.length; offset += 400) {
    const batch = writeBatch(db);
    for (const item of items.slice(offset, offset + 400)) {
      batch.update(doc(db, "users", currentUser.uid, "transactions", item.id), {
        archived: true,
        archiveMonth: month,
        archivedAt: serverTimestamp()
      });
    }
    await batch.commit();
  }
}
async function saveMonth(mode) {
  if (!currentUser || savingMonth) return;
  const month = $("saveMonthSelect").value;
  const items = activeTransactions().filter(t => (t.date || "").slice(0, 7) === month);
  if (!items.length) {
    setMessage("saveMonthMessage", "There are no active transactions for this month.", true);
    return;
  }
  savingMonth = true;
  $("saveOnlyBtn").disabled = true;
  $("saveAndClearBtn").disabled = true;
  setMessage("saveMonthMessage", "Saving records securely…");
  try {
    const monthRef = savedMonthRef(month);
    const existing = await getDoc(monthRef);
    if (existing.exists()) {
      setMessage("saveMonthMessage", "A saved list already exists for this month. Open it from Saved Lists instead of creating a duplicate.", true);
      return;
    }
    const purchases = sum(items, "purchase");
    const payments = sum(items, "payment");
    const metadata = {
      month,
      mode,
      status: mode === "archive" ? "saving" : "saving-copy",
      count: items.length,
      purchases,
      payments,
      outstanding: purchases - payments,
      savedAt: serverTimestamp(),
      savedBy: currentUser.uid
    };
    await setDoc(monthRef, metadata);
    await writeArchiveRecords(month, items);
    if (mode === "copy") {
      await updateDoc(monthRef, { status: "saved" });
      showToast(`${monthTitle(month)} saved. Active transactions were kept.`);
    } else {
      await updateDoc(monthRef, { status: "ready-to-clear" });
      await setArchivedFlags(month, items);
      await updateDoc(monthRef, { status: "archived" });
      showToast(`${monthTitle(month)} archived. Its balance remains in your all-time total.`);
    }
    saveMonthDialog.close();
  } catch (error) {
    showToast(error.code === "permission-denied"
      ? "Firestore blocked Saved Lists. Publish the updated rules in README.md."
      : (error.message || "Could not save this month."), "error");
    setMessage("saveMonthMessage", "The saved copy is retained if it was created. Check Saved Lists for a recovery action.", true);
  } finally {
    savingMonth = false;
    $("saveOnlyBtn").disabled = false;
    $("saveAndClearBtn").disabled = false;
  }
}
$("saveOnlyBtn").addEventListener("click", () => saveMonth("copy"));
$("saveAndClearBtn").addEventListener("click", async () => {
  const month = $("saveMonthSelect").value;
  const items = activeTransactions().filter(t => (t.date || "").slice(0, 7) === month);
  const net = sum(items, "purchase") - sum(items, "payment");
  const accepted = await showConfirm({
    title: "Save and clear this month?",
    message: `${monthTitle(month)} has ${items.length} transaction(s) and an outstanding balance of ${money(net)}. The records will be archived, removed from the active list, and kept in your all-time balance. You can restore them later.`,
    confirmText: "Save and clear",
    danger: true
  });
  if (accepted) await saveMonth("archive");
});

async function readSavedRecords(month) {
  const snapshot = await getDocs(savedRecordsRef(month));
  return snapshot.docs.map(item => ({ id: item.id, ...item.data() }))
    .sort((a, b) => (a.date || "").localeCompare(b.date || ""));
}
function renderSavedDetails(meta, records) {
  const rows = records.map(item => `<tr>
    <td>${escapeHtml(formatDate(item.date))}</td>
    <td>${escapeHtml(item.description || (item.type === "payment" ? "Payment" : "Purchase"))}</td>
    <td>${item.type === "payment" ? "Payment" : "Purchase"}</td>
    <td class="right">${escapeHtml(money(item.amount))}</td>
  </tr>`).join("");
  $("savedDetailsTitle").textContent = monthTitle(meta.month || meta.id);
  $("savedDetailsContent").innerHTML = `
    <div class="saved-detail-summary">
      <div><span>Purchases</span><strong>${escapeHtml(money(meta.purchases))}</strong></div>
      <div><span>Payments</span><strong>${escapeHtml(money(meta.payments))}</strong></div>
      <div><span>Outstanding</span><strong>${escapeHtml(money(meta.outstanding))}</strong></div>
    </div>
    <div class="saved-record-table"><table><thead><tr><th>Date</th><th>Details</th><th>Type</th><th class="right">Amount</th></tr></thead><tbody>${rows || '<tr><td colspan="4">No saved records.</td></tr>'}</tbody></table></div>
    <p class="muted small-text">${meta.mode === "archive" ? "Archived records are kept in your overall outstanding balance." : "This is a saved copy; the original transactions remain active."}</p>`;
  const restoreButton = $("savedDetailsRestoreBtn");
  restoreButton.classList.toggle("hidden", meta.mode !== "archive" || meta.status !== "archived");
  restoreButton.textContent = "Restore to current dashboard";
  activeSavedDetails = { meta, records };
  savedDetailsDialog.showModal();
}
async function openSavedDetails(month) {
  const meta = savedLists.find(item => item.id === month);
  if (!meta) return;
  try {
    const records = await readSavedRecords(month);
    renderSavedDetails(meta, records);
  } catch (error) {
    showToast(error.message || "Could not open saved records.", "error");
  }
}
$("savedListsContainer").addEventListener("click", async event => {
  const view = event.target.closest("[data-view-saved]")?.dataset.viewSaved;
  const restore = event.target.closest("[data-restore-saved]")?.dataset.restoreSaved;
  const finish = event.target.closest("[data-finish-archive]")?.dataset.finishArchive;
  const retry = event.target.closest("[data-retry-saved]")?.dataset.retrySaved;
  if (view) await openSavedDetails(view);
  if (restore) await restoreSavedMonth(restore);
  if (finish) await finishArchive(finish);
  if (retry) await retryIncompleteSave(retry);
});
$("closeSavedDetailsBtn").addEventListener("click", () => savedDetailsDialog.close());
$("savedDetailsCloseBtn").addEventListener("click", () => savedDetailsDialog.close());
savedDetailsDialog.addEventListener("click", event => {
  if (event.target === savedDetailsDialog) savedDetailsDialog.close();
});
$("savedDetailsRestoreBtn").addEventListener("click", async () => {
  if (activeSavedDetails) await restoreSavedMonth(activeSavedDetails.meta.id);
});

async function retryIncompleteSave(month) {
  const meta = savedLists.find(item => item.id === month);
  if (!meta || !["saving", "saving-copy"].includes(meta.status)) return;
  try {
    let items = activeTransactions().filter(t => (t.date || "").slice(0, 7) === month);
    if (!items.length) items = await readSavedRecords(month);
    if (!items.length) throw new Error("No source records were found to complete this save.");
    await writeArchiveRecords(month, items);
    if (meta.mode === "copy") {
      await updateDoc(savedMonthRef(month), { status: "saved" });
      showToast(`${monthTitle(month)} saved successfully.`);
    } else {
      await updateDoc(savedMonthRef(month), { status: "ready-to-clear" });
      await finishArchive(month);
    }
  } catch (error) {
    showToast(error.message || "Could not retry this save. Your existing records were not deleted.", "error");
  }
}

async function finishArchive(month) {
  const meta = savedLists.find(item => item.id === month);
  if (!meta || meta.status !== "ready-to-clear") return;
  try {
    const records = await readSavedRecords(month);
    await setArchivedFlags(month, records);
    await updateDoc(savedMonthRef(month), { status: "archived" });
    showToast(`${monthTitle(month)} has been fully archived.`);
    if (activeSavedDetails?.meta.id === month) savedDetailsDialog.close();
  } catch (error) {
    showToast(error.message || "Could not finish archiving. Your saved records remain safe.", "error");
  }
}
async function restoreSavedMonth(month) {
  const meta = savedLists.find(item => item.id === month);
  if (!meta || meta.mode !== "archive" || meta.status !== "archived") return;
  const accepted = await showConfirm({
    title: "Restore saved month?",
    message: `${monthTitle(month)} will return to the active dashboard. Restored entries will be dated today (${formatDate(localDate())}); their original dates remain preserved in this saved copy. This will not change your all-time balance.`,
    confirmText: "Restore month",
    danger: false
  });
  if (!accepted) return;
  try {
    const records = await readSavedRecords(month);
    for (let offset = 0; offset < records.length; offset += 400) {
      const batch = writeBatch(db);
      for (const record of records.slice(offset, offset + 400)) {
        const { id, originalId, ...data } = record;
        const originalDate = data.originalDate || data.date || "";
        batch.set(doc(db, "users", currentUser.uid, "transactions", originalId || id), {
          ...data,
          date: localDate(),
          originalDate,
          restoredFromMonth: month,
          archived: false,
          archiveMonth: null,
          restoredAt: serverTimestamp()
        }, { merge: true });
      }
      await batch.commit();
    }
    await updateDoc(savedMonthRef(month), { status: "restored", restoredAt: serverTimestamp() });
    showToast(`${monthTitle(month)} restored to the current month.`);
    if (activeSavedDetails?.meta.id === month) savedDetailsDialog.close();
  } catch (error) {
    showToast(error.code === "permission-denied"
      ? "Firestore blocked restore. Check the updated Firestore Rules."
      : (error.message || "Could not restore this month."), "error");
  }
}

function csvEscape(value) {
  let text = String(value ?? "");
  // Prevent user-entered text from being interpreted as a spreadsheet formula.
  if (/^[\s\u0000-\u001f]*[=+@]/.test(text) || /^\s*-/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function downloadCsv(items, filename) {
  const rows = [
    ["Date", "Original date", "Description", "Type", "Amount (INR)"],
    ...[...items]
      .sort((a, b) => (a.date || "").localeCompare(b.date || ""))
      .map(t => [t.date || "", t.originalDate || "", t.description || "", t.type || "", (Number(t.amount) || 0).toFixed(2)])
  ];
  const csv = "\uFEFF" + rows.map(row => row.map(csvEscape).join(",")).join("\r\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1200);
}

function monthEndBalance(month) {
  const [year, monthNumber] = month.split("-").map(Number);
  const finalDay = new Date(year, monthNumber, 0).getDate();
  const throughDate = `${month}-${String(finalDay).padStart(2, "0")}`;
  const included = transactions.filter(t => t.date && t.date <= throughDate);
  return sum(included, "purchase") - sum(included, "payment");
}

function shareMonthlySummary() {
  const month = selectedMonth();
  const items = monthTransactions(month).sort((a, b) =>
    (a.date || "").localeCompare(b.date || "") ||
    String(a.createdAt || "").localeCompare(String(b.createdAt || ""))
  );
  const purchaseItems = items.filter(t => t.type === "purchase");
  const paymentItems = items.filter(t => t.type === "payment");
  const purchases = sum(items, "purchase");
  const payments = sum(items, "payment");
  const openingBalance = transactions
    .filter(t => (t.date || "") < `${month}-01`)
    .reduce((total, t) => total + (t.type === "purchase" ? 1 : -1) * (Number(t.amount) || 0), 0);
  const monthEnd = openingBalance + purchases - payments;
  const currentBalance = sum(transactions, "purchase") - sum(transactions, "payment");

  const appendItems = (target, label, list, emptyLabel) => {
    target.push(`*${label} (${list.length})*`);
    if (!list.length) {
      target.push(emptyLabel);
      return;
    }
    list.forEach(item => {
      const description = (item.description || (item.type === "payment" ? "Payment" : "Purchase"))
        .replace(/[\r\n]+/g, " ").trim();
      const originalNote = item.originalDate ? ` (originally ${formatDate(item.originalDate)})` : "";
      target.push(`• ${formatDate(item.date)}${originalNote} — ${description} — ${money(item.amount)}`);
    });
  };

  const lines = [
    "*CREDS — MONTHLY SUMMARY*",
    `*${monthTitle(month)}*`,
    "────────────────────────",
    "*MONTH TOTALS*",
    `Purchases: ${money(purchases)}`,
    `Payments: ${money(payments)}`,
    `Net change: ${money(purchases - payments)}`,
    `Outstanding at month-end: ${money(monthEnd)}`,
    ""
  ];
  appendItems(lines, "PURCHASE DETAILS", purchaseItems, "No purchases recorded this month.");
  lines.push("");
  appendItems(lines, "PAYMENT DETAILS", paymentItems, "No payments recorded this month.");
  lines.push(
    "────────────────────────",
    `*TOTAL PURCHASES: ${money(purchases)}*`,
    `*TOTAL PAYMENTS: ${money(payments)}*`,
    `*CURRENT OUTSTANDING: ${money(currentBalance)}*`,
    "",
    "_Generated by CREDS_"
  );

  const message = lines.join("\n");
  const whatsappUrl = `https://wa.me/?text=${encodeURIComponent(message)}`;
  const link = document.createElement("a");
  link.href = whatsappUrl;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.style.position = "fixed";
  link.style.left = "-10000px";
  link.style.top = "0";
  document.body.append(link);
  link.click();
  link.remove();
  reportDialog.close();
  showToast(`Monthly summary prepared: ${purchaseItems.length} purchase(s), ${paymentItems.length} payment(s).`);
}

function preparePrintReport() {
  const month = selectedMonth();
  const items = monthTransactions(month).sort((a, b) => (a.date || "").localeCompare(b.date || ""));
  const purchases = sum(items, "purchase");
  const payments = sum(items, "payment");
  const rows = items.length
    ? items.map(item => `
        <tr>
          <td>${escapeHtml(formatDate(item.date))}${item.originalDate ? `<small class="original-date">Original: ${escapeHtml(formatDate(item.originalDate))}</small>` : ""}</td>
          <td>${escapeHtml(item.description || (item.type === "payment" ? "Payment" : "Purchase"))}</td>
          <td>${item.type === "payment" ? "Payment" : "Purchase"}</td>
          <td class="print-number">${escapeHtml(money(item.amount))}</td>
        </tr>`).join("")
    : '<tr><td colspan="4" class="print-empty">No transactions recorded for this month.</td></tr>';

  $("printReport").innerHTML = `
    <div class="print-report-header">
      <div class="print-brand"><span class="print-brand-mark">C</span><span>CREDS</span></div>
      <p>MONTHLY STATEMENT</p>
      <h1>${escapeHtml(monthTitle(month))}</h1>
      <p class="print-generated">Generated on ${escapeHtml(formatDate(localDate()))}</p>
    </div>
    <div class="print-summary-grid">
      <div><span>Purchases</span><strong>${escapeHtml(money(purchases))}</strong></div>
      <div><span>Payments</span><strong>${escapeHtml(money(payments))}</strong></div>
      <div><span>Net change</span><strong>${escapeHtml(money(purchases - payments))}</strong></div>
      <div><span>Outstanding at month-end</span><strong>${escapeHtml(money(monthEndBalance(month)))}</strong></div>
    </div>
    <h2 class="print-table-title">Transactions (${items.length})</h2>
    <table class="print-table">
      <thead><tr><th>Date</th><th>Details</th><th>Type</th><th class="print-number">Amount</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <p class="print-footnote">Outstanding at month-end is calculated from all recorded purchases and payments dated on or before the last day of this report month.</p>`;
}

$("shareExportBtn").addEventListener("click", () => {
  $("reportDialogMessage").textContent = `Selected month: ${monthTitle(selectedMonth())}`;
  reportDialog.showModal();
});
$("closeReportDialogBtn").addEventListener("click", () => reportDialog.close());
reportDialog.addEventListener("click", event => {
  if (event.target === reportDialog) reportDialog.close();
});

$("exportMonthBtn").addEventListener("click", () => {
  const month = selectedMonth();
  const items = monthTransactions(month);
  downloadCsv(items, `creds-${month}.csv`);
  reportDialog.close();
  showToast(`Exported ${items.length} transaction(s) for ${monthTitle(month)}.`);
});
$("exportAllBtn").addEventListener("click", () => {
  downloadCsv(transactions, "creds-all-history.csv");
  reportDialog.close();
  showToast(`Exported ${transactions.length} transaction(s) from all history.`);
});
$("whatsappBtn").addEventListener("click", shareMonthlySummary);
$("printBtn").addEventListener("click", () => {
  preparePrintReport();
  reportDialog.close();
  window.setTimeout(() => window.print(), 80);
});

window.addEventListener("afterprint", () => {
  const printReport = $("printReport");
  printReport.innerHTML = "";
});
