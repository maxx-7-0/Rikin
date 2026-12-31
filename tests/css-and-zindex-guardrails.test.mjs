import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = process.cwd();
const CLIENT_DIR = join(ROOT, "src", "client");
const TOKENS_CSS_PATH = join(CLIENT_DIR, "tokens.css");
const STYLES_CSS_PATH = join(CLIENT_DIR, "styles.css");

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function stripJsComments(src) {
  // Strip JSX comments {/* ... */}, block comments /* ... */, and line comments // ...
  // while preserving string literals so URLs like https:// are untouched.
  return src.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\{\/\*[\s\S]*?\*\/\}|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (match, quoted) => (quoted ? quoted : ""),
  );
}

function walkTsxFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkTsxFiles(full));
    } else if (entry.endsWith(".tsx")) {
      out.push(full);
    }
  }
  return out.sort();
}

function parseDefinedCssClasses(css) {
  const clean = stripCssComments(css);
  const defined = new Set();
  for (const match of clean.matchAll(/\.([A-Za-z_-][A-Za-z0-9_-]*)/g)) {
    defined.add(match[1]);
  }
  return defined;
}

function parseZTokens(tokensCss) {
  const clean = stripCssComments(tokensCss);
  const tokens = new Map();
  for (const match of clean.matchAll(/(--z-[a-z0-9-]+)\s*:\s*(-?\d+)\s*;/g)) {
    tokens.set(match[1], Number(match[2]));
  }
  return tokens;
}

