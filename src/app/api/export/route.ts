import { sql } from "drizzle-orm";
import { q } from "@/lib/db/client";
import ExcelJS from "exceljs";
import { readFilters, whereFor, type Filters } from "@/lib/data";
import { SHARING_STATUS_SQL } from "@/lib/geo/shared";
import { addSheet } from "@/lib/climate/workbook";

export const dynamic = "force-dynamic";
export const maxDuration = 180; // the Excel workbook holds the facilities, services and validation tables together

const COLUMNS = [
  "facility_code",
  "name",
  "common_name",
  "facility_type",
  "operating_status",
  "registration_status",
  "ownership_category",
  "ownership_authority",
  "moh_authority",
  "region_name",
  "district_name",
  "council_name",
  "ward_name",
  "village_name",
  "region_code",
  "council_code",
  "ward_code",
  "date_opened",
  "phone",
  "phone_e164",
  "website",
  "hfr_lat",
  "hfr_lng",
  "confidence",
  "in_ward",
  "distance_to_ward_m",
  "match_source",
  "name_score",
  "geocode_source",
  "geocode_score",
  "location_sharing",
  "shares_location_with",
  "boundary_village",
  "village_check",
  "final_lat",
  "final_lng",
  "sanity_flags",
  "review_decision",
  "notes",
  "services_count",
  "services",
] as const;

const KEY = ["facility_code", "name", "region_name", "council_name", "ward_name"] as const;

/** Narrower datasets, one row per facility (validation) or per service. Always CSV. */
const TABLES = {
  services: {
    columns: [...KEY, "category", "description"],
    select: sql`SELECT f.facility_code, f.name, f.region_name, f.council_name, f.ward_name, s.category, s.description
      FROM facilities f JOIN facility_services s ON s.facility_code = f.facility_code`,
    order: sql`ORDER BY f.facility_code, s.category, s.description`,
  },
  validation: {
    columns: [
      ...KEY,
      "hfr_lat",
      "hfr_lng",
      "confidence",
      "in_ward",
      "distance_to_ward_m",
      "match_source",
      "name_score",
      "geocode_source",
  "geocode_score",
  "location_sharing",
  "shares_location_with",
      "boundary_village",
      "village_check",
      "final_lat",
      "final_lng",
      "sanity_flags",
      "review_decision",
      "notes",
    ],
    select: sql`SELECT f.facility_code, f.name, f.region_name, f.council_name, f.ward_name, f.hfr_lat, f.hfr_lng,
        g.confidence, g.in_ward, g.distance_to_ward_m, g.match_source, g.name_score, g.geocode_source, g.geocode_score, ${SHARING_STATUS_SQL} AS location_sharing, g.shared_with AS shares_location_with, g.boundary_village, g.village_check,
        g.final_lat, g.final_lng, g.sanity_flags, r.decision AS review_decision, g.notes
      FROM facilities f
      JOIN geo_validation g ON g.facility_code = f.facility_code
      LEFT JOIN review_decisions r ON r.facility_code = f.facility_code`,
    order: sql`ORDER BY f.facility_code`,
  },
} as const;

const csvCell = (v: unknown) => {
  if (v == null) return "";
  const s = Array.isArray(v) ? v.join("|") : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** Stream the body in chunks (Vercel caps non-streamed responses at 4.5 MB). */
function streamOf(parts: Iterable<string>): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const it = parts[Symbol.iterator]();
  return new ReadableStream({
    pull(controller) {
      let buf = "";
      for (let i = 0; i < 500; i++) {
        const n = it.next();
        if (n.done) {
          if (buf) controller.enqueue(enc.encode(buf));
          controller.close();
          return;
        }
        buf += n.value;
      }
      controller.enqueue(enc.encode(buf));
    },
  });
}

const tableRows = (name: keyof typeof TABLES, filters: Filters) =>
  q<Record<string, unknown>>(sql`${TABLES[name].select} WHERE ${whereFor(filters)} ${TABLES[name].order}`);

