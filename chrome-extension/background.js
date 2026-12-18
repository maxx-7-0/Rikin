const RAW_DEFAULT_SERVER_URL = "https://ais-dev-jbwhlzjof4mvheam3q4len-583194878609.us-west1.run.app";
const DEFAULT_SERVER_URL = RAW_DEFAULT_SERVER_URL.startsWith("http")
  ? RAW_DEFAULT_SERVER_URL.replace(/\/+$/, "")
  : "";

function normalizeServerUrl(raw) {
  const trimmed = String(raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) return DEFAULT_SERVER_URL;
  return trimmed;
}

async function getStoredConnection() {
  const stored = await chrome.storage.local.get(["serverUrl", "bridgeToken"]);
  return {
    serverUrl: normalizeServerUrl(stored.serverUrl || DEFAULT_SERVER_URL),
    bridgeToken: String(stored.bridgeToken || "").trim(),
  };
}

function escapeRegex(str) {
  return str.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}

function wildcardToRegex(str) {
  return new RegExp(`^${escapeRegex(str).replace(/\*/g, ".*")}$`, "i");
}

function getProfileUrlPattern(profile) {
  return String(profile?.url_pattern || profile?.urlPattern || "").trim();
}

function getProfileDispatchSelectors(profile) {
  return profile?.dispatch_selectors || profile?.dispatchSelectors || {};
}

function getProfileClaimSelectors(profile) {
  return profile?.claim_selectors || profile?.claimSelectors || {};
}

function getProfileDefaultTag(profile) {
  return String(profile?.default_tag || profile?.defaultTag || "").trim();
}

function matchUrlPattern(url, pattern) {
  if (!url || !pattern) return false;
  const trimmed = String(pattern).trim();
  if (trimmed === "<all_urls>" || trimmed === "*") return true;

  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    return false;
  }

  const m = /^(\*|https?):\/\/([^/]+)(\/.*)?$/i.exec(trimmed);
  if (!m) {
    return wildcardToRegex(trimmed).test(url);
  }

  const [, scheme, hostPattern, rawPathPattern] = m;
  const pathPattern = !rawPathPattern || rawPathPattern === "/" ? "/*" : rawPathPattern;
  const urlScheme = parsedUrl.protocol.replace(/:$/, "").toLowerCase();
  if (scheme === "*" && urlScheme !== "http" && urlScheme !== "https") return false;
  if (scheme !== "*" && scheme.toLowerCase() !== urlScheme) return false;

  const host = parsedUrl.hostname.toLowerCase();
  const normHostPattern = hostPattern.toLowerCase();
  if (normHostPattern !== "*") {
    if (normHostPattern.startsWith("*.")) {
      const base = normHostPattern.slice(2);
      if (host !== base && !host.endsWith(`.${base}`)) return false;
    } else {
      if (!wildcardToRegex(normHostPattern).test(host)) return false;
    }
  }

  const fullPath = `${parsedUrl.pathname}${parsedUrl.search}`;
  return wildcardToRegex(pathPattern).test(fullPath);
}

function normalizeScrapedFields(scraped) {
  const MONTHS = {
    january: "01",
    february: "02",
    march: "03",
    april: "04",
    may: "05",
    june: "06",
    july: "07",
    august: "08",
    september: "09",
    october: "10",
    november: "11",
    december: "12",
  };

  if (scraped.scheduledDate) {
    const rawDate = String(scraped.scheduledDate).trim();
    const slashMatch = rawDate.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
    const isoMatch = rawDate.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
    const monthMatch = rawDate.match(
      /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})(?:,?\s+(\d{4}))?\b/i,
    );

    if (isoMatch) {
      scraped.scheduledDate = isoMatch[0];
    } else if (slashMatch) {
      const mm = slashMatch[1].padStart(2, "0");
      const dd = slashMatch[2].padStart(2, "0");
      scraped.scheduledDate = `${slashMatch[3]}-${mm}-${dd}`;
    } else if (monthMatch) {
      const mm = MONTHS[monthMatch[1].toLowerCase()];
      const dd = monthMatch[2].padStart(2, "0");
      const yyyy = monthMatch[3] || String(new Date().getFullYear());
      scraped.scheduledDate = `${yyyy}-${mm}-${dd}`;
    } else {
      scraped.scheduledDate = rawDate.slice(0, 32).trim();
    }
  }

  if (scraped.scheduledTime) {
    const rawTime = String(scraped.scheduledTime).trim();
    const timeRangeMatch = rawTime.match(/\b(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})\b/);
    const singleTimeMatch = rawTime.match(/\b\d{1,2}:\d{2}\b/);

    if (timeRangeMatch) {
      scraped.scheduledTime = `${timeRangeMatch[1]}-${timeRangeMatch[2]}`;
    } else if (singleTimeMatch) {
      scraped.scheduledTime = singleTimeMatch[0];
    } else {
      scraped.scheduledTime = rawTime.slice(0, 16).trim();
    }
  }

  return scraped;
}

