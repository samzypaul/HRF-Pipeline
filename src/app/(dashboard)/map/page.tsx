import { FilterBar } from "@/components/Filters";
import { PageHeader } from "@/components/ui";
import { filterOptions, readFilters } from "@/lib/data";
import MapClient from "./MapClient";

export const dynamic = "force-dynamic";

export default async function MapPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const filters = readFilters(sp);
  const { regions, types } = await filterOptions();
  const query = new URLSearchParams(Object.entries(filters).filter(([, v]) => v) as [string, string][]).toString();
  return (
    <div>
      <PageHeader title="Map" subtitle="Every facility at its corrected location, coloured by how sure the pipeline is." />
      <FilterBar filters={filters} regions={regions} types={types} showIssue />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <a className="btn btn-primary" href={`/api/map?format=png&${query}`} title="The selected area only, with the points matching the filters">
          Download map (PNG)
        </a>
        <a className="btn" href={`/api/map?format=svg&${query}`} title="Same map as a vector file, for reports and editing">
          SVG
        </a>
        <span className="text-xs text-muted">
          Shows only the selected {filters.ward ? "ward" : filters.council ? "council" : filters.region ? "region" : "country"} with its inner boundaries, using the filters as applied.
        </span>
      </div>
      <MapClient query={query} />
      <p className="mt-2 text-xs text-muted">
        Points show the corrected location when one exists, otherwise the HFR coordinates. Hover over a point to see its name, facility type, village, ward, council and region; click it for the facility page link.
      </p>
    </div>
  );
}
