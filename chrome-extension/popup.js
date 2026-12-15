const RAW_DEFAULT_SERVER_URL = "__OFS_DEFAULT_SERVER_URL__";
const DEFAULT_SERVER_URL = RAW_DEFAULT_SERVER_URL.startsWith("http")
  ? RAW_DEFAULT_SERVER_URL.replace(/\/+$/, "")
  : "";

const settingsPanel = document.getElementById("settingsPanel");
const toggleSettingsBtn = document.getElementById("toggleSettingsBtn");
const serverUrlInput = document.getElementById("serverUrlInput");
const bridgeTokenInput = document.getElementById("bridgeTokenInput");
const saveSettingsBtn = document.getElementById("saveSettingsBtn");
const refreshBtn = document.getElementById("refreshBtn");
const profileTitle = document.getElementById("profileTitle");
const profileMeta = document.getElementById("profileMeta");
const statusNotice = document.getElementById("statusNotice");
const importBtn = document.getElementById("importBtn");
const closeoutLookupInput = document.getElementById("closeoutLookupInput");
const fillCloseoutBtn = document.getElementById("fillCloseoutBtn");

let activeProfile = null;
let currentServerUrl = DEFAULT_SERVER_URL;

function showNotice(kind, text, ticketUrl) {
  statusNotice.className = `notice ${kind}`;
  statusNotice.textContent = text;
  if (ticketUrl && /^https?:\/\//i.test(ticketUrl)) {
    const br = document.createElement("br");
    const link = document.createElement("a");
    link.href = ticketUrl;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.className = "open-ticket-link";
    link.textContent = "Open ticket in OpenFieldService →";
    statusNotice.appendChild(br);
    statusNotice.appendChild(link);
  }
}

function clearNotice() {
  statusNotice.className = "notice hidden";
  statusNotice.textContent = "";
}

function setActionsEnabled(enabled) {
  importBtn.disabled = !enabled;
  fillCloseoutBtn.disabled = !enabled;
}

async function loadSavedSettings() {
  const stored = await chrome.storage.local.get(["serverUrl", "bridgeToken"]);
  const resolvedUrl = String(stored.serverUrl || DEFAULT_SERVER_URL || "").trim().replace(/\/+$/, "");
  const resolvedToken = String(stored.bridgeToken || "").trim();
  currentServerUrl = resolvedUrl;
  serverUrlInput.value = resolvedUrl;
  bridgeTokenInput.value = resolvedToken;
  if (!resolvedUrl || !resolvedToken) {
    settingsPanel.classList.remove("hidden");
  }
}

async function inspectTab() {
  clearNotice();
  setActionsEnabled(false);
  profileTitle.textContent = "Checking active tab...";
  profileMeta.textContent = "Fetching live portal profiles from OpenFieldService...";

  const res = await chrome.runtime.sendMessage({ type: "BRIDGE_INSPECT_TAB" });
  if (!res || !res.ok) {
    activeProfile = null;
    profileTitle.textContent = "Connection error";
    profileMeta.textContent = res?.error || "Unable to reach OpenFieldService Browser Bridge.";
    showNotice("err", res?.error || "Check your Server URL, Bridge Token, and ensure Browser Bridge is enabled.");
    return;
  }

  if (!res.configured) {
    activeProfile = null;
    profileTitle.textContent = "Setup required";
    profileMeta.textContent = "Enter your OpenFieldService Server URL and Bridge Token above.";
    settingsPanel.classList.remove("hidden");
    return;
  }

  currentServerUrl = res.serverUrl || currentServerUrl;
  activeProfile = res.matchedProfile || null;

  if (activeProfile) {
    profileTitle.textContent = `Matched: ${activeProfile.name}`;
    const parts = [activeProfile.url_pattern];
    if (activeProfile.default_tag) parts.push(`Tag: ${activeProfile.default_tag}`);
    profileMeta.textContent = parts.join(" · ");
    setActionsEnabled(true);

    if (res.detectedDispatchNumber && !closeoutLookupInput.value.trim()) {
      closeoutLookupInput.value = res.detectedDispatchNumber;
    }
  } else {
    profileTitle.textContent = "No matching portal profile";
    profileMeta.textContent =
      res.enabledCount === 0
        ? "No portal profiles are enabled in OpenFieldService Settings → Browser Bridge."
        : `Active tab does not match any of ${res.enabledCount} enabled profile(s).`;
    setActionsEnabled(false);
  }
}

