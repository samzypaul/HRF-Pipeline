import { sql, type SQL } from "drizzle-orm";
import { q } from "../db/client";
import { POINT_LAT, POINT_LNG, whereFor, type Filters } from "../data";
import { normAdmin } from "../geo/wards";
import { councilPolygon } from "../geo/council";

/**
 * A static map of the facilities matching the filters, drawn like an R / Python plot: only the selected area (ward, council,
 * region, or the whole country) with its inner boundaries, the points coloured by confidence, a legend, a scale bar,
 * a north arrow and the source. Returned as SVG; the route turns it into PNG when asked.
 */

const COLORS: Record<string, string> = { high: "#1a7f4b", medium: "#d69e2e", low: "#c0392b", unchecked: "#8a94a3" };
const LABELS: Record<string, string> = { high: "High confidence", medium: "Medium confidence", low: "Low confidence", unchecked: "Not checked yet" };

const W = 1600;
const H = 1200;
/** The map panel; the legend and scale bar sit in a strip below it so they never cover the area. */
const MAP = { x: 40, y: 120, w: W - 80, h: H - 310 };
const STRIP_Y = MAP.y + MAP.h + 45;
/** The scale bar has its own row under the legend, so a long legend never runs into it. */
const SCALE_Y = STRIP_Y + 60;

type Geo = { type: "Polygon"; coordinates: number[][][] } | { type: "MultiPolygon"; coordinates: number[][][][] };

interface Area {
  title: string;
  /** SQL that yields one geometry: the selected area */
  geom: SQL;
  /** SQL rows (name, geom) of the boundaries drawn inside it */
  inner: SQL;
  innerKind: string;
}

/** Separator between subtitle parts (a middle dot, written as an escape so the file stays plain ASCII). */
const SEP = " · ";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/**
 * Ward polygons of the HFR wards under a council (admin_units level 4, then the crosswalk). Several HFR wards split since the
 * boundary file was made can point at the same polygon, so each polygon is returned once.
 */
const wardsOfCouncil = (council: string) => sql`
  SELECT DISTINCT ON (wb.id) wb.name, wb.geom FROM admin_units au
  JOIN ward_crosswalk cw ON cw.ward_code = au.code JOIN ward_boundaries wb ON wb.id = cw.boundary_id
  WHERE au.level = 4 AND au.parent_code = ${council}`;

/** Ward polygons of the HFR wards under a region (region, district, council, ward), each polygon once. */
const wardsOfRegion = (region: string) => sql`
  SELECT DISTINCT ON (wb.id) wb.name, wb.geom FROM admin_units r
  JOIN admin_units d ON d.parent_code = r.code AND d.level = 2
  JOIN admin_units c ON c.parent_code = d.code AND c.level = 3
  JOIN admin_units au ON au.parent_code = c.code AND au.level = 4
  JOIN ward_crosswalk cw ON cw.ward_code = au.code JOIN ward_boundaries wb ON wb.id = cw.boundary_id
  WHERE r.code = ${region}`;

const unitName = async (code: string) => (await q<{ name: string }>(sql`SELECT name FROM admin_units WHERE code = ${code}`))[0]?.name ?? code;