function resolveZValue(rawValue, zTokens) {
  const trimmed = rawValue.trim().replace(/^["']|["']$/g, "");
  if (/^-?\d+$/.test(trimmed)) {
    return Number(trimmed);
  }
  const varMatch = trimmed.match(/^var\(\s*(--z-[a-z0-9-]+)\s*(?:,\s*(-?\d+)\s*)?\)$/);
  if (varMatch) {
    const tokenName = varMatch[1];
    if (zTokens.has(tokenName)) return zTokens.get(tokenName);
    if (varMatch[2] !== undefined) return Number(varMatch[2]);
  }
  return null;
}

function extractCssRuleZIndex(stylesCss, selectorRegex, zTokens) {
  const clean = stripCssComments(stylesCss);
  const values = [];
  const blockRe = /([^{}@]+)\{([^{}]*)\}/g;
  for (const match of clean.matchAll(blockRe)) {
    const selectorList = match[1].trim();
    const body = match[2];
    const selectors = selectorList.split(",").map((s) => s.trim());
    if (selectors.some((sel) => selectorRegex.test(sel))) {
      const zMatch = body.match(/\bz-index\s*:\s*([^;]+);/);
      if (zMatch) {
        const resolved = resolveZValue(zMatch[1], zTokens);
        assert.notEqual(
          resolved,
          null,
          `Could not resolve z-index value "${zMatch[1].trim()}" for selector "${selectorList}"`,
        );
        values.push(resolved);
      }
    }
  }
  return values;
}

function extractInlineZIndex(tsxPath, zTokens) {
  const src = stripJsComments(readFileSync(tsxPath, "utf8"));
  const values = [];
  for (const match of src.matchAll(/\bzIndex\s*:\s*([^,}\n]+)/g)) {
    const resolved = resolveZValue(match[1], zTokens);
    assert.notEqual(
      resolved,
      null,
      `Could not resolve inline zIndex "${match[1].trim()}" in ${relative(ROOT, tsxPath)}`,
    );
    values.push(resolved);
  }
  return values;
}

function extractClassTokensFromTsx(src) {
  const clean = stripJsComments(src);
  const tokens = [];
  const attrRe = /\b(?:class|className)\s*=\s*/g;
  for (const match of clean.matchAll(attrRe)) {
    let pos = match.index + match[0].length;
    if (pos >= clean.length) continue;
    const ch = clean[pos];
    const chunks = [];
    if (ch === '"' || ch === "'") {
      const end = clean.indexOf(ch, pos + 1);
      if (end !== -1) chunks.push(clean.slice(pos + 1, end));
    } else if (ch === "{") {
      let depth = 1;
      let j = pos + 1;
      while (j < clean.length && depth > 0) {
        if (clean[j] === "{") depth++;
        else if (clean[j] === "}") depth--;
        j++;
      }
      const expr = clean.slice(pos + 1, j - 1);
      for (const qm of expr.matchAll(/"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'/g)) {
        chunks.push(qm[1] ?? qm[2] ?? "");
      }
      let idx = 0;
      while (idx < expr.length) {
        if (expr[idx] === "`") {
          let k = idx + 1;
          let buf = "";
          while (k < expr.length && expr[k] !== "`") {
            if (expr[k] === "$" && expr[k + 1] === "{") {
              let d2 = 1;
              k += 2;
              while (k < expr.length && d2 > 0) {
                if (expr[k] === "{") d2++;
                else if (expr[k] === "}") d2--;
                k++;
              }
              buf += " ";
            } else {
              buf += expr[k];
              k++;
            }
          }
          chunks.push(buf);
          idx = k + 1;
        } else {
          idx++;
        }
      }
    }
    for (const chunk of chunks) {
      for (const tok of chunk.split(/\s+/)) {
        if (tok) tokens.push(tok);
      }
    }
  }
  return tokens;
}

const TAILWIND_UTILITY_RE = new RegExp(
  "^(?:" +
    "(?:sm|md|lg|xl|2xl|dark|hover|focus|focus-visible|active|disabled|group-hover):.*" +
    "|flex|inline-flex|grid|inline-grid|flex-(?:row|col|wrap|nowrap|1|auto|initial|none)|shrink-0|grow-0" +
    "|items-(?:start|end|center|baseline|stretch)|justify-(?:start|end|center|between|around|evenly)" +
    "|gap-(?:x-|y-)?\\d+(?:\\.\\d+)?|space-[xy]-\\d+(?:\\.\\d+)?" +
    "|grid-cols-\\S+|col-span-\\d+" +
    "|p[xytblr]?-\\d+(?:\\.\\d+)?|m[xytblr]?-\\d+(?:\\.\\d+)?" +
    "|w-(?:\\d+|full|screen)|h-(?:\\d+|full|screen)|max-h-(?:\\d+|\\[[^\\]]+\\])|max-w-(?:\\dxl|full|\\[[^\\]]+\\])|min-w-(?:0|\\[[^\\]]+\\])" +
    "|text-(?:xs|sm|base|lg|xl|\\dxl|\\[[^\\]]+\\]|(?:slate|gray|zinc|red|orange|amber|yellow|green|emerald|teal|sky|blue|indigo|purple|white|black)(?:-\\d+)?(?:/\\d+)?)" +
    "|bg-(?:slate|gray|zinc|red|orange|amber|yellow|green|emerald|teal|sky|blue|indigo|purple|white|black)(?:-\\d+)?(?:/\\d+)?" +
    "|border-(?:slate|gray|zinc|red|orange|amber|yellow|green|emerald|teal|sky|blue|indigo|purple|white|black|dashed|2)(?:-\\d+)?(?:/\\d+)?" +
    "|divide-[xy]|ring-\\d+|ring-(?:blue|sky|slate|emerald|amber|red)-\\d+" +
    "|rounded-(?:sm|md|lg|xl|2xl|full)|shadow-(?:sm|md|lg|xl|2xl)" +
    "|z-(?:\\d+|\\[[^\\]]+\\])" +
    "|animate-spin|truncate|whitespace-(?:nowrap|normal)|break-words|font-(?:mono|medium|semibold|bold)|pointer-events-none" +
    ")$",
);

test("CSS Guardrail: zero uncompiled Tailwind utility classes remain in src/client/**/*.tsx", () => {
  const stylesCss = readFileSync(STYLES_CSS_PATH, "utf8");
  const tokensCss = readFileSync(TOKENS_CSS_PATH, "utf8");
  const definedClasses = parseDefinedCssClasses(`${tokensCss}\n${stylesCss}`);

  const violations = [];
  for (const file of walkTsxFiles(CLIENT_DIR)) {
    const src = readFileSync(file, "utf8");
    const tokens = extractClassTokensFromTsx(src);
    const bad = [...new Set(tokens.filter((t) => !definedClasses.has(t) && TAILWIND_UTILITY_RE.test(t)))];
    if (bad.length > 0) {
      violations.push(`${relative(ROOT, file)}: ${bad.join(", ")}`);
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found uncompiled Tailwind utility classes not defined in styles.css:\n${violations.join("\n")}`,
  );
});

test("CSS Guardrail: styles.css deduplicates .sig-fullscreen-overlay, .main-content, and .modal-footer", () => {
  const clean = stripCssComments(readFileSync(STYLES_CSS_PATH, "utf8"));

  const sigBaseMatches = clean.match(/(?:^|\n)\.sig-fullscreen-overlay\s*\{/g) ?? [];
  const sigDarkMatches = clean.match(/\[data-theme="dark"\]\s+\.sig-fullscreen-overlay\s*\{/g) ?? [];
  assert.equal(sigBaseMatches.length, 1, `Expected exactly 1 .sig-fullscreen-overlay block, found ${sigBaseMatches.length}`);
  assert.equal(sigDarkMatches.length, 1, `Expected exactly 1 dark-mode .sig-fullscreen-overlay block, found ${sigDarkMatches.length}`);

  const mainContentMatches = clean.match(/(?:^|\n)\.main-content\s*\{/g) ?? [];
  const modalFooterMatches = clean.match(/(?:^|\n)\.modal-footer\s*\{/g) ?? [];
  assert.equal(mainContentMatches.length, 1, `Expected 1 top-level .main-content block, found ${mainContentMatches.length}`);
  assert.equal(modalFooterMatches.length, 1, `Expected 1 top-level .modal-footer block, found ${modalFooterMatches.length}`);
});

test("Z-Index Guardrail: tokenized ladder enforces strict bottom-to-top stacking across CSS and inline overlays", () => {
  const tokensCss = readFileSync(TOKENS_CSS_PATH, "utf8");
  const stylesCss = readFileSync(STYLES_CSS_PATH, "utf8");
  const zTokens = parseZTokens(tokensCss);

  assert.ok(zTokens.size >= 10, "tokens.css must define the --z-* stacking ladder tokens");

  const getSingleCssZ = (selectorRe, label) => {
    const vals = extractCssRuleZIndex(stylesCss, selectorRe, zTokens);
    assert.ok(vals.length >= 1, `Missing z-index rule for ${label} in styles.css`);
    return vals[vals.length - 1];
  };

  const zDispatchPopover = getSingleCssZ(/^\.dispatch-popover$/, ".dispatch-popover");
  const zNotifCss = getSingleCssZ(/^\.notif-popover$/, ".notif-popover");
  const zDrawer = getSingleCssZ(/^\.drawer-overlay$/, ".drawer-overlay");
  const zModalBackdrop = getSingleCssZ(/^\.modal-backdrop$/, ".modal-backdrop");
  const zModalOverlay = getSingleCssZ(/^\.modal-overlay$/, ".modal-overlay");
  const zPresetModal = getSingleCssZ(/^\.preset-modal-overlay$/, ".preset-modal-overlay");
  const zMatchConfirmCss = getSingleCssZ(/^\.mcs-overlay$/, ".mcs-overlay");
  const zToast = getSingleCssZ(/^\.error-banner$/, ".error-banner (toast)");
  const zSigFullscreen = getSingleCssZ(/^\.sig-fullscreen-overlay$/, ".sig-fullscreen-overlay");

  // Also resolve inline zIndex styles in notification-bell.tsx, match-confirm-sheet.tsx, and portal-modal.tsx
  const notifInline = extractInlineZIndex(join(CLIENT_DIR, "components", "notification-bell.tsx"), zTokens);
  const mcsInline = extractInlineZIndex(join(CLIENT_DIR, "components", "match-confirm-sheet.tsx"), zTokens);
  const portalInline = extractInlineZIndex(join(CLIENT_DIR, "components", "portal-modal.tsx"), zTokens);

  assert.ok(notifInline.length >= 1, "notification-bell.tsx must declare tokenized zIndex");
  assert.ok(mcsInline.length >= 1, "match-confirm-sheet.tsx must declare tokenized zIndex");
  assert.ok(portalInline.length >= 1, "portal-modal.tsx must declare tokenized zIndex");

  const zNotif = notifInline[0];
  const zMatchConfirm = mcsInline[0];
  const zPortalModal = portalInline[0];

  assert.equal(zNotif, zNotifCss, "notification-bell.tsx inline zIndex must match .notif-popover CSS");
  assert.equal(zMatchConfirm, zMatchConfirmCss, "match-confirm-sheet.tsx inline zIndex must match .mcs-overlay CSS");

  // Core ladder invariant:
  // sig-fullscreen-overlay > toast > modal-backdrop > drawer-overlay > dispatch-popover > 1000 (Leaflet)
  assert.ok(zDispatchPopover > 1000, `dispatch-popover (${zDispatchPopover}) must be > 1000 (Leaflet controls)`);
  assert.ok(zNotif > zDispatchPopover, `notification-bell (${zNotif}) must be > dispatch-popover (${zDispatchPopover})`);
  assert.ok(zDrawer > zNotif, `drawer-overlay (${zDrawer}) must be > notification-bell (${zNotif})`);
  assert.ok(zModalBackdrop > zDrawer, `modal-backdrop (${zModalBackdrop}) must be > drawer-overlay (${zDrawer})`);
  assert.ok(zModalOverlay >= zModalBackdrop, `modal-overlay (${zModalOverlay}) must be >= modal-backdrop (${zModalBackdrop})`);
  assert.ok(zPresetModal >= zModalBackdrop, `preset-modal-overlay (${zPresetModal}) must be >= modal-backdrop (${zModalBackdrop})`);
  assert.ok(zMatchConfirm >= zModalBackdrop, `match-confirm-sheet (${zMatchConfirm}) must be >= modal-backdrop (${zModalBackdrop})`);
  assert.ok(zPortalModal >= zMatchConfirm, `portal-modal (${zPortalModal}) must be >= match-confirm-sheet (${zMatchConfirm})`);
  assert.ok(zToast > zPortalModal, `toast (${zToast}) must be > portal-modal (${zPortalModal})`);
  assert.ok(zSigFullscreen > zToast, `sig-fullscreen-overlay (${zSigFullscreen}) must be > toast (${zToast})`);
});