toggleSettingsBtn.addEventListener("click", () => {
  settingsPanel.classList.toggle("hidden");
});

saveSettingsBtn.addEventListener("click", async () => {
  const url = serverUrlInput.value.trim().replace(/\/+$/, "");
  const token = bridgeTokenInput.value.trim();
  if (!url || !/^https?:\/\//i.test(url)) {
    showNotice("err", "Enter a valid http:// or https:// Server URL.");
    return;
  }
  if (!token) {
    showNotice("err", "Enter the Bridge Bearer Token generated in Settings → Browser Bridge.");
    return;
  }
  await chrome.storage.local.set({ serverUrl: url, bridgeToken: token });
  currentServerUrl = url;
  settingsPanel.classList.add("hidden");
  await inspectTab();
});

refreshBtn.addEventListener("click", () => {
  void inspectTab();
});

importBtn.addEventListener("click", async () => {
  clearNotice();
  importBtn.disabled = true;
  importBtn.textContent = "Importing...";
  try {
    const res = await chrome.runtime.sendMessage({ type: "BRIDGE_IMPORT_DISPATCH" });
    if (!res || !res.ok) {
      showNotice("err", res?.error || "Dispatch import failed.");
      return;
    }
    if (res.dispatchNumber) {
      closeoutLookupInput.value = res.dispatchNumber;
    }
    const ticketUrl = res.serverUrl && res.jobId ? `${res.serverUrl}/jobs/${res.jobId}` : "";
    const msg = res.deduplicated
      ? `Dispatch ${res.dispatchNumber || ""} already exists (${res.identifier || res.jobId}) — opened existing ticket without overwriting.`
      : `Imported ${res.identifier || res.jobId} (${res.scrapedCount || 0} fields${res.tagApplied ? `, tagged "${res.tagApplied}"` : ""}).`;
    showNotice("ok", msg, ticketUrl);
  } finally {
    importBtn.textContent = "Import Dispatch";
    importBtn.disabled = !activeProfile;
  }
});

fillCloseoutBtn.addEventListener("click", async () => {
  clearNotice();
  const lookup = closeoutLookupInput.value.trim();
  if (!lookup) {
    showNotice("warn", "Enter a dispatch number or job ID (e.g. JOB-0001) to fetch closeout details.");
    return;
  }
  fillCloseoutBtn.disabled = true;
  fillCloseoutBtn.textContent = "Filling Claim...";
  try {
    const res = await chrome.runtime.sendMessage({
      type: "BRIDGE_FILL_CLOSEOUT",
      jobIdOrDispatch: lookup,
    });
    if (!res || !res.ok) {
      showNotice("err", res?.error || "Could not fill warranty claim fields.");
      return;
    }
    const count = Array.isArray(res.filledFields) ? res.filledFields.length : 0;
    const mpns = Array.isArray(res.closeout?.oemPartNumbers) ? res.closeout.oemPartNumbers.length : 0;
    if (count === 0) {
      showNotice(
        "warn",
        "Closeout data loaded, but none of the configured claim_selectors matched inputs on this page.",
      );
    } else {
      showNotice(
        "ok",
        `Filled ${count} portal field${count === 1 ? "" : "s"} (${mpns} OEM part${mpns === 1 ? "" : "s"} mapped).`,
      );
    }
  } finally {
    fillCloseoutBtn.textContent = "Fill Claim Form";
    fillCloseoutBtn.disabled = !activeProfile;
  }
});

void loadSavedSettings().then(() => inspectTab());
