import type { SanityResult } from "./sanity";
import { MATCH_DISTANCE_M, MEDIUM_DISTANCE_M } from "./name-match";
import { satelliteLift, type SatelliteStatus } from "./satellite";

export type Confidence = "high" | "medium" | "low";

export interface CandidatePoint {
  source: "osm_match" | "google_match" | "nominatim" | "maptiler_geocode" | "arcgis_geocode" | "google_geocode" | "village_centroid" | "ward_centroid";
  lat: number;
  lng: number;
  /** inside the registered ward (null when there is no boundary to test) */
  inWard: boolean | null;
  score?: number;
  /** the geocoder's own confidence in this result, 0 to 100 (geocoded points only) */
  geoScore?: number;
  distanceM?: number;
  /** inside the HFR village polygon (null when the village could not be identified) */
  inVillage?: boolean | null;
  /** a same-named place (OSM / Google) stands at this point: independent evidence, like a name match near the HFR point */
  confirmed?: boolean;
}

export interface GradeInput {
  sanity: SanityResult;
  hfrPoint: { lat: number; lng: number } | null; // after swap fix
  hasBoundary: boolean;
  inWard: boolean | null; // HFR point inside its ward
  /** the HFR point is clearly outside the council polygon (false when there is none to test) */
  hfrOutsideCouncil?: boolean;
  /** the HFR point is outside the village polygon the record names (false when the village is unknown) */
  hfrOutsideVillage?: boolean;
  /** best name match near the HFR point (≤ SEARCH_RADIUS_M); weak = the name's distinctive part is under 4 characters */
  nearMatch: { source: "osm" | "google"; score: number; distanceM: number; weak?: boolean } | null;
  /** a matching place elsewhere that could replace a bad / missing HFR point */
  relocation: CandidatePoint | null;
  geocode: CandidatePoint | null;
  /** the centre of the village polygon named in the HFR record */
  villageCentroid?: CandidatePoint | null;
  /** a point inside the HFR ward's polygon (used when there is no village centre) */
  wardCentroid?: CandidatePoint | null;
  review: { lat: number | null; lng: number | null; decision: string } | null;
}

export interface GradeResult {
  confidence: Confidence;
  final: { lat: number; lng: number } | null;
  geocodeSource: string | null;
  notes: string[];
}

/**
 * Decide the confidence grade and the best location for one facility.
 *  high   – HFR point inside its ward AND a name match within MATCH_DISTANCE_M, 1 km (or a reviewer confirmed it)
 *  medium – inside its ward with a name match 1–3.5 km away (MEDIUM_DISTANCE_M), OR a replacement point found inside the ward
 *  low    – everything else: no name match within 3.5 km, outside its ward or council, or unusable point
 * When the HFR point is unusable, outside its council, or outside its ward (and no close name match vouches for it), and no
 * replacement point was found, the facility is moved automatically to a stand-in: the centre of its HFR village (medium), else a
 * point inside its ward (low). A point outside its council with neither gets no point at all. These moves are applied straight away
 * and wait for a manager's approval (see PENDING_CORRECTION), so the data gets cleaner without blocking on review.
 * The HFR coordinates themselves are never modified; `final` is a separate corrected set.
 * `adjustGrade` then applies the village, geocoder and shared-point evidence.
 */