/** The narrowest area the filters select: ward, else council, else region, else Tanzania. */
async function resolveArea(f: Filters): Promise<Area | null> {
  if (f.ward) {
    const geom = sql`(SELECT wb.geom FROM ward_crosswalk cw JOIN ward_boundaries wb ON wb.id = cw.boundary_id WHERE cw.ward_code = ${f.ward})`;
    const [ok] = await q<{ n: number }>(sql`SELECT count(*)::int n FROM ward_crosswalk WHERE ward_code = ${f.ward}`);
    if (!ok?.n) return null;
    return {
      title: `${await unitName(f.ward)} ward`,
      geom,
      inner: sql`SELECT v.name, v.geom FROM village_boundaries v WHERE ST_Contains(${geom}, ST_PointOnSurface(v.geom))`,
      innerKind: "villages",
    };
  }
  if (f.council) {
    const [c] = await q<{ council_name: string | null; region_name: string | null }>(sql`
      SELECT council_name, region_name FROM facilities WHERE council_code = ${f.council} AND council_name IS NOT NULL LIMIT 1`);
    const poly = c ? await councilPolygon(c.council_name, c.region_name) : null;
    const wards = wardsOfCouncil(f.council);
    const geom = poly ? sql`(SELECT geom FROM council_boundaries WHERE id = ${poly.id})` : sql`(SELECT ST_Union(geom) FROM (${wards}) w)`;
    return {
      title: c?.council_name ?? (await unitName(f.council)),
      geom,
      inner: poly ? sql`SELECT wb.name, wb.geom FROM ward_boundaries wb WHERE ST_Contains(${geom}, ST_PointOnSurface(wb.geom))` : wards,
      innerKind: "wards",
    };
  }
  if (f.region) {
    const name = await unitName(f.region);
    const councils = await q<{ id: number; region_name: string | null }>(sql`SELECT id, region_name FROM council_boundaries`);
    const ids = councils.filter((c) => normAdmin(c.region_name) === normAdmin(name)).map((c) => c.id);
    if (ids.length) {
      const list = sql.join(ids.map((id) => sql`${id}`), sql`, `);
      return {
        title: name,
        geom: sql`(SELECT ST_Union(geom) FROM council_boundaries WHERE id IN (${list}))`,
        inner: sql`SELECT name, geom FROM council_boundaries WHERE id IN (${list})`,
        innerKind: "councils",
      };
    }
    // No council polygons for this region (Dar es Salaam in the current file): build it from its ward polygons.
    const wards = wardsOfRegion(f.region);
    return { title: name, geom: sql`(SELECT ST_Union(geom) FROM (${wards}) w)`, inner: wards, innerKind: "wards" };
  }
  return {
    title: "Tanzania",
    geom: sql`(SELECT ST_Union(geom) FROM council_boundaries)`,
    inner: sql`SELECT region_name AS name, ST_Union(geom) AS geom FROM council_boundaries GROUP BY region_name`,
    innerKind: "regions",
  };
}

function filterSummary(f: Filters): string {
  const parts: string[] = [];
  if (f.type) parts.push(f.type);
  if (f.confidence) parts.push(`confidence: ${f.confidence}`);
  if (f.climate) parts.push(`climate services: ${f.climate}`);
  if (f.issue) parts.push(`issue: ${f.issue.replace(/_/g, " ")}`);
  if (f.q) parts.push(`search: "${f.q}"`);
  return parts.join(SEP);
}

/**
 * quality: every point coloured by how sure the pipeline is of its location (for the data team).
 * coverage: each inner area shaded by how many facilities it has, with the facilities as small dots (for decision makers).
 */
export type MapStyle = "quality" | "coverage";

/** One-hue sequential ramp, light (few) to dark (many); areas with no facility stay white so gaps stand out. */
const COVERAGE_RAMP = ["#cce3fd", "#84b9f3", "#338ced", "#2370cd", "#0f4a96"];
const NO_FACILITY = "#ffffff";

/** Up to five classes from the quintiles of the non-zero counts, as inclusive [from, to] ranges with their colour. */
export function coverageClasses(counts: number[]): { from: number; to: number; color: string }[] {
  const nz = counts.filter((n) => n > 0).sort((a, b) => a - b);
  if (nz.length === 0) return [];
  const uppers = [...new Set([0.2, 0.4, 0.6, 0.8].map((p) => nz[Math.min(nz.length - 1, Math.floor(p * nz.length))]).concat(nz[nz.length - 1]))];
  const ramp = uppers.length === 1 ? [COVERAGE_RAMP[2]] : uppers.map((_, i) => COVERAGE_RAMP[Math.round((i * (COVERAGE_RAMP.length - 1)) / (uppers.length - 1))]);
  return uppers.map((to, i) => ({ from: i === 0 ? 1 : uppers[i - 1] + 1, to, color: ramp[i] }));
}

