import L from "leaflet";
import { api } from "../api/client";
import { escapeHtml } from "../ui";
import type { ImpactSummary } from "../types";

/** Colours for the four depth bands (0–1 m … 3–4 m). Warm and dark at the
 * deep end, so the buildings stand out against the blue surge ramp. */
const BAND_COLORS = ["#fde68a", "#fbbf24", "#f97316", "#b91c1c"];

const fmtInt = (n: number) => n.toLocaleString("en-GB");

/** Index (0–3) of the depth band a depth in metres falls into. */
const bandIndexFor = (depth: number) => Math.min(Math.max(Math.ceil(depth), 1), BAND_COLORS.length) - 1;

/**
 * Building Impact panel, under Data Layers in the explorer sidebar.
 *
 * Shows, for each storm-surge level, the flooded area and how many buildings
 * are affected, split by the depth band of the water under each building.
 * The select below the table draws the affected buildings for one level on
 * the map, coloured by depth.
 */
/**
 * HTML table of affected buildings inside an analysed area, for the analysis
 * summary. Returns "" when footprints aren't loaded or the request fails, so
 * the analysis itself is never blocked by it.
 */
export async function areaImpactHtml(geometry: GeoJSON.Geometry): Promise<string> {
  try {
    const res = await api.getImpactArea(geometry);
    if (!res.available || res.scenarios.length === 0) return "";
    const bands = Object.keys(res.scenarios[0].buildings_by_band);
    const rows = res.scenarios
      .map(
        (sc) => `<tr>
          <th scope="row">${escapeHtml(sc.label)}</th>
          <td>${fmtInt(sc.buildings_affected)}</td>
          ${bands.map((b) => `<td>${fmtInt(sc.buildings_by_band[b] ?? 0)}</td>`).join("")}
        </tr>`
      )
      .join("");
    return `
      <h4 class="modal-subhead">Buildings affected (storm surge)</h4>
      <div class="impact-scroll">
        <table class="impact-table">
          <caption class="sr-only">Buildings affected in this area by storm surge level</caption>
          <thead><tr><th scope="col">Surge</th><th scope="col">Affected</th>${bands
            .map((b) => `<th scope="col">${escapeHtml(b)}</th>`)
            .join("")}</tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      <p class="modal-note">A building counts when its interior point lies inside this area.</p>`;
  } catch {
    return "";
  }
}

export function initBuildingImpact(map: L.Map): void {
  const bodyEl = document.getElementById("impact-body") as HTMLDivElement | null;
  const levelEl = document.getElementById("impact-level") as HTMLSelectElement | null;
  const statusEl = document.getElementById("impact-status") as HTMLParagraphElement | null;
  if (!bodyEl || !levelEl || !statusEl) return;

  const buildingLayer = L.layerGroup().addTo(map);
  const canvas = L.canvas({ padding: 0.5 });
  let summary: ImpactSummary | null = null;
  let requestSeq = 0;

  async function loadSummary(): Promise<void> {
    bodyEl!.innerHTML = `<p class="impact-note">Calculating flooded area…</p>`;
    try {
      summary = await api.getImpactSummary();
      renderTable(summary);
    } catch (err) {
      bodyEl!.innerHTML = `
        <p class="impact-note impact-error">Building impact isn't available yet.
        ${escapeHtml((err as Error).message)}</p>
        <button type="button" class="btn btn-ghost impact-retry">Try again</button>`;
      bodyEl!.querySelector<HTMLButtonElement>(".impact-retry")?.addEventListener("click", () => void loadSummary());
    }
  }

  function renderTable(s: ImpactSummary): void {
    const hasBuildings = s.buildings.available;
    // Band headers are short ("0–1") with the unit given once in the group header.
    const bandHead = s.bands
      .map((label, i) => `<th scope="col"><span class="band-swatch" style="background:${BAND_COLORS[i]}" aria-hidden="true"></span>${escapeHtml(label.replace(/ m$/, ""))}</th>`)
      .join("");
    const rows = s.scenarios
      .map((sc) => {
        const bandCells = s.bands
          .map((label) => `<td>${hasBuildings ? fmtInt(sc.buildings_by_band?.[label] ?? 0) : "—"}</td>`)
          .join("");
        return `<tr>
          <th scope="row">${sc.level_m} m</th>
          <td>${fmtInt(Math.round(sc.flooded_area_km2))}</td>
          <td>${hasBuildings ? fmtInt(sc.buildings_affected ?? 0) : "—"}</td>
          ${bandCells}
        </tr>`;
      })
      .join("");

    const note = hasBuildings
      ? `Flooded area is exact to the 30 m grid. A building counts as affected when any part of its
         footprint is under water at that surge level. Its band is the deepest water it touches.
         ${s.buildings.not_sampled ? `${fmtInt(s.buildings.not_sampled)} of ${fmtInt(s.buildings.total ?? 0)} footprints lie outside the modelled area and are not counted.` : ""}`
      : `Building footprints aren't loaded yet, so only the flooded area is shown. Add the footprint file as described in UPLOAD-DATA.md.`;

    bodyEl!.innerHTML = `
      <div class="impact-scroll">
        <table class="impact-table">
          <caption class="sr-only">Flooded area and affected buildings by storm surge level</caption>
          <thead>
            <tr>
              <th scope="col" rowspan="2">Surge</th>
              <th scope="col" rowspan="2">Flooded km²</th>
              <th scope="col" rowspan="2">Buildings hit</th>
              <th scope="colgroup" colspan="${s.bands.length}" class="impact-group">Depth of water (m)</th>
            </tr>
            <tr>${bandHead}</tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      <p class="impact-note">${note}</p>`;

    levelEl!.disabled = !hasBuildings;
    if (!hasBuildings) {
      statusEl!.textContent = "Load building footprints to map affected buildings.";
    } else if (!levelEl!.value) {
      statusEl!.textContent = "";
    }
  }

  async function showLevel(value: string): Promise<void> {
    const seq = ++requestSeq;
    buildingLayer.clearLayers();
    if (!value) {
      statusEl!.textContent = "";
      return;
    }
    const level = Number(value);
    const label = summary?.scenarios.find((sc) => sc.level_m === level)?.label ?? `${level} m surge`;
    statusEl!.textContent = `Loading affected buildings for the ${label}…`;
    try {
      const fc = await api.getImpactBuildings(level);
      if (seq !== requestSeq) return; // a newer choice has replaced this one
      const features = fc.features ?? [];
      // One polygon layer for the whole level, drawn on the shared canvas renderer.
      L.geoJSON(fc, {
        style: (feature) => {
          const depth = Number((feature?.properties as { depth_m?: number } | undefined)?.depth_m ?? 0);
          return {
            renderer: canvas,
            color: "#0b1524",
            weight: 0.5,
            fillColor: BAND_COLORS[bandIndexFor(depth)],
            fillOpacity: 0.9,
          };
        },
        onEachFeature: (feature, layer) => {
          const depth = Number((feature.properties as { depth_m: number }).depth_m);
          const bandIndex = bandIndexFor(depth);
          layer.bindTooltip(`${summary?.bands[bandIndex] ?? ""} · ${depth.toFixed(2)} m of water`);
        },
      }).addTo(buildingLayer);
      statusEl!.textContent = `${fmtInt(features.length)} buildings affected at the ${label}.`;
    } catch (err) {
      if (seq !== requestSeq) return;
      statusEl!.textContent = `Couldn't load buildings: ${(err as Error).message}`;
    }
  }

  levelEl.addEventListener("change", () => void showLevel(levelEl.value));
  void loadSummary();
}