async function bridgeFetch(serverUrl, bridgeToken, path, options = {}) {
  if (!serverUrl) {
    throw new Error("Server URL is not configured. Open Connection Settings in the popup.");
  }
  if (!bridgeToken) {
    throw new Error("Bridge Token is missing. Generate one in Rikin Settings -> Browser Bridge.");
  }

  const res = await fetch(`${serverUrl}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${bridgeToken}`,
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
  });

  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(payload.error || `Request failed (${res.status})`);
  }
  return payload;
}

async function getActiveTab() {
  const lastFocused = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (lastFocused[0]?.url && /^https?:\/\//i.test(lastFocused[0].url)) {
    return lastFocused[0];
  }

  const allActive = await chrome.tabs.query({ active: true, windowType: "normal" });
  return allActive.find((t) => t.url && /^https?:\/\//i.test(t.url)) || lastFocused[0] || null;
}

function readDomSelectorsInPage(selectorMap) {
  const result = {};
  for (const [field, selector] of Object.entries(selectorMap || {})) {
    if (!selector || typeof selector !== "string") continue;
    let el = null;
    try {
      el = document.querySelector(selector);
    } catch {
      el = null;
    }
    if (!el) continue;

    let value = "";
    if (el instanceof HTMLInputElement) {
      value = el.type === "checkbox" ? (el.checked ? "true" : "false") : el.value;
    } else if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
      value = el.value;
    } else {
      value = el.textContent || "";
    }

    const clean = String(value || "").trim();
    if (clean) result[field] = clean;
  }
  return result;
}

function fillDomSelectorsInPage(selectorMap, closeoutData) {
  const filledFields = [];
  const missingFields = [];

  const setNativeValue = (el, val) => {
    const strVal = String(val ?? "");
    const proto =
      el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : el instanceof HTMLSelectElement
          ? HTMLSelectElement.prototype
          : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
    if (descriptor && typeof descriptor.set === "function") {
      descriptor.set.call(el, strVal);
    } else {
      el.value = strVal;
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.dispatchEvent(new Event("blur", { bubbles: true }));
  };

  for (const [field, selector] of Object.entries(selectorMap || {})) {
    if (!selector || typeof selector !== "string") continue;
    const rawValue = closeoutData ? closeoutData[field] : undefined;
    if (rawValue === undefined || rawValue === null) continue;

    const isArrayVal = Array.isArray(rawValue);
    const stringVal = isArrayVal ? rawValue.join(", ") : String(rawValue);
    if (!stringVal.trim()) continue;

    let nodes = [];
    try {
      nodes = Array.from(document.querySelectorAll(selector));
    } catch {
      nodes = [];
    }

    if (nodes.length === 0) {
      missingFields.push(field);
      continue;
    }

    if (isArrayVal && nodes.length > 1) {
      rawValue.forEach((partVal, idx) => {
        const target = nodes[idx];
        if (!target) return;
        if (
          target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement ||
          target instanceof HTMLSelectElement
        ) {
          setNativeValue(target, partVal);
        } else {
          target.textContent = String(partVal);
        }
      });
      filledFields.push(field);
    } else {
      const target = nodes[0];
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement
      ) {
        setNativeValue(target, stringVal);
      } else {
        target.textContent = stringVal;
      }
      filledFields.push(field);
    }
  }

  return { filledFields, missingFields };
}

async function resolveMatchedProfile(serverUrl, bridgeToken, tabUrl) {
  const config = await bridgeFetch(serverUrl, bridgeToken, "/api/bridge/config", { method: "GET" });
  const profiles = Array.isArray(config.profiles) ? config.profiles : [];
  const matched = profiles.find((p) => matchUrlPattern(tabUrl, getProfileUrlPattern(p))) || null;
  return { profiles, matched };
}

