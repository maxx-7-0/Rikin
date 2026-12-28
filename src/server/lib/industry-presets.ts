import { get, query, run } from "../db.js";
import { ensureSuiteMigrations } from "../fsm-auth-webhooks.js";
import { ensureFsmMigrations } from "../fsm-extensions.js";
import { ensureJobTemplatesSchema } from "../fsm-templates-sla.js";

export interface IndustryPresetServiceType {
  name: string;
  description: string;
  default_duration: number;
  default_price: number;
  color: string;
  checklist_items: string[];
}

export interface IndustryPresetJobTemplate {
  name: string;
  description: string;
  service_type_name: string;
  default_priority: "low" | "normal" | "high" | "urgent";
  default_duration: number;
  default_price: number;
  default_notes: string;
  checklist_items: string[];
}

export interface IndustryPresetQuickNote {
  label: string;
  content: string;
  category: string;
}

export interface IndustryPresetPack {
  id: string;
  name: string;
  tagline: string;
  description: string;
  service_types: IndustryPresetServiceType[];
  job_templates: IndustryPresetJobTemplate[];
  quick_notes: IndustryPresetQuickNote[];
}

export const INDUSTRY_PRESET_PACKS: IndustryPresetPack[] = [
  {
    id: "appliance_repair",
    name: "Appliance Repair",
    tagline: "Major home appliances, diagnostics, and sealed-system service",
    description:
      "Starter service types, inspection checklists, job templates, and quick-note chips tailored for residential appliance repair shops.",
    service_types: [
      {
        name: "Appliance Diagnostic",
        description: "Initial troubleshooting, error code pull, electrical/mechanical testing, and flat-rate estimate.",
        default_duration: 60,
        default_price: 95,
        color: "#2563eb",
        checklist_items: [
          "Verify model & serial tag photo captured",
          "Check power supply, breaker, and outlet polarity",
          "Pull diagnostic fault codes and test suspected components",
          "Present written repair estimate for customer approval",
        ],
      },
      {
        name: "Sealed System Repair",
        description: "Compressor, evaporator, condenser, filter drier, nitrogen pressure test, vacuum, and refrigerant weigh-in.",
        default_duration: 180,
        default_price: 495,
        color: "#0ea5e9",
        checklist_items: [
          "Recover existing refrigerant per EPA Section 608 protocol",
          "Replace compressor / evaporator and install new filter drier",
          "Nitrogen pressure test for leaks and pull deep vacuum (< 500 microns)",
          "Weigh in factory refrigerant charge and log frost pattern / temps",
        ],
      },
      {
        name: "Washer & Dryer Repair",
        description: "Drive belts, drain pumps, heating elements, thermistors, control boards, and drum rollers.",
        default_duration: 90,
        default_price: 185,
        color: "#8b5cf6",
        checklist_items: [
          "Inspect water inlet hoses, drain hose, and venting airflow",
          "Test heating circuit / motor amperage under load",
          "Run spin / heat test cycle and confirm zero leaks",
        ],
      },
      {
        name: "Kitchen & Cooking Repair",
        description: "Ranges, wall ovens, dishwashers, microwaves, and built-in cooktops.",
        default_duration: 90,
        default_price: 175,
        color: "#f59e0b",
        checklist_items: [
          "Check gas shutoff / 240V terminal block before servicing",
          "Calibrate oven temperature or run dishwasher wash/drain test",
          "Confirm door seal, latch alignment, and safe operation",
        ],
      },
    ],
    job_templates: [
      {
        name: "Refrigerator Not Cooling Call",
        description: "Standard fridge/freezer warm complaint diagnostic and airflow/frost check.",
        service_type_name: "Appliance Diagnostic",
        default_priority: "high",
        default_duration: 60,
        default_price: 95,
        default_notes: "Check fresh food & freezer temps, condenser coil cleanliness, evaporator fan, and defrost circuit.",
        checklist_items: [
          "Measure freezer and fresh food compartment temperatures",
          "Verify condenser fan and compressor amp draw",
          "Inspect evaporator frost pattern and defrost heater/thermistor",
        ],
      },
      {
        name: "Washer Leak / Drain Fault",
        description: "Washer not draining, spinning, or leaking water during cycle.",
        service_type_name: "Washer & Dryer Repair",
        default_priority: "normal",
        default_duration: 75,
        default_price: 165,
        default_notes: "Inspect coin trap, drain pump resistance, door boot bellows, and water inlet valves.",
        checklist_items: [
          "Clear debris from pump filter and inspect hoses",
          "Test drain pump and pressure switch",
          "Verify leak-free rinse and high-speed spin",
        ],
      },
    ],
    quick_notes: [
      {
        label: "Diag Fee Applied",
        content: "Diagnostic completed; quoted repair with diagnostic fee credited toward approved repair.",
        category: "diagnostic",
      },
      {
        label: "Parts Ordered (OEM)",
        content: "Identified failed component and placed OEM part order. Follow-up install visit will be scheduled upon arrival.",
        category: "parts",
      },
      {
        label: "Sealed System Verified",
        content: "Pressure tested, evacuated below 500 microns, weighed in factory charge, and confirmed proper cooling.",
        category: "completion",
      },
      {
        label: "Dryer Vent Restricted",
        content: "Advised customer that exterior dryer vent airflow is restricted; recommended professional vent cleaning.",
        category: "safety",
      },
    ],
  },
  {
    id: "residential_hvac",
    name: "Residential HVAC",
    tagline: "Cooling, heating, seasonal tune-ups, and IAQ service",
    description:
      "Service types, combustion/refrigerant checklists, job templates, and quick notes built for residential heating & air contractors.",
    service_types: [
      {
        name: "HVAC No-Cool / No-Heat",
        description: "Urgent residential cooling or heating failure diagnostic and repair.",
        default_duration: 90,
        default_price: 119,
        color: "#ef4444",
        checklist_items: [
          "Check thermostat call, low-voltage transformer, and float switch",
          "Inspect air filter, blower wheel, and capacitor microfarads",
          "Measure supply/return delta-T and static pressure",
          "Review safety controls, amp draws, and repair options with homeowner",
        ],
      },
      {
        name: "Seasonal HVAC Tune-Up",
        description: "Spring AC or Fall furnace preventative maintenance inspection and cleaning.",
        default_duration: 75,
        default_price: 129,
        color: "#10b981",
        checklist_items: [
          "Clean outdoor condenser coil and flush condensate drain line",
          "Test run capacitors, contactor pitting, and motor amp draws",
          "Check superheat / subcooling or furnace flame sensor & heat exchanger",
          "Document filter size and leave system operating report",
        ],
      },
      {
        name: "HVAC System Replacement",
        description: "Full condenser, air handler, heat pump, or furnace installation and commissioning.",
        default_duration: 420,
        default_price: 0,
        color: "#2563eb",
        checklist_items: [
          "Confirm permit, load calculation, and equipment model match",
          "Braze with nitrogen purge, pressure test, and pull < 500 micron vacuum",
          "Commission airflow, static pressure, charge, and thermostat staging",
          "Walk homeowner through warranty registration and filter maintenance",
        ],
      },
      {
        name: "Ductwork & Airflow Service",
        description: "Static pressure balancing, duct sealing, return sizing, and IAQ accessories.",
        default_duration: 120,
        default_price: 225,
        color: "#6366f1",
        checklist_items: [
          "Measure total external static pressure (TESP)",
          "Inspect plenums, dampers, and register boots for leakage",
          "Verify balanced CFM across supply registers",
        ],
      },
    ],
    job_templates: [
      {
        name: "AC Not Cooling Diagnostic",
        description: "Summer cooling failure call with refrigerant, electrical, and drain line checks.",
        service_type_name: "HVAC No-Cool / No-Heat",
        default_priority: "urgent",
        default_duration: 90,
        default_price: 119,
        default_notes: "Check condensate safety switch, dual run capacitor, contactor, and evaporator coil icing.",
        checklist_items: [
          "Verify thermostat cooling call and 24V at condenser contactor",
          "Test dual capacitor uF ratings against manufacturer spec",
          "Log suction/liquid pressures, superheat, subcooling, and delta-T",
        ],
      },
      {
        name: "Fall Furnace Safety Tune-Up",
        description: "Pre-winter heating inspection including heat exchanger and gas manifold checks.",
        service_type_name: "Seasonal HVAC Tune-Up",
        default_priority: "normal",
        default_duration: 75,
        default_price: 129,
        default_notes: "Clean flame sensor, inspect inducer draft motor, check gas pressure and temperature rise.",
        checklist_items: [
          "Inspect heat exchanger and verify carbon monoxide safety",
          "Clean flame sensor and test igniter ohms",
          "Measure gas manifold pressure and supply/return temperature rise",
        ],
      },
    ],
    quick_notes: [
      {
        label: "Delta-T Verified",
        content: "System running within manufacturer spec; verified proper supply/return temperature split.",
        category: "completion",
      },
      {
        label: "Capacitor Weak/Replaced",
        content: "Measured run capacitor out of tolerance (>10% drop) and replaced with OEM-rated capacitor.",
        category: "diagnostic",
      },
      {
        label: "Condensate Drain Cleared",
        content: "Cleared clogged condensate drain line, flushed trap, and tested float safety switch.",
        category: "completion",
      },
      {
        label: "Refrigerant Leak Suspected",
        content: "Low refrigerant charge detected; recommended electronic leak search before recharging system.",
        category: "safety",
      },
    ],
  },
  {
    id: "commercial_refrigeration",
    name: "Commercial Refrigeration",
    tagline: "Walk-ins, ice machines, prep tables, and EPA compliance",
    description:
      "Commercial kitchen & cold-chain service types, temperature/EPA checklists, templates, and field notes.",
    service_types: [
      {
        name: "Walk-In Cooler / Freezer Emergency",
        description: "High-temp alarm diagnostic and repair for walk-in boxes and condensing units.",
        default_duration: 120,
        default_price: 165,
        color: "#dc2626",
        checklist_items: [
          "Record box temperature, setpoint, and alarm history on arrival",
          "Inspect evaporator fans, defrost clock/termination, and iced coils",
          "Check head/suction pressures, sight glass, and TXV superheat",
          "Confirm box pulling down steadily before departure",
        ],
      },
      {
        name: "Ice Machine Descale & Sanitize",
        description: "Full commercial ice maker cleaning, food-safe descaling, sanitizing, and water filter swap.",
        default_duration: 120,
        default_price: 265,
        color: "#0284c7",
        checklist_items: [
          "Discard bin ice and inspect water curtain, distributor tube, and probe",
          "Run nickel-safe descaler and food-grade sanitizer cycle",
          "Replace water filter cartridge and clean air-cooled condenser coil",
          "Verify harvest cycle time and discard first batch of ice",
        ],
      },
      {
        name: "Reach-In / Prep Table Repair",
        description: "Under-counter coolers, sandwich prep tables, merchandisers, and door gaskets.",
        default_duration: 90,
        default_price: 145,
        color: "#7c3aed",
        checklist_items: [
          "Clean grease-laden condenser coil and verify fan airflow",
          "Test electronic temperature controller, relay, and overload",
          "Inspect door gaskets, hinges, and cabinet seal integrity",
        ],
      },
      {
        name: "EPA Leak Check & Recovery",
        description: "Commercial refrigerant leak detection, repair verification, and EPA 608 logging.",
        default_duration: 120,
        default_price: 210,
        color: "#0d9488",
        checklist_items: [
          "Perform electronic and soap-bubble leak inspection across joints/coils",
          "Log refrigerant type, recovered lbs, and added lbs for EPA 608 record",
          "Complete follow-up verification leak test after repair",
        ],
      },
    ],
    job_templates: [
      {
        name: "Walk-In High-Temp Emergency",
        description: "Urgent commercial walk-in cooler or freezer above safe food-holding temperature.",
        service_type_name: "Walk-In Cooler / Freezer Emergency",
        default_priority: "urgent",
        default_duration: 120,
        default_price: 165,
        default_notes: "Check door closer/strip curtains, evaporator ice buildup, defrost heaters, and condensing unit power.",
        checklist_items: [
          "Log arrival box temp and check breaker / disconnect",
          "Inspect evaporator coil for frost blockage and test defrost termination",
          "Verify condensing pressures, oil level, and pull-down temp",
        ],
      },
      {
        name: "Quarterly Ice Maker PM",
        description: "Scheduled commercial ice machine descale, sanitize, and filter maintenance.",
        service_type_name: "Ice Machine Descale & Sanitize",
        default_priority: "normal",
        default_duration: 120,
        default_price: 265,
        default_notes: "Bring nickel-safe scale remover, food-grade sanitizer, and replacement water filter.",
        checklist_items: [
          "Descale evaporator plate and sanitize water-zone components",
          "Clean condenser coil and replace inline water filter",
          "Confirm harvest cycle duration and cube thickness",
        ],
      },
    ],
    quick_notes: [
      {
        label: "Box Pulling Down",
        content: "Repaired fault and verified box temperature pulling down steadily toward setpoint.",
        category: "completion",
      },
      {
        label: "Condenser Impacted",
        content: "Cleaned heavily grease/dust-impacted condenser coil causing high head pressure cutout.",
        category: "diagnostic",
      },
      {
        label: "EPA 608 Charge Logged",
        content: "Logged refrigerant type, recovery weight, and recharge weight per EPA Section 608 guidelines.",
        category: "compliance",
      },
      {
        label: "Manager Sign-Off",
        content: "Reviewed equipment temps and maintenance recommendations with kitchen manager on site.",
        category: "completion",
      },
    ],
  },
  {
    id: "multi_trade",
    name: "Multi-Trade",
    tagline: "Combined appliance, HVAC, commercial cooling, and general maintenance",
    description:
      "Balanced starter kit for multi-discipline service shops handling residential appliances, HVAC, and light commercial equipment.",
    service_types: [
      {
        name: "General Service Diagnostic",
        description: "Multi-trade troubleshooting visit covering appliances, HVAC, or facility equipment.",
        default_duration: 60,
        default_price: 99,
        color: "#2563eb",
        checklist_items: [
          "Photograph equipment nameplate (model & serial)",
          "Perform electrical, mechanical, and safety inspection",
          "Present itemized repair quote before proceeding",
        ],
      },
      {
        name: "HVAC & Cooling Service",
        description: "Heating, cooling, and thermostat diagnostics or seasonal maintenance.",
        default_duration: 90,
        default_price: 125,
        color: "#0ea5e9",
        checklist_items: [
          "Verify thermostat controls and electrical safety switches",
          "Inspect filters, coils, drains, and temperature split",
          "Document system readings in completion notes",
        ],
      },
      {
        name: "Preventative Maintenance Visit",
        description: "Scheduled multi-point equipment inspection and cleaning agreement visit.",
        default_duration: 90,
        default_price: 149,
        color: "#10b981",
        checklist_items: [
          "Clean accessible coils, filters, and condensate drains",
          "Inspect belts, seals, electrical terminals, and safety cutouts",
          "Report worn components for proactive replacement",
        ],
      },
      {
        name: "Return Part Installation",
        description: "Follow-up visit to install ordered OEM parts and verify full system operation.",
        default_duration: 75,
        default_price: 0,
        color: "#8b5cf6",
        checklist_items: [
          "Confirm received part matches ticket & equipment model",
          "Install part cleanly and test full operational cycle",
          "Collect remaining invoice balance and customer signature",
        ],
      },
    ],
    job_templates: [
      {
        name: "Multi-Equipment PM Walkthrough",
        description: "Commercial or residential preventative maintenance check across multiple units.",
        service_type_name: "Preventative Maintenance Visit",
        default_priority: "normal",
        default_duration: 120,
        default_price: 195,
        default_notes: "Inspect all listed site assets, log model/serial updates, and flag upcoming repair items.",
        checklist_items: [
          "Inspect each unit on site and update asset status",
          "Replace consumables / filters and clean coils",
          "Capture before/after photos and publish Service Report",
        ],
      },
      {
        name: "OEM Part Return Install",
        description: "Scheduled return visit once special-order parts arrive in warehouse/van stock.",
        service_type_name: "Return Part Installation",
        default_priority: "normal",
        default_duration: 75,
        default_price: 0,
        default_notes: "Verify part bin tag before departure; credit previously collected deposit on final invoice.",
        checklist_items: [
          "Verify part staged on truck prior to arrival",
          "Install replacement part and verify normal cycle",
          "Review warranty terms with customer",
        ],
      },
    ],
    quick_notes: [
      {
        label: "Customer Approved Quote",
        content: "Customer reviewed and approved itemized estimate on site; proceeded with repair.",
        category: "diagnostic",
      },
      {
        label: "Return Visit Needed",
        content: "Special-order OEM part required; office will contact customer to schedule return installation.",
        category: "parts",
      },
      {
        label: "Tested & Verified",
        content: "Completed repair and ran full operational test cycle; equipment operating safely within spec.",
        category: "completion",
      },
    ],
  },
];

