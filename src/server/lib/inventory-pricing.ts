import { get, getRawDatabase, query, run } from "../db.js";

export type MaterialPricingMode = "msrp" | "custom_markup" | "custom_price";

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function normalizePricingMode(raw: unknown): MaterialPricingMode {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "custom_markup") return "custom_markup";
  if (s === "custom_price") return "custom_price";
  return "msrp";
}

export function sanitizeNullablePositivePrice(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return round2(n);
}

let pricingSchemaDbRef: unknown = null;
let pricingSchemaPromise: Promise<void> | null = null;

async function ensureColumn(table: string, column: string, definition: string): Promise<void> {
  const cols = await query<{ name: string }>(`PRAGMA table_info(${table})`);
  if (!cols.some((c) => c.name === column)) {
    await run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

/**
 * Memoized once per DB connection.
 * Adds `materials.list_price`, `materials.pricing_mode`, and `part_units.list_price`,
 * and runs a one-time idempotent backfill classifying existing catalog items:
 *   1. Zero-margin FIRST (`retail_price <= 0` OR `ABS(retail_price - unit_cost) < 0.005`) -> 'msrp'
 *   2. Else `markup_pct > 0` -> 'custom_markup'
 *   3. Else -> 'custom_price'
 */
export async function ensureInventoryPricingSchema(): Promise<void> {
  const db = getRawDatabase();
  if (pricingSchemaDbRef === db) return;
  if (pricingSchemaPromise) return pricingSchemaPromise;

  pricingSchemaPromise = (async () => {
    await ensureColumn("materials", "retail_price", "REAL NOT NULL DEFAULT 0");
    await ensureColumn("materials", "markup_pct", "REAL");
    await ensureColumn("materials", "list_price", "REAL");
    await ensureColumn("materials", "pricing_mode", "TEXT NOT NULL DEFAULT 'msrp'");
    // part_units may not exist yet on minimal unit tests that only call initDB
    const hasPartUnits = await get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'part_units'",
    );
    if (hasPartUnits) {
      await ensureColumn("part_units", "list_price", "REAL");
    }

    const metaRow = await get<{ value: string }>(
      "SELECT value FROM _meta WHERE key = 'inventory_pricing_mode_backfill_v1'",
    ).catch(() => undefined);

    if (!metaRow) {
      // Guardrail 1: Zero-margin condition MUST be evaluated FIRST before markup_pct or custom retail_price.
      await run(`
        UPDATE materials
        SET pricing_mode = CASE
          WHEN COALESCE(retail_price, 0) <= 0
            OR ABS(COALESCE(retail_price, 0) - COALESCE(unit_cost, 0)) < 0.005
            THEN 'msrp'
          WHEN markup_pct IS NOT NULL AND markup_pct > 0
            THEN 'custom_markup'
          ELSE 'custom_price'
        END
      `);
      await run(
        "INSERT OR REPLACE INTO _meta (key, value) VALUES ('inventory_pricing_mode_backfill_v1', datetime('now'))",
      ).catch(() => undefined);
    }

    pricingSchemaDbRef = db;
  })();

  try {
    await pricingSchemaPromise;
  } finally {
    pricingSchemaPromise = null;
  }
}

export interface ExistingMaterialPricing {
  unit_cost: number;
  retail_price: number;
  list_price: number | null;
  markup_pct: number | null;
  pricing_mode: MaterialPricingMode;
}

/**
 * Resolves updated `unit_cost`, `list_price`, `retail_price`, and `pricing_mode`
 * when a distributor invoice or manual stock receipt brings in a new cost and/or List Price (MSRP).
 */
export function resolveMaterialPricingOnImport(
  existing: ExistingMaterialPricing,
  incoming: {
    unitCost?: number | null;
    listPrice?: number | null;
    allowCostWrite?: boolean;
  },
): {
  unit_cost: number;
  list_price: number | null;
  retail_price: number;
  pricing_mode: MaterialPricingMode;
  markup_pct: number | null;
} {
  const mode = normalizePricingMode(existing.pricing_mode);
  const allowCost = incoming.allowCostWrite !== false;

  const incomingCost =
    allowCost && incoming.unitCost !== undefined && incoming.unitCost !== null && Number(incoming.unitCost) > 0
      ? round2(Number(incoming.unitCost))
      : null;
  const nextUnitCost = incomingCost !== null ? incomingCost : round2(Number(existing.unit_cost || 0));

  const incomingList = sanitizeNullablePositivePrice(incoming.listPrice);
  const existingList = sanitizeNullablePositivePrice(existing.list_price);
  const nextListPrice = incomingList !== null ? incomingList : existingList;

  const existingRetail = round2(Number(existing.retail_price || 0));
  const existingMarkup =
    existing.markup_pct !== null && existing.markup_pct !== undefined && Number.isFinite(Number(existing.markup_pct))
      ? Number(existing.markup_pct)
      : null;

  if (mode === "msrp") {
    const nextRetail = nextListPrice !== null && nextListPrice > 0 ? nextListPrice : existingRetail;
    return {
      unit_cost: nextUnitCost,
      list_price: nextListPrice,
      retail_price: nextRetail,
      pricing_mode: "msrp",
      markup_pct: existingMarkup,
    };
  }

  if (mode === "custom_markup") {
    const nextRetail =
      existingMarkup !== null && nextUnitCost > 0
        ? round2(nextUnitCost * (1 + existingMarkup / 100))
        : existingRetail;
    return {
      unit_cost: nextUnitCost,
      list_price: nextListPrice,
      retail_price: nextRetail,
      pricing_mode: "custom_markup",
      markup_pct: existingMarkup,
    };
  }

  // custom_price: preserve shop's fixed customer price while keeping cost & MSRP current
  return {
    unit_cost: nextUnitCost,
    list_price: nextListPrice,
    retail_price: existingRetail,
    pricing_mode: "custom_price",
    markup_pct: existingMarkup,
  };
}

/**
 * Resolves pricing fields for a brand-new catalog MPN created via invoice import,
 * manual receipt, or `+ New Catalog MPN`.
 */
export function resolveMaterialPricingOnCreate(params: {
  unitCost?: number | null;
  listPrice?: number | null;
  retailPrice?: number | null;
  markupPct?: number | null;
  pricingMode?: MaterialPricingMode | null;
  allowCostWrite?: boolean;
}): {
  unit_cost: number;
  list_price: number | null;
  retail_price: number;
  markup_pct: number | null;
  pricing_mode: MaterialPricingMode;
} {
  const allowCost = params.allowCostWrite !== false;
  const safeCost = allowCost && params.unitCost != null && Number(params.unitCost) >= 0 ? round2(Number(params.unitCost)) : 0;
  const safeList = sanitizeNullablePositivePrice(params.listPrice);
  const safeMarkup =
    allowCost && params.markupPct !== undefined && params.markupPct !== null && Number.isFinite(Number(params.markupPct))
      ? Number(params.markupPct)
      : null;
  const hasExplicitRetail = params.retailPrice !== undefined && params.retailPrice !== null && Number.isFinite(Number(params.retailPrice));
  const explicitRetail = hasExplicitRetail ? round2(Math.max(0, Number(params.retailPrice))) : null;

  let mode: MaterialPricingMode;
  if (params.pricingMode) {
    mode = normalizePricingMode(params.pricingMode);
  } else if (safeMarkup !== null && safeMarkup > 0) {
    mode = "custom_markup";
  } else if (
    explicitRetail !== null &&
    explicitRetail > 0 &&
    (safeList === null || Math.abs(explicitRetail - safeList) >= 0.005)
  ) {
    mode = "custom_price";
  } else {
    mode = "msrp";
  }

  let computedRetail = 0;
  if (mode === "msrp") {
    computedRetail = safeList !== null ? safeList : explicitRetail !== null ? explicitRetail : 0;
  } else if (mode === "custom_markup") {
    if (safeMarkup !== null && safeCost > 0) {
      computedRetail = round2(safeCost * (1 + safeMarkup / 100));
    } else if (explicitRetail !== null) {
      computedRetail = explicitRetail;
    } else {
      computedRetail = safeList ?? safeCost;
    }
  } else {
    computedRetail = explicitRetail !== null ? explicitRetail : safeList ?? safeCost;
  }

  return {
    unit_cost: safeCost,
    list_price: safeList,
    retail_price: computedRetail,
    markup_pct: mode === "custom_markup" ? safeMarkup : null,
    pricing_mode: mode,
  };
}

/**
 * Resolves pricing fields when editing an existing catalog MPN (`PUT /api/materials/:id`).
 */
export function resolveMaterialPricingOnUpdate(
  existing: ExistingMaterialPricing,
  incoming: {
    unit_cost?: number;
    list_price?: number | null;
    retail_price?: number;
    markup_pct?: number | null;
    pricing_mode?: MaterialPricingMode;
  },
  allowCostWrite: boolean,
): {
  unit_cost: number;
  list_price: number | null;
  retail_price: number;
  markup_pct: number | null;
  pricing_mode: MaterialPricingMode;
} {
  const prevMode = normalizePricingMode(existing.pricing_mode);
  const nextCost =
    allowCostWrite && incoming.unit_cost !== undefined ? round2(Math.max(0, Number(incoming.unit_cost))) : round2(Number(existing.unit_cost || 0));
  const nextList =
    incoming.list_price !== undefined ? sanitizeNullablePositivePrice(incoming.list_price) : sanitizeNullablePositivePrice(existing.list_price);
  const prevMarkup =
    existing.markup_pct !== null && existing.markup_pct !== undefined && Number.isFinite(Number(existing.markup_pct))
      ? Number(existing.markup_pct)
      : null;
  const nextMarkupInput =
    allowCostWrite && incoming.markup_pct !== undefined
      ? incoming.markup_pct === null
        ? null
        : Number(incoming.markup_pct)
      : prevMarkup;
  const prevRetail = round2(Number(existing.retail_price || 0));
  const incomingRetail =
    incoming.retail_price !== undefined ? round2(Math.max(0, Number(incoming.retail_price))) : undefined;

  let nextMode: MaterialPricingMode;
  if (incoming.pricing_mode !== undefined) {
    nextMode = normalizePricingMode(incoming.pricing_mode);
  } else if (allowCostWrite && incoming.markup_pct !== undefined && incoming.markup_pct !== null) {
    nextMode = "custom_markup";
  } else if (
    incomingRetail !== undefined &&
    Math.abs(incomingRetail - prevRetail) >= 0.005 &&
    !(prevMode === "msrp" && nextList !== null && Math.abs(incomingRetail - nextList) < 0.005)
  ) {
    nextMode = "custom_price";
  } else {
    nextMode = prevMode;
  }

  let nextRetail = prevRetail;
  let finalMarkup: number | null = nextMarkupInput;

  if (nextMode === "msrp") {
    finalMarkup = null;
    if (nextList !== null && nextList > 0) {
      nextRetail = nextList;
    } else if (incomingRetail !== undefined) {
      nextRetail = incomingRetail;
    }
  } else if (nextMode === "custom_markup") {
    if (finalMarkup !== null && nextCost > 0) {
      nextRetail = round2(nextCost * (1 + finalMarkup / 100));
    } else if (incomingRetail !== undefined) {
      nextRetail = incomingRetail;
    }
  } else {
    // custom_price
    finalMarkup = null;
    nextRetail = incomingRetail !== undefined ? incomingRetail : prevRetail;
  }

  return {
    unit_cost: nextCost,
    list_price: nextList,
    retail_price: nextRetail,
    markup_pct: finalMarkup,
    pricing_mode: nextMode,
  };
}

/**
 * Helper used in invoice import & manual receive to update an existing catalog MPN's
 * pricing fields in-place according to its `pricing_mode`.
 */
export async function applyIncomingPricingToMaterial(
  materialId: string,
  incoming: {
    unitCost?: number | null;
    listPrice?: number | null;
    distributorName?: string;
    allowCostWrite?: boolean;
  },
): Promise<void> {
  await ensureInventoryPricingSchema();
  const existing = await get<{
    unit_cost: number;
    retail_price: number;
    list_price: number | null;
    markup_pct: number | null;
    pricing_mode: string | null;
    supplier: string;
  }>(
    `SELECT COALESCE(unit_cost, 0) AS unit_cost,
            COALESCE(retail_price, 0) AS retail_price,
            list_price,
            markup_pct,
            COALESCE(pricing_mode, 'msrp') AS pricing_mode,
            COALESCE(supplier, '') AS supplier
     FROM materials WHERE id = ?`,
    [materialId],
  );
  if (!existing) return;

  const resolved = resolveMaterialPricingOnImport(
    {
      unit_cost: Number(existing.unit_cost || 0),
      retail_price: Number(existing.retail_price || 0),
      list_price: sanitizeNullablePositivePrice(existing.list_price),
      markup_pct: existing.markup_pct !== null && existing.markup_pct !== undefined ? Number(existing.markup_pct) : null,
      pricing_mode: normalizePricingMode(existing.pricing_mode),
    },
    {
      unitCost: incoming.unitCost,
      listPrice: incoming.listPrice,
      allowCostWrite: incoming.allowCostWrite,
    },
  );

  const nextSupplier = existing.supplier || incoming.distributorName?.trim() || "";
  await run(
    `UPDATE materials
     SET unit_cost = ?, list_price = ?, retail_price = ?, pricing_mode = ?, supplier = ?
     WHERE id = ?`,
    [
      resolved.unit_cost,
      resolved.list_price,
      resolved.retail_price,
      resolved.pricing_mode,
      nextSupplier,
      materialId,
    ],
  );
}