async function handleInspectTab() {
  const { serverUrl, bridgeToken } = await getStoredConnection();
  const tab = await getActiveTab();
  const tabUrl = tab?.url || "";

  if (!serverUrl || !bridgeToken) {
    return {
      ok: true,
      configured: false,
      serverUrl,
      tabUrl,
      matchedProfile: null,
      enabledCount: 0,
      detectedDispatchNumber: "",
    };
  }

  const { profiles, matched } = await resolveMatchedProfile(serverUrl, bridgeToken, tabUrl);
  let detectedDispatchNumber = "";

  if (matched && tab?.id != null) {
    const dispatchSelectors = getProfileDispatchSelectors(matched);
    const claimSelectors = getProfileClaimSelectors(matched);
    const dispatchSelector = dispatchSelectors.dispatchNumber || claimSelectors.dispatchNumber || "";
    if (dispatchSelector) {
      try {
        const execResults = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: readDomSelectorsInPage,
          args: [{ dispatchNumber: dispatchSelector }],
        });
        detectedDispatchNumber = execResults?.[0]?.result?.dispatchNumber || "";
      } catch {
        // Ignore restricted chrome:// pages or missing permissions
      }
    }
  }

  return {
    ok: true,
    configured: true,
    serverUrl,
    tabUrl,
    enabledCount: profiles.length,
    availablePatterns: profiles.map((p) => ({
      name: p.name,
      url_pattern: getProfileUrlPattern(p),
    })),
    matchedProfile: matched
      ? {
          id: matched.id,
          name: matched.name,
          url_pattern: getProfileUrlPattern(matched),
          default_tag: getProfileDefaultTag(matched),
        }
      : null,
    detectedDispatchNumber,
  };
}

async function handleImportDispatch() {
  const { serverUrl, bridgeToken } = await getStoredConnection();
  const tab = await getActiveTab();
  if (!tab?.id || !tab.url) {
    throw new Error("No active browser tab available.");
  }

  const { matched } = await resolveMatchedProfile(serverUrl, bridgeToken, tab.url);
  if (!matched) {
    throw new Error("No enabled Browser Bridge profile matches this page URL.");
  }

  const selectorMap = getProfileDispatchSelectors(matched);
  const execResults = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: readDomSelectorsInPage,
    args: [selectorMap],
  });
  const scraped = normalizeScrapedFields(execResults?.[0]?.result || {});
  if (!scraped.dispatchNumber) {
    throw new Error(
      `Could not find a dispatch number on this page using selector "${selectorMap.dispatchNumber || "(unset)"}". Check your profile selectors in Settings -> Browser Bridge.`,
    );
  }

  const defaultTag = getProfileDefaultTag(matched);
  const res = await bridgeFetch(serverUrl, bridgeToken, "/api/bridge/import-dispatch", {
    method: "POST",
    body: JSON.stringify({
      ...scraped,
      profileId: matched.id,
      profileName: matched.name,
      defaultTag: defaultTag || undefined,
    }),
  });

  return {
    ...res,
    serverUrl,
    dispatchNumber: scraped.dispatchNumber,
    scrapedCount: Object.keys(scraped).length,
  };
}

async function handleFillCloseout(rawLookup) {
  const lookup = String(rawLookup || "").trim();
  if (!lookup) {
    throw new Error("Enter a dispatch number or Rikin job ID first.");
  }

  const { serverUrl, bridgeToken } = await getStoredConnection();
  const tab = await getActiveTab();
  if (!tab?.id || !tab.url) {
    throw new Error("No active browser tab available.");
  }

  const { matched } = await resolveMatchedProfile(serverUrl, bridgeToken, tab.url);
  if (!matched) {
    throw new Error("No enabled Browser Bridge profile matches this page URL.");
  }

  const closeout = await bridgeFetch(
    serverUrl,
    bridgeToken,
    `/api/bridge/sp-closeout/${encodeURIComponent(lookup)}`,
    { method: "GET" },
  );

  const claimSelectors = getProfileClaimSelectors(matched);
  const execResults = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: fillDomSelectorsInPage,
    args: [claimSelectors, closeout],
  });
  const domResult = execResults?.[0]?.result || { filledFields: [], missingFields: [] };

  return {
    ok: true,
    closeout,
    filledFields: domResult.filledFields || [],
    missingFields: domResult.missingFields || [],
  };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== "string") return false;

  const runAsync = async () => {
    switch (message.type) {
      case "BRIDGE_INSPECT_TAB":
        return await handleInspectTab();
      case "BRIDGE_IMPORT_DISPATCH":
        return await handleImportDispatch();
      case "BRIDGE_FILL_CLOSEOUT":
        return await handleFillCloseout(message.jobIdOrDispatch);
      default:
        throw new Error(`Unknown bridge action: ${message.type}`);
    }
  };

  runAsync()
    .then((data) => sendResponse(data))
    .catch((err) => sendResponse({ ok: false, error: err?.message || "Unexpected bridge error" }));

  return true;
});
