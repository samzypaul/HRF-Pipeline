import sharp from "sharp";
import { readFilters } from "@/lib/data";
import { renderMapSvg } from "@/lib/map/render";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * A static map of the facilities matching the filters, clipped to the selected ward, council or region.
 *   ?format=png (default) | svg
 *   ?style=quality (default: points coloured by location confidence) | coverage (areas shaded by number of facilities)
 *   plus the usual filters (region, council, ward, type, confidence, climate, issue, q)
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const style = url.searchParams.get("style") === "coverage" ? "coverage" : "quality";
  const map = await renderMapSvg(readFilters(url.searchParams), style);
  if (!map) return Response.json({ error: "No boundary is loaded for the selected area" }, { status: 404 });
  if (url.searchParams.get("format") === "svg") {
    return new Response(map.svg, {
      headers: { "Content-Type": "image/svg+xml; charset=utf-8", "Content-Disposition": `attachment; filename="${map.filename}.svg"` },
    });
  }
  const png = await sharp(Buffer.from(map.svg), { density: 144 }).png().toBuffer();
  return new Response(new Uint8Array(png), {
    headers: { "Content-Type": "image/png", "Content-Disposition": `attachment; filename="${map.filename}.png"` },
  });
}