export function grade(i: GradeInput): GradeResult {
  const notes: string[] = [];

  if (i.review && i.review.lat != null && i.review.lng != null) {
    return { confidence: "high", final: { lat: i.review.lat, lng: i.review.lng }, geocodeSource: "review", notes: [`reviewer: ${i.review.decision}`] };
  }

  const closeMatch = i.nearMatch && !i.nearMatch.weak && i.nearMatch.distanceM <= MATCH_DISTANCE_M ? i.nearMatch : null;
  const looseMatch = i.nearMatch && i.nearMatch.distanceM <= MEDIUM_DISTANCE_M ? i.nearMatch : null;

  if (i.sanity.usable && i.hfrPoint) {
    if (i.sanity.fixed) notes.push("latitude/longitude were swapped in HFR");
    if (i.hfrOutsideCouncil) {
      notes.push("HFR point is outside its registered council");
      for (const alt of [i.relocation, i.geocode]) {
        if (alt && alt.inWard !== false) {
          notes.push(`replacement point from ${alt.source} inside the council`);
          return { confidence: "medium", final: { lat: alt.lat, lng: alt.lng }, geocodeSource: alt.source, notes };
        }
      }
      return standIn(i, notes) ?? { confidence: "low", final: null, geocodeSource: null, notes: [...notes, "no point inside the council: left without a point until reviewed"] };
    }
    if (i.hfrOutsideVillage) {
      notes.push("HFR point is outside its registered village");
      // A close name match is evidence the point is right (village files are coarse), so only an unconfirmed point is moved.
      if (!closeMatch) {
        for (const alt of [i.relocation, i.geocode]) {
          if (alt && alt.inVillage === true && alt.inWard !== false) {
            notes.push(`replacement point from ${alt.source} inside the village`);
            return { confidence: alt.confirmed ? "high" : "medium", final: { lat: alt.lat, lng: alt.lng }, geocodeSource: alt.source, notes };
          }
        }
      }
    }
    if (i.hasBoundary) {
      if (i.inWard) {
        if (closeMatch) {
          notes.push(`${closeMatch.source} name match ${Math.round(closeMatch.distanceM)} m away (score ${closeMatch.score})`);
          return { confidence: "high", final: i.hfrPoint, geocodeSource: "hfr", notes };
        }
        if (looseMatch) {
          notes.push(`inside ward, ${looseMatch.source} name match ${Math.round(looseMatch.distanceM)} m away (score ${looseMatch.score})`);
          return { confidence: "medium", final: i.hfrPoint, geocodeSource: "hfr", notes };
        }
        notes.push(`inside ward, no name match within ${MEDIUM_DISTANCE_M / 1000} km`);
        return { confidence: "low", final: i.hfrPoint, geocodeSource: "hfr", notes };
      }
      notes.push("HFR point is outside its registered ward");
      for (const alt of [i.relocation, i.geocode]) {
        if (alt && alt.inWard) {
          notes.push(`replacement point from ${alt.source} inside the ward`);
          return { confidence: "medium", final: { lat: alt.lat, lng: alt.lng }, geocodeSource: alt.source, notes };
        }
      }
      // A close name match is independent evidence the HFR point is right (ward files are dated), so it is kept.
      if (!closeMatch) {
        const moved = standIn(i, notes);
        if (moved) return moved;
      }
      return { confidence: "low", final: i.hfrPoint, geocodeSource: "hfr", notes };
    }
    notes.push("no ward boundary to check against");
    if (looseMatch) {
      notes.push(`${looseMatch.source} name match ${Math.round(looseMatch.distanceM)} m away (score ${looseMatch.score})`);
      return { confidence: "medium", final: i.hfrPoint, geocodeSource: "hfr", notes };
    }
    return { confidence: "low", final: i.hfrPoint, geocodeSource: "hfr", notes };
  }

  notes.push(`HFR point unusable (${i.sanity.flags.join(", ") || "missing"})`);
  for (const alt of [i.relocation, i.geocode]) {
    // With a known village, a point outside it is not used: the village centre below is better.
    if (alt && alt.inVillage !== false && (alt.inWard === true || (alt.inWard === null && !i.hasBoundary))) {
      // A same-named place inside the village is as strong as a name match near the HFR point.
      const conf: Confidence = alt.inWard ? (alt.confirmed && alt.inVillage === true ? "high" : "medium") : "low";
      notes.push(`location from ${alt.source}${alt.inWard ? " inside the ward" : " (no boundary to confirm)"}`);
      return { confidence: conf, final: { lat: alt.lat, lng: alt.lng }, geocodeSource: alt.source, notes };
    }
  }
  return standIn(i, notes) ?? { confidence: "low", final: null, geocodeSource: null, notes };
}