export async function renderMapSvg(f: Filters, style: MapStyle = "quality"): Promise<{ svg: string; filename: string } | null> {
  const coverage = style === "coverage";
  const area = await resolveArea(f);
  if (!area) return null;

  const [box] = await q<{ w: number | null; s: number; e: number; n: number }>(sql`
    WITH a AS (SELECT ${area.geom} AS g) SELECT ST_XMin(g) w, ST_YMin(g) s, ST_XMax(g) e, ST_YMax(g) n FROM a`);
  if (!box || box.w == null) return null;
  const { w: west, s: south, e: east, n: north } = box as { w: number; s: number; e: number; n: number };
  // Simplify to about a pixel at this size, so a country map stays small and quick.
  const tol = Math.max(east - west, north - south) / 3000;

  const [outline] = await q<{ g: string }>(sql`SELECT ST_AsGeoJSON(ST_SimplifyPreserveTopology(${area.geom}, ${tol}), 5) g`);
  // Inner boundaries are clipped to the area, so nothing is drawn outside the selected polygon.
  // For the coverage map, each inner area also gets the number of matching facilities whose point is inside it.
  // Counting uses the full-detail clipped shapes, cut into small pieces (ST_Subdivide) so the point tests stay fast, and each
  // facility is given to exactly one area (DISTINCT ON), so a point on a shared border is never counted twice or missed.
  // The simplified shapes are only for drawing.
  const inner = await q<{ name: string | null; g: string; lx: number; ly: number; n: number }>(sql`
    WITH a AS (SELECT ${area.geom} AS g),
    c AS MATERIALIZED (
      SELECT row_number() OVER () id, i.name, ST_CollectionExtract(ST_Intersection(i.geom, a.g), 3) geom
      FROM (${area.inner}) i, a WHERE ST_Intersects(i.geom, a.g)),
    s AS MATERIALIZED (SELECT id, ST_Subdivide(geom, 128) g FROM c WHERE ${coverage ? sql`true` : sql`false`}),
    p AS MATERIALIZED (
      SELECT row_number() OVER () pid, ST_SetSRID(ST_MakePoint(${POINT_LNG}, ${POINT_LAT}), 4326) pt
      FROM facilities f LEFT JOIN geo_validation g ON g.facility_code = f.facility_code
      WHERE ${coverage ? sql`${whereFor(f)} AND ${POINT_LAT} IS NOT NULL` : sql`false`}),
    hit AS (SELECT DISTINCT ON (p.pid) p.pid, s.id FROM p JOIN s ON s.g && p.pt AND ST_Intersects(s.g, p.pt) ORDER BY p.pid, s.id),
    cnt AS (SELECT id, count(*)::int n FROM hit GROUP BY id)
    SELECT c.name, ST_AsGeoJSON(d.geom, 5) g, ST_X(ST_PointOnSurface(d.geom)) lx, ST_Y(ST_PointOnSurface(d.geom)) ly, coalesce(cnt.n, 0) n
    FROM c CROSS JOIN LATERAL (SELECT ST_SimplifyPreserveTopology(c.geom, ${tol}) geom) d LEFT JOIN cnt ON cnt.id = c.id
    WHERE NOT ST_IsEmpty(d.geom)`);
  const points = await q<{ lat: number; lng: number; confidence: string | null; inside: boolean }>(sql`
    WITH a AS (SELECT ${area.geom} AS g)
    SELECT ${POINT_LAT} lat, ${POINT_LNG} lng, g.confidence,
           ST_Intersects(a.g, ST_SetSRID(ST_MakePoint(${POINT_LNG}, ${POINT_LAT}), 4326)) inside
    FROM facilities f LEFT JOIN geo_validation g ON g.facility_code = f.facility_code, a
    WHERE ${whereFor(f)} AND ${POINT_LAT} IS NOT NULL`);

  // Equirectangular projection scaled by the cosine of the middle latitude (fine at Tanzania's size), fitted to the map panel.
  const k = Math.cos((((south + north) / 2) * Math.PI) / 180);
  const spanX = (east - west) * k;
  const spanY = north - south;
  const scale = Math.min(MAP.w / spanX, MAP.h / spanY);
  const ox = MAP.x + (MAP.w - spanX * scale) / 2;
  const oy = MAP.y + (MAP.h - spanY * scale) / 2;
  const px = (lng: number) => ox + (lng - west) * k * scale;
  const py = (lat: number) => oy + (north - lat) * scale;

  const path = (json: string) => {
    const g = JSON.parse(json) as Geo;
    const polys = g.type === "Polygon" ? [g.coordinates] : g.type === "MultiPolygon" ? g.coordinates : [];
    return polys
      .flatMap((rings) => rings.map((ring) => "M" + ring.map(([x, y]) => `${px(x).toFixed(1)},${py(y).toFixed(1)}`).join("L") + "Z"))
      .join("");
  };

  const shown = points.filter((p) => p.inside);
  const hidden = points.length - shown.length;
  const counts: Record<string, number> = { high: 0, medium: 0, low: 0, unchecked: 0 };
  for (const p of shown) counts[p.confidence ?? "unchecked"] = (counts[p.confidence ?? "unchecked"] ?? 0) + 1;
  // Coverage dots are smaller and neutral: the shading carries the message, the dots show where the facilities are.
  const r = (shown.length < 200 ? 7 : shown.length < 2000 ? 4.5 : shown.length < 8000 ? 3 : 2) * (coverage ? 0.7 : 1);
  // Low confidence on top, so problem points are never hidden under good ones.
  const order = ["high", "medium", "unchecked", "low"];
  const dots = [...shown]
    .sort((a, b) => order.indexOf(a.confidence ?? "unchecked") - order.indexOf(b.confidence ?? "unchecked"))
    .map((p) => `<circle cx="${px(p.lng).toFixed(1)}" cy="${py(p.lat).toFixed(1)}" r="${r}" fill="${coverage ? "#191919" : COLORS[p.confidence ?? "unchecked"]}"/>`)
    .join("");

  const classes = coverage ? coverageClasses(inner.map((i) => i.n)) : [];
  const fillOf = (n: number) => (n === 0 ? NO_FACILITY : (classes.find((c) => n >= c.from && n <= c.to)?.color ?? COVERAGE_RAMP[COVERAGE_RAMP.length - 1]));
  const noFacility = inner.filter((i) => i.n === 0).length;

  const labels =
    inner.length <= 30
      ? inner
          .filter((i) => i.name)
          .map((i) => `<text x="${px(i.lx).toFixed(1)}" y="${py(i.ly).toFixed(1)}" class="lbl">${esc(i.name!.replace(/ Region$/, ""))}</text>`)
          .join("")
      : "";

  // Scale bar: a round number of km near a fifth of the map width.
  const kmPerPx = 111.32 / scale;
  const target = (MAP.w / 5) * kmPerPx;
  const mag = 10 ** Math.floor(Math.log10(target));
  const km = [1, 2, 5, 10].map((m) => m * mag).reduce((best, v) => (Math.abs(v - target) < Math.abs(best - target) ? v : best));
  const barW = km / kmPerPx;
  const sx = MAP.x + MAP.w - barW - 20;
  const sy = SCALE_Y;

  // One row of legend keys, left to right, in the strip under the map.
  let lx = MAP.x;
  const key = (swatch: (x: number) => string, text: string) => {
    const item = swatch(lx) + `<text x="${lx + 30}" y="${STRIP_Y + 6}" class="leg">${esc(text)}</text>`;
    lx += 30 + text.length * 10.5 + 30;
    return item;
  };
  const swatchBox = (color: string) => (x: number) => `<rect x="${x}" y="${STRIP_Y - 11}" width="22" height="22" fill="${color}" stroke="#9ca3af"/>`;
  const coverageLegend = () => {
    const dot = (x: number) => `<circle cx="${x + 11}" cy="${STRIP_Y}" r="5" fill="#191919"/>`;
    if (inner.length === 0) return key(dot, "Health facility");
    const heading = `Facilities per ${area.innerKind.replace(/s$/, "")}:`;
    const out = [`<text x="${lx}" y="${STRIP_Y + 6}" class="leg" font-weight="bold">${esc(heading)}</text>`];
    lx += heading.length * 11 + 20;
    if (noFacility) out.push(key(swatchBox(NO_FACILITY), "None"));
    for (const c of classes) out.push(key(swatchBox(c.color), c.from === c.to ? `${c.from}` : `${c.from}–${c.to}`));
    out.push(key((x) => `<circle cx="${x + 11}" cy="${STRIP_Y}" r="5" fill="#191919"/>`, "Health facility"));
    return out.join("");
  };
  const legend = coverage
    ? coverageLegend()
    : Object.keys(LABELS)
        .filter((c) => counts[c] > 0)
        .map((c) => key((x) => `<circle cx="${x + 9}" cy="${STRIP_Y - 1}" r="9" fill="${COLORS[c]}"/>`, `${LABELS[c]} (${counts[c].toLocaleString("en-US")})`))
        .join("");

  const sub = coverage
    ? [
        `${shown.length.toLocaleString("en-US")} facilities`,
        filterSummary(f),
        // With no inner boundaries loaded there is nothing to judge coverage by, so say that rather than claim full coverage.
        inner.length === 0
          ? `no ${area.innerKind.replace(/s$/, "")} boundaries loaded for this area`
          : noFacility
            ? `${noFacility.toLocaleString("en-US")} of ${inner.length.toLocaleString("en-US")} ${area.innerKind} with no facility`
            : `every ${area.innerKind.replace(/s$/, "")} has at least one facility`,
      ]
        .filter(Boolean)
        .join(SEP)
    : [`${shown.length.toLocaleString("en-US")} facilities`, filterSummary(f), `boundaries: ${area.innerKind}`].filter(Boolean).join(SEP);
  const foot = [
    `Source: Health Facility Registry (HFR), corrected locations from the HFR pipeline. Generated ${new Date().toISOString().slice(0, 10)}.`,
    hidden ? `${hidden.toLocaleString("en-US")} matching facilit${hidden === 1 ? "y has its point" : "ies have their points"} outside this area and ${hidden === 1 ? "is" : "are"} not shown.` : "",
  ]
    .filter(Boolean)
    .join(" ");

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="Arial, Helvetica, sans-serif">
<style>
  .lbl{font-size:${inner.length > 20 ? 13 : 16}px;fill:#4b5563;text-anchor:middle;paint-order:stroke;stroke:#fff;stroke-width:3px}
  .leg{font-size:20px;fill:#1f2937}
</style>
<rect width="${W}" height="${H}" fill="#ffffff"/>
<text x="${MAP.x}" y="58" font-size="38" font-weight="bold" fill="#111827">${coverage ? "Health facility coverage" : "Health facilities"}: ${esc(area.title)}</text>
<text x="${MAP.x}" y="95" font-size="22" fill="#4b5563">${esc(sub)}</text>
<path d="${path(outline.g)}" fill="${coverage ? NO_FACILITY : "#f3f4f6"}" stroke="none" fill-rule="evenodd"/>
${
  coverage
    ? `<g stroke="#ffffff" stroke-width="1.5">${inner.map((i) => `<path d="${path(i.g)}" fill="${fillOf(i.n)}" fill-rule="evenodd"/>`).join("")}</g>
<g fill="none" stroke="#9ca3af" stroke-width="0.8">${inner.filter((i) => i.n === 0).map((i) => `<path d="${path(i.g)}"/>`).join("")}</g>`
    : `<g fill="none" stroke="#9ca3af" stroke-width="1">${inner.map((i) => `<path d="${path(i.g)}"/>`).join("")}</g>`
}
<path d="${path(outline.g)}" fill="none" stroke="#111827" stroke-width="2.5" fill-rule="evenodd"/>
<g stroke="#ffffff" stroke-width="${r > 3 ? 1.2 : 0.5}">${dots}</g>
${labels}
<line x1="${MAP.x}" y1="${MAP.y + MAP.h + 15}" x2="${MAP.x + MAP.w}" y2="${MAP.y + MAP.h + 15}" stroke="#e5e7eb"/>
${legend}
<g transform="translate(${MAP.x + MAP.w - 50}, ${MAP.y + 20})">
  <path d="M0,0 L14,40 L0,32 L-14,40 Z" fill="#111827"/>
  <text x="0" y="62" font-size="20" font-weight="bold" text-anchor="middle" fill="#111827">N</text>
</g>
<rect x="${sx}" y="${sy}" width="${barW / 2}" height="8" fill="#111827"/>
<rect x="${sx + barW / 2}" y="${sy}" width="${barW / 2}" height="8" fill="#ffffff" stroke="#111827"/>
<text x="${sx}" y="${sy - 8}" font-size="18" fill="#111827">0</text>
<text x="${sx + barW}" y="${sy - 8}" font-size="18" text-anchor="middle" fill="#111827">${km.toLocaleString("en-US")} km</text>
<text x="${MAP.x}" y="${H - 30}" font-size="17" fill="#6b7280">${esc(foot)}</text>
</svg>`;

  const slug = area.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return { svg, filename: `facility-${coverage ? "coverage" : "map"}-${slug}-${new Date().toISOString().slice(0, 10)}` };
}