export function listIndustryPresets() {
  return INDUSTRY_PRESET_PACKS.map((pack) => ({
    id: pack.id,
    name: pack.name,
    tagline: pack.tagline,
    description: pack.description,
    counts: {
      service_types: pack.service_types.length,
      checklist_items: pack.service_types.reduce((sum, st) => sum + st.checklist_items.length, 0),
      job_templates: pack.job_templates.length,
      quick_notes: pack.quick_notes.length,
    },
    service_types: pack.service_types.map((st) => ({
      name: st.name,
      default_duration: st.default_duration,
      default_price: st.default_price,
      checklist_count: st.checklist_items.length,
    })),
    job_templates: pack.job_templates.map((jt) => ({
      name: jt.name,
      default_priority: jt.default_priority,
      checklist_count: jt.checklist_items.length,
    })),
    quick_notes: pack.quick_notes.map((qn) => ({
      label: qn.label,
      category: qn.category,
    })),
  }));
}

export interface ApplyIndustryPresetResult {
  pack_id: string;
  pack_name: string;
  appended: {
    service_types: number;
    checklist_items: number;
    job_templates: number;
    quick_notes: number;
  };
  skipped: {
    service_types: number;
    checklist_items: number;
    job_templates: number;
    quick_notes: number;
  };
}