/** The village centre (medium), else a point inside the ward (low); null when neither is available. */
function standIn(i: GradeInput, notes: string[]): GradeResult | null {
  if (i.villageCentroid) {
    return {
      confidence: "medium",
      final: { lat: i.villageCentroid.lat, lng: i.villageCentroid.lng },
      geocodeSource: "village_centroid",
      notes: [...notes, "centre of the HFR village used as a stand-in (inside the right village, not on the building)"],
    };
  }
  if (i.wardCentroid) {
    return {
      confidence: "low",
      final: { lat: i.wardCentroid.lat, lng: i.wardCentroid.lng },
      geocodeSource: "ward_centroid",
      notes: [...notes, "a point inside the HFR ward used as a stand-in (no village to place it in)"],
    };
  }
  return null;
}

export interface GradeEvidence {
  /** village polygon under the final point: its name agrees with the HFR village, and whether its ward differs from the HFR ward */
  village: { check: "agrees" | "differs" | "unknown"; wardDiffers: boolean } | null;
  /** the reverse geocoder places the final point in a different ward/council than the HFR record */
  geocoderWardDiffers: boolean;
  /** the final point is inside the village the HFR record names (null when unknown) */
  inVillage?: boolean | null;
  /** the reverse geocoder places the final point in the HFR ward */
  geocoderWardAgrees?: boolean;
  /** another facility has exactly the same HFR coordinates */
  sharedPoint: boolean;
  /** the final point is not inside the ward (null when unknown) */
  inWard: boolean | null;
  /** what the satellite check saw at this exact point (null when it has not been checked) */
  satellite?: SatelliteStatus | null;
}

const GEOCODER_SOURCES = ["nominatim", "maptiler_geocode", "arcgis_geocode", "google_geocode"];
const ORDER: Confidence[] = ["low", "medium", "high"];
const shift = (c: Confidence, by: number): Confidence => ORDER[Math.max(0, Math.min(2, ORDER.indexOf(c) + by))];

/**
 * Apply the evidence that is only known once the point is chosen. Stand-in centres and reviewer decisions are left alone.
 *  - village and ward both agree with the HFR record → one grade up (a second, independent source)
 *  - village in another ward, or geocoder in another ward → one grade down; both → low
 *  - another facility has the same HFR coordinates → one grade down, until a reviewer confirms the point
 *  - satellite imagery shows a building at the point → one grade up (medium to high only with the village or ward agreeing)
 */
export function adjustGrade(r: GradeResult, e: GradeEvidence): GradeResult {
  if (r.geocodeSource === "review" || !r.final || r.geocodeSource === "ward_centroid" || r.geocodeSource === "village_centroid" || r.geocodeSource === "council_centroid") return r;
  const notes = [...r.notes];
  let confidence = r.confidence;
  const villageDiffers = !!e.village?.wardDiffers;

  if (villageDiffers && e.geocoderWardDiffers) {
    confidence = "low";
    notes.push("both the village polygon and the geocoder place this point in another ward");
  } else if (villageDiffers || e.geocoderWardDiffers) {
    confidence = shift(confidence, -1);
    notes.push(villageDiffers ? "the village polygon under the point belongs to another ward" : "the geocoder places this point in another ward");
  } else if (e.village?.check === "agrees" && e.inWard !== false && r.geocodeSource === "hfr" && !r.notes.some((n) => n.startsWith("HFR point is outside"))) {
    confidence = shift(confidence, 1);
    notes.push("the village polygon under the point matches the HFR village and ward");
  } else if (GEOCODER_SOURCES.includes(r.geocodeSource ?? "") && e.inVillage === true && e.geocoderWardAgrees && confidence === "medium") {
    confidence = "high";
    notes.push("the geocoded point is inside the HFR village and the reverse geocoder confirms the ward");
  }
  if (e.sharedPoint && r.geocodeSource === "hfr") {
    confidence = shift(confidence, -1);
    notes.push("another facility has exactly the same coordinates");
  }
  if (e.satellite === "building") {
    const lifted = satelliteLift(confidence, "building", { inVillage: e.inVillage ?? null, inWard: e.inWard });
    if (lifted !== confidence) {
      confidence = lifted;
      notes.push("satellite imagery shows a building at the point");
    }
  }
  return confidence === r.confidence && notes.length === r.notes.length ? r : { ...r, confidence, notes };
}
