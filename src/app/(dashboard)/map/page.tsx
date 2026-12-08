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
      <div className="mb-3 flex flex-wrap items-center gap-x-6 gap-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium text-muted">Coverage map</span>
          <a
            className="btn btn-primary"
            href={`/api/map?style=coverage&format=png&${query}`}
            title="For decision makers: each area shaded by how many health facilities it has, with the facilities as dots"
          >
            Download (PNG)
          </a>
          <a className="btn" href={`/api/map?style=coverage&format=svg&${query}`} title="Same map as a vector file, for reports and editing">
            SVG
          </a>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium text-muted">Data-quality map</span>
          <a className="btn" href={`/api/map?style=quality&format=png&${query}`} title="For the data team: every facility coloured by how sure the pipeline is of its location">
            Download (PNG)
          </a>
          <a className="btn" href={`/api/map?style=quality&format=svg&${query}`} title="Same map as a vector file, for reports and editing">
            SVG
          </a>
        </div>
        <span className="text-xs text-muted">
          Both show only the selected {filters.ward ? "ward" : filters.council ? "council" : filters.region ? "region" : "country"} with its inner boundaries, using the
          filters as applied.
        </span>
      </div>
      <MapClient query={query} />
      <p className="mt-2 text-xs text-muted">
        Points show the corrected location when one exists, otherwise the HFR coordinates. Hover over a point to see its name, facility type, village, ward, council and region; click it for the facility page link.
      </p>
    </div>
  );
}