const facilityRows = (filters: Filters) =>
  q<Record<string, unknown>>(sql`
    SELECT f.facility_code, f.name, f.common_name, f.facility_type, f.operating_status, f.registration_status,
           f.ownership_category, f.ownership_authority, f.moh_authority, f.region_name, f.district_name, f.council_name,
           f.ward_name, f.village_name, f.region_code, f.council_code, f.ward_code, f.date_opened, f.phone, f.phone_e164, f.website, f.hfr_lat, f.hfr_lng,
           g.confidence, g.in_ward, g.distance_to_ward_m, g.match_source, g.name_score, g.geocode_source, g.geocode_score, ${SHARING_STATUS_SQL} AS location_sharing, g.shared_with AS shares_location_with, g.boundary_village, g.village_check,
           g.final_lat, g.final_lng, g.sanity_flags, r.decision AS review_decision, g.notes,
           (SELECT count(*)::int FROM facility_services s WHERE s.facility_code = f.facility_code) AS services_count,
           (SELECT array_agg(s.category || ': ' || s.description ORDER BY s.category, s.description)
              FROM facility_services s WHERE s.facility_code = f.facility_code) AS services
    FROM facilities f
    LEFT JOIN geo_validation g ON g.facility_code = f.facility_code
    LEFT JOIN review_decisions r ON r.facility_code = f.facility_code
    WHERE ${whereFor(filters)}
    ORDER BY f.facility_code`);

/** Every facility matching the filters (not only climate-sensitive ones): a summary, then the facilities, services and validation sheets. */
async function registryWorkbook(filters: Filters): Promise<Buffer> {
  const [facilities, services, validation] = await Promise.all([facilityRows(filters), tableRows("services", filters), tableRows("validation", filters)]);
  const applied = Object.entries(filters).filter(([, v]) => v);
  const summary = [
    { item: "Generated", value: new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC" },
    { item: "Filters", value: applied.length ? applied.map(([k, v]) => `${k} = ${v}`).join("; ") : "None (whole registry)" },
    { item: "Facilities", value: facilities.length },
    { item: "Facility service rows", value: services.length },
    { item: "Validation rows", value: validation.length, note: "Facilities that have not been geo-checked yet have no validation row." },
  ];
  const wb = new ExcelJS.Workbook();
  wb.creator = "HFR Pipeline";
  wb.created = new Date();
  addSheet(wb, "Summary", { columns: ["item", "value", "note"], rows: summary });
  addSheet(wb, "Facilities", { columns: [...COLUMNS], rows: facilities });
  addSheet(wb, "Services", { columns: [...TABLES.services.columns], rows: services });
  addSheet(wb, "Validation", { columns: [...TABLES.validation.columns], rows: validation });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const filters = readFilters(url.searchParams);
  if (url.searchParams.get("format") === "xlsx") {
    const buffer = await registryWorkbook(filters);
    return new Response(new Uint8Array(buffer), {
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="hfr-registry-${new Date().toISOString().slice(0, 10)}.xlsx"`,
      },
    });
  }
  const tableParam = url.searchParams.get("table");
  const table = tableParam === "services" || tableParam === "validation" ? TABLES[tableParam] : null;
  if (table) {
    const data = await tableRows(tableParam as keyof typeof TABLES, filters);
    const cols = table.columns as readonly string[];
    function* tableLines() {
      yield "﻿" + cols.join(",") + "\n";
      for (const r of data) yield cols.map((c) => csvCell(r[c])).join(",") + "\n";
    }
    return new Response(streamOf(tableLines()), {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="hfr-${tableParam}-${new Date().toISOString().slice(0, 10)}.csv"`,
      },
    });
  }
  const format = url.searchParams.get("format") === "geojson" ? "geojson" : "csv";
  const rows = await facilityRows(filters);
  const stamp = new Date().toISOString().slice(0, 10);

  if (format === "geojson") {
    function* parts() {
      yield '{"type":"FeatureCollection","features":[';
      let first = true;
      for (const r of rows) {
        // HFR coordinates only for facilities not checked yet (no grade); a point the pipeline rejected stays without geometry.
        const checked = r.confidence != null;
        const lat = (checked ? r.final_lat : r.hfr_lat) as number | null;
        const lng = (checked ? r.final_lng : r.hfr_lng) as number | null;
        const feature = {
          type: "Feature",
          geometry: lat != null && lng != null ? { type: "Point", coordinates: [Number(lng), Number(lat)] } : null,
          properties: r,
        };
        yield (first ? "" : ",") + JSON.stringify(feature);
        first = false;
      }
      yield "]}";
    }
    return new Response(streamOf(parts()), {
      headers: {
        "Content-Type": "application/geo+json",
        "Content-Disposition": `attachment; filename="hfr-facilities-${stamp}.geojson"`,
      },
    });
  }
  function* lines() {
    yield "\uFEFF" + COLUMNS.join(",") + "\n";
    for (const r of rows) yield COLUMNS.map((c) => csvCell(r[c])).join(",") + "\n";
  }
  return new Response(streamOf(lines()), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="hfr-facilities-${stamp}.csv"`,
    },
  });
}