/**
 * Strictly append-only preset loader:
 * - Inserts missing service types, checklist steps, job templates, and quick-note chips.
 * - NEVER overwrites or deletes existing shop records (case-insensitive name/label dedupe).
 */
export async function applyIndustryPresetPack(packId: string): Promise<ApplyIndustryPresetResult> {
  const pack = INDUSTRY_PRESET_PACKS.find((p) => p.id === packId);
  if (!pack) {
    throw new Error(`Unknown industry preset pack: ${packId}`);
  }

  await Promise.all([
    ensureSuiteMigrations(),
    ensureFsmMigrations(),
    ensureJobTemplatesSchema(),
  ]);

  const appended = {
    service_types: 0,
    checklist_items: 0,
    job_templates: 0,
    quick_notes: 0,
  };
  const skipped = {
    service_types: 0,
    checklist_items: 0,
    job_templates: 0,
    quick_notes: 0,
  };

  // 1. Service Types & Auto-Checklists (strictly append-only)
  const existingTypes = await query<{ id: string; name: string }>("SELECT id, name FROM service_types");
  const stIdByLowerName = new Map(existingTypes.map((st) => [st.name.trim().toLowerCase(), st.id]));

  for (const st of pack.service_types) {
    const key = st.name.trim().toLowerCase();
    let stId = stIdByLowerName.get(key);
    if (!stId) {
      const inserted = await get<{ id: string }>(
        `INSERT INTO service_types (name, description, default_duration, default_price, color)
         VALUES (?, ?, ?, ?, ?)
         RETURNING id`,
        [st.name, st.description, st.default_duration, st.default_price, st.color],
      );
      if (inserted?.id) {
        stId = inserted.id;
        stIdByLowerName.set(key, stId);
        appended.service_types += 1;
      }
    } else {
      skipped.service_types += 1;
    }

    if (stId && st.checklist_items.length > 0) {
      const existingSteps = await query<{ label: string; sort_order: number }>(
        "SELECT label, sort_order FROM service_type_checklists WHERE service_type_id = ?",
        [stId],
      );
      const existingStepLabels = new Set(existingSteps.map((s) => s.label.trim().toLowerCase()));
      let nextOrder = existingSteps.reduce((max, s) => Math.max(max, Number(s.sort_order) || 0), 0);

      for (const stepLabel of st.checklist_items) {
        const normLabel = stepLabel.trim().toLowerCase();
        if (existingStepLabels.has(normLabel)) {
          skipped.checklist_items += 1;
          continue;
        }
        nextOrder += 1;
        await run(
          "INSERT INTO service_type_checklists (service_type_id, label, sort_order) VALUES (?, ?, ?)",
          [stId, stepLabel.trim(), nextOrder],
        );
        existingStepLabels.add(normLabel);
        appended.checklist_items += 1;
      }
    }
  }

  // 2. Job Templates (strictly append-only)
  const existingTemplates = await query<{ name: string }>("SELECT name FROM job_templates");
  const existingTplNames = new Set(existingTemplates.map((t) => t.name.trim().toLowerCase()));

  for (const tpl of pack.job_templates) {
    const normName = tpl.name.trim().toLowerCase();
    if (existingTplNames.has(normName)) {
      skipped.job_templates += 1;
      continue;
    }
    const stId = stIdByLowerName.get(tpl.service_type_name.trim().toLowerCase()) ?? null;
    await run(
      `INSERT OR IGNORE INTO job_templates (
         name, description, service_type_id, default_priority, default_duration,
         default_price, default_notes, custom_fields_json, tag_ids_json, checklist_json, is_active
       ) VALUES (?, ?, ?, ?, ?, ?, ?, '{}', '[]', ?, 1)`,
      [
        tpl.name.trim(),
        tpl.description,
        stId,
        tpl.default_priority,
        tpl.default_duration,
        tpl.default_price,
        tpl.default_notes,
        JSON.stringify(tpl.checklist_items),
      ],
    );
    existingTplNames.add(normName);
    appended.job_templates += 1;
  }

  // 3. Field Quick-Note Presets (strictly append-only)
  const existingNotes = await query<{ label: string; sort_order: number }>(
    "SELECT label, sort_order FROM quick_note_presets",
  );
  const existingNoteLabels = new Set(existingNotes.map((n) => n.label.trim().toLowerCase()));
  let nextNoteOrder = existingNotes.reduce((max, n) => Math.max(max, Number(n.sort_order) || 0), 0);

  for (const note of pack.quick_notes) {
    const normLabel = note.label.trim().toLowerCase();
    if (existingNoteLabels.has(normLabel)) {
      skipped.quick_notes += 1;
      continue;
    }
    nextNoteOrder += 1;
    await run(
      "INSERT INTO quick_note_presets (label, content, category, sort_order) VALUES (?, ?, ?, ?)",
      [note.label.trim(), note.content.trim(), note.category, nextNoteOrder],
    );
    existingNoteLabels.add(normLabel);
    appended.quick_notes += 1;
  }

  return {
    pack_id: pack.id,
    pack_name: pack.name,
    appended,
    skipped,
  };
}
