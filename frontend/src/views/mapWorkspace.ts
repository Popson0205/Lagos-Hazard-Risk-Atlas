import L from "leaflet";
import { createMap } from "../map/mapInit";
import { addNorthArrow, addScaleBar, addBasemapSwitcher, addLegendControl } from "../map/mapControls";
import { LayerManager } from "../map/layerControl";
import { renderLegend } from "../map/legend";
import { setupIdentify } from "../map/identify";
import { BoundaryManager, type AoiSelection } from "../map/boundaries";
import { PolygonDrawTool, type DrawnAoi } from "../map/draw";
import { api } from "../api/client";
import { on } from "../bus";
import { getCatalogue } from "../catalogue";
import { onShow } from "../router";
import { savedItems, session } from "../session";
import type { HazardTheme, Scenario, Layer, SavedAoiPayload, SavedMapPayload, SearchResult } from "../types";
import {
  toast, renderState, showSkeleton, spinnerHtml, setBusy, buildLayerCard, markHazardAvailability,
  modalFocus, setActionContext, escapeHtml, areaChartHtml, expandSection, promptName, type LayerCard,
} from "../ui";
import { saveReport } from "./reports";
import { areaImpactHtml, initBuildingImpact } from "./buildingImpact";

type Aoi = AoiSelection | DrawnAoi;

/** The Map Workspace: explorer panel + map. Everything that used to be the
 * whole app now lives here; the rest of the shell talks to it over the bus. */
export async function initMapWorkspace(): Promise<void> {
  const { map, basemaps } = createMap("map");
  addNorthArrow(map);
  addScaleBar(map);
  addBasemapSwitcher(map, basemaps);
  const legendEl = addLegendControl(map);
  const layers = new LayerManager(map);
  const boundaryManager = new BoundaryManager(map);
  const drawTool = new PolygonDrawTool(map);

  const hazardSelect = document.getElementById("hazard-select") as HTMLSelectElement;
  const scenarioSelect = document.getElementById("scenario-select") as HTMLSelectElement;
  const sceneDateStart = document.getElementById("scene-date-start") as HTMLInputElement;
  const sceneDateEnd = document.getElementById("scene-date-end") as HTMLInputElement;
  const sceneMaxCloud = document.getElementById("scene-max-cloud") as HTMLInputElement;
  const sceneMaxCloudOut = document.getElementById("scene-max-cloud-out") as HTMLOutputElement;
  const searchScenesBtn = document.getElementById("search-scenes-btn") as HTMLButtonElement;
  const sceneSearchStatusEl = document.getElementById("scene-search-status") as HTMLDivElement;
  const sceneListEl = document.getElementById("scene-list") as HTMLUListElement;
  const layerListEl = document.getElementById("layer-list") as HTMLUListElement;
  const identifyResultEl = document.getElementById("identify-result") as HTMLDivElement;
  const layerCountEl = document.getElementById("layer-count") as HTMLSpanElement;
  const aoiChipEl = document.getElementById("aoi-chip") as HTMLSpanElement;
  const saveAoiBtn = document.getElementById("aoi-save-btn") as HTMLButtonElement;
  const saveMapBtn = document.getElementById("save-map-btn") as HTMLButtonElement;
  const viewEl = document.getElementById("view-map") as HTMLElement;

  const lgaSelect = document.getElementById("boundary-lga-select") as HTMLSelectElement;
  const wardSelect = document.getElementById("boundary-ward-select") as HTMLSelectElement;
  const aoiSummaryEl = document.getElementById("aoi-summary") as HTMLDivElement;
  const aoiResultEl = document.getElementById("aoi-result") as HTMLDivElement;
  const drawBtn = document.getElementById("aoi-draw-btn") as HTMLButtonElement;
  const finishBtn = document.getElementById("aoi-finish-btn") as HTMLButtonElement;
  const cancelBtn = document.getElementById("aoi-cancel-btn") as HTMLButtonElement;
  const clearBtn = document.getElementById("aoi-clear-btn") as HTMLButtonElement;
  const runAnalysisBtn = document.getElementById("aoi-run-analysis-btn") as HTMLButtonElement;
  const analysisHintEl = document.getElementById("analysis-hint") as HTMLDivElement;
  const sceneSectionEl = document.getElementById("scene-search-section") as HTMLElement;

  const analysisModalOverlay = document.getElementById("analysis-modal-overlay") as HTMLDivElement;
  const analysisModalBody = document.getElementById("analysis-modal-body") as HTMLDivElement;
  const analysisModalClose = document.getElementById("analysis-modal-close") as HTMLButtonElement;

  layers.onLegendChange = (detail) => {
    renderLegend(legendEl, detail);
    // Collapse the floating map legend to nothing when no layer is active,
    // rather than leaving an empty card floating over the map.
    legendEl.classList.toggle("has-content", detail !== null);
  };
  setupIdentify(map, layers, identifyResultEl);
  initBuildingImpact(map);

  // --- Analysis result popup (replaces dumping raw figures in the sidebar) ---
  function openAnalysisModal(): void {
    analysisModalOverlay.hidden = false;
    modalFocus.open(analysisModalOverlay);
  }
  function closeAnalysisModal(): void {
    if (analysisModalOverlay.hidden) return;
    analysisModalOverlay.hidden = true;
    modalFocus.close();
  }
  analysisModalClose.addEventListener("click", closeAnalysisModal);
  analysisModalOverlay.addEventListener("click", (e) => {
    if (e.target === analysisModalOverlay) closeAnalysisModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !analysisModalOverlay.hidden) closeAnalysisModal();
  });

  /** Human-readable AOI label for the modal header — the ward/LGA/state name
   * the analysis actually ran against, or a note that it's a hand-drawn shape. */
  function describeAoi(aoi: Aoi): { eyebrow: string; title: string } {
    if (aoi.source === "drawn") {
      return { eyebrow: "Custom area", title: "Hand-drawn polygon" };
    }
    const levelLabel = aoi.level === "lga" ? "LGA" : aoi.level.charAt(0).toUpperCase() + aoi.level.slice(1);
    return { eyebrow: levelLabel, title: aoi.name };
  }

  /** Coarse, honest description of how much a raster value swings across the
   * sampled area — deliberately doesn't claim a value is "good" or "bad"
   * (that depends on the hazard), just how spread out it is. */
  function describeVariability(min: number, max: number, mean: number): string {
    const range = max - min;
    if (!isFinite(range) || range <= 0) return "essentially uniform across this area";
    const reference = Math.abs(mean) > 1e-6 ? Math.abs(mean) : range;
    const relativeSpread = range / reference;
    if (relativeSpread < 0.15) return "fairly uniform across this area";
    if (relativeSpread < 0.6) return "moderately variable across this area";
    return "highly variable across this area, with some clear pockets that stand out from the rest";
  }

  function fmt(n: number | undefined): string {
    if (n === undefined || n === null || Number.isNaN(n)) return "—";
    return Number(n.toFixed(2)).toString();
  }

  /** Strips misleading "Live"/"Current" framing from a layer's catalogue
   * name for display in the analysis popup — the imagery badge (built from
   * observed_at, see below) is what actually tells the person how current
   * the data is, so the name itself shouldn't imply real-time on its own. */
  function cleanLayerDisplayName(name: string): string {
    return name
      .replace(/\bLive,?\s*/gi, "")
      .replace(/\bCurrent\b\s*/gi, "")
      .replace(/\(\s*,\s*/, "(")
      .replace(/\(\s*\)/, "")
      .replace(/\s{2,}/g, " ")
      .trim();
  }

  function formatAcquisitionDate(iso: string): { label: string; daysAgo: number } {
    const date = new Date(iso);
    const label = date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
    const daysAgo = Math.max(0, Math.round((Date.now() - date.getTime()) / (1000 * 60 * 60 * 24)));
    return { label, daysAgo };
  }

  /** Turns the raw index/temperature value into a plain "so what" sentence.
   * Keyed off the layer's stored unit (NDWI/NDVI/C) or, for the two DEM-
   * derived layers, its id — these mappings mirror the methodology notes
   * already written in hazard_recipes.py / build_dem_derived_layers.py, not
   * new domain claims. */
  function getLaymanImplication(layerId: string, unit: string, values: Record<string, number>): string {
    const rep = values.median ?? values.mean;
    const max = values.max;

    if (unit === "NDWI") {
      if (rep === undefined) return "";
      if (rep > 0.3) {
        return "What this means: much of this area appears to have fairly extensive standing water right now — consistent with active flooding or waterlogging.";
      }
      if (rep > 0) {
        return "What this means: there are scattered patches of standing water or saturated ground here, but not widespread flooding.";
      }
      let text = "What this means: this area is mostly dry land in this image, with no significant standing water detected.";
      if (max !== undefined && max > 0.1) {
        text += " That said, a few isolated spots read much wetter, which could be small ponds, waterlogged patches, or drainage channels worth a closer look.";
      }
      return text;
    }

    if (unit === "NDVI") {
      if (rep === undefined) return "";
      if (rep > 0.6) return "What this means: vegetation here looks vigorous and healthy, with little sign of drought stress.";
      if (rep > 0.3) return "What this means: vegetation cover here is moderately healthy.";
      if (rep > 0.1) {
        return "What this means: vegetation here looks sparse or stressed — consistent with drought conditions, or simply bare ground and built-up surfaces.";
      }
      return "What this means: there's very little healthy vegetation here — either bare soil, water, or built-up surfaces, or significant drought stress if this area is normally green.";
    }

    if (unit === "C") {
      if (rep === undefined) return "";
      let text: string;
      if (rep >= 40) {
        text =
          "What this means: these are very high surface temperatures — a strong sign of the urban heat island effect, where roads, roofs and bare ground absorb and re-radiate heat far more than vegetation or water does.";
      } else if (rep >= 33) {
        text =
          "What this means: these are fairly warm surface temperatures typical of a built-up tropical area, with some urban heat buildup.";
      } else {
        text =
          "What this means: these are relatively cool surface temperatures, suggesting more vegetation, shade, or nearby water moderating the heat.";
      }
      text +=
        " One caveat: this is the temperature of the ground and rooftops themselves as seen from space, not the air temperature people feel — it usually runs several degrees hotter than air temperature, especially over asphalt or bare soil.";
      return text;
    }

    if (layerId === "pluvial_flooding_relative_lowland_index") {
      if (rep === undefined) return "";
      if (rep < -1) {
        return "What this means: this area sits noticeably lower than the land around it — a classic pattern for rainwater to collect and pond here during heavy storms.";
      }
      if (rep < 0) {
        return "What this means: this area is somewhat lower than its surroundings, so it may collect a bit more rainwater than neighbouring land during heavy downpours.";
      }
      if (rep <= 1) {
        return "What this means: this area sits at roughly the same level as its surroundings — neither a natural low point nor a high point for rainwater.";
      }
      return "What this means: this area sits higher than the land around it, so rainwater is more likely to drain away rather than pond here.";
    }

    if (layerId === "landslides_lagos_dem_relief") {
      return "What this means: this is simply the ground elevation here — on its own it doesn't tell you landslide risk directly. What matters more is how sharply elevation changes over short distances (steep slopes), so it's best read alongside the terrain relief pattern rather than this number alone.";
    }

    return "";
  }

  function getVectorImplication(topClass: string, pct: number): string {
    const lower = topClass.toLowerCase();
    if (lower.includes("high") || lower.includes("severe") || lower.includes("extreme")) {
      return `What this means: a large share of this area (about ${pct}%) falls in a higher-severity hazard class, so it likely deserves priority attention for mitigation or a closer follow-up assessment.`;
    }
    if (lower.includes("low") || lower.includes("minimal")) {
      return `What this means: most of this area (about ${pct}%) falls in a lower-severity hazard class, so exposure here looks relatively limited based on this mapping.`;
    }
    return "What this means: this tells you how much of the area falls into each mapped hazard category — useful for prioritising where closer attention or mitigation may be needed.";
  }

  /** Plain-language paragraph(s) for a raster (zonal_stats) result — leads
   * with how current the underlying image actually is (never calling a
   * days- or months-old satellite pass "live"), then the stats, then a
   * concrete "what this means" takeaway. */
  function buildRasterSummary(
    layerId: string,
    layerName: string,
    unit: string,
    values: Record<string, number>,
    observedAt: string | null | undefined,
    relaxedSearch: boolean
  ): string {
    const unitSuffix = unit ? ` ${unit}` : "";
    const { mean, median, min, max, percentile_2: p2, percentile_98: p98 } = values;
    const sentences: string[] = [];

    if (observedAt) {
      const { label, daysAgo } = formatAcquisitionDate(observedAt);
      const ageClause =
        daysAgo === 0 ? "captured today" : `captured ${label} — ${daysAgo} day${daysAgo === 1 ? "" : "s"} ago`;
      const relaxedClause = relaxedSearch
        ? " No sufficiently cloud-free scene was available closer to today, so the search window was widened to find this one."
        : "";
      sentences.push(
        `This is based on a single satellite image ${ageClause}, the most recent usable pass found — not a live, real-time feed.${relaxedClause}`
      );
    }

    if (mean !== undefined) {
      sentences.push(
        `On average, <strong>${layerName}</strong> in this area is around <strong>${fmt(mean)}${unitSuffix}</strong>` +
          (median !== undefined ? ` (the typical, or median, value is ${fmt(median)}${unitSuffix}).` : ".")
      );
    }
    if (p2 !== undefined && p98 !== undefined) {
      sentences.push(
        `Most of the area (the middle 96% of sampled pixels) falls between <strong>${fmt(p2)}${unitSuffix}</strong> and <strong>${fmt(p98)}${unitSuffix}</strong>.`
      );
    }
    if (min !== undefined && max !== undefined) {
      const variability = describeVariability(min, max, mean ?? 0);
      sentences.push(
        `Individual spots range from as low as ${fmt(min)}${unitSuffix} to as high as ${fmt(max)}${unitSuffix} — overall, this area is ${variability}.`
      );
    }
    const hasStats = mean !== undefined || (p2 !== undefined && p98 !== undefined) || (min !== undefined && max !== undefined);
    if (!hasStats) {
      sentences.push(
        "No usable image data came back for this area in this particular scene. " +
          "This usually isn't a fault — it happens when the satellite pass simply doesn't " +
          "cover this exact spot (Sentinel-2/Landsat imagery is delivered in large tiles, and " +
          "Lagos spans more than one of them), or when this date was overcast right over this " +
          "area. Try picking a different date from the scene list — nearby dates often come from " +
          "a different tile and cover it fully."
      );
    }

    const statsHtml = `<p>${sentences.join(" ")}</p>`;
    const implication = getLaymanImplication(layerId, unit, values);
    return implication ? `${statsHtml}<p class="modal-implication">${implication}</p>` : statsHtml;
  }

  /** Plain-language paragraph for a vector (area_by_class) result. */
  function buildVectorSummary(layerName: string, byClass: Record<string, number>): string {
    const entries = Object.entries(byClass).sort((a, b) => b[1] - a[1]);
    if (!entries.length) {
      return `<p>No mapped <strong>${layerName}</strong> features were found inside this area.</p>`;
    }
    const total = entries.reduce((sum, [, v]) => sum + v, 0);
    const pct = (v: number) => (total > 0 ? Math.round((v / total) * 100) : 0);
    const [topClass, topArea] = entries[0];
    let text = `Within this area, mapped <strong>${layerName}</strong> hazard zones mostly fall under <strong>"${topClass}"</strong>, covering about ${pct(topArea)}% of the mapped extent (${fmt(topArea)} km²).`;
    if (entries.length > 1) {
      const rest = entries
        .slice(1, 4)
        .map(([cls, a]) => `"${cls}" (${pct(a)}%)`)
        .join(", ");
      text += ` The rest is split across ${rest}${entries.length > 4 ? ", and others" : ""}.`;
    }
    return `<p>${text}</p><p class="modal-implication">${getVectorImplication(topClass, pct(topArea))}</p>`;
  }

  const FIGURE_UNIT_KEYS = new Set([
    "min",
    "max",
    "mean",
    "median",
    "std",
    "sum",
    "majority",
    "minority",
    "percentile_2",
    "percentile_98",
  ]);

  function formatFigureValue(key: string, value: number, unit: string): string {
    if (key === "valid_percent") return `${fmt(value)}%`;
    if (FIGURE_UNIT_KEYS.has(key) && unit) return `${fmt(value)} ${unit}`;
    return fmt(value);
  }

  function renderAnalysisModal(params: {
    aoi: Aoi;
    layerName: string;
    hazardName?: string;
    unit: string;
    summaryHtml: string;
    figures: Record<string, number>;
    figureAreaUnit?: string;
    observedAt?: string | null;
    relaxedSearch?: boolean;
    notes: string[];
  }): void {
    const { aoi, layerName, hazardName, unit, summaryHtml, figures, figureAreaUnit, observedAt, relaxedSearch, notes } =
      params;
    const aoiInfo = describeAoi(aoi);
    const cleanedName = cleanLayerDisplayName(layerName);
    const figureRows = Object.entries(figures)
      .map(
        ([k, v]) =>
          `<div class="figure-label">${k.replace(/_/g, " ")}</div><div class="figure-value">${
            figureAreaUnit ? `${fmt(v)} ${figureAreaUnit}` : formatFigureValue(k, v, unit)
          }</div>`
      )
      .join("");

    let imageryBadge = "";
    if (observedAt) {
      const { label, daysAgo } = formatAcquisitionDate(observedAt);
      const stale = daysAgo > 30;
      imageryBadge = `<p class="modal-imagery-badge${stale ? " stale" : ""}">📅 Satellite pass: ${label} (${daysAgo} day${
        daysAgo === 1 ? "" : "s"
      } ago)${relaxedSearch ? " · widened search, no closer scene found" : ""} — not live/real-time</p>`;
    }

    analysisModalBody.innerHTML = `
      <p class="modal-eyebrow">${escapeHtml(aoiInfo.eyebrow)}${hazardName ? ` · ${escapeHtml(hazardName)}` : ""}</p>
      <h2 class="modal-title" id="analysis-modal-title">${escapeHtml(aoiInfo.title)}</h2>
      <p class="modal-subtitle">${escapeHtml(cleanedName)}</p>
      ${imageryBadge}
      <div class="modal-summary">${summaryHtml}</div>
      ${figureAreaUnit ? areaChartHtml(figures, figureAreaUnit) : ""}
      ${
        figureRows
          ? `<div class="modal-figures">
               <details>
                 <summary>Detailed figures</summary>
                 <div class="figures-grid">${figureRows}</div>
               </details>
             </div>`
          : ""
      }
      ${notes.length ? `<p class="modal-note">${notes.join(" ")}</p>` : ""}
      <div class="modal-actions">
        <button type="button" data-act="copy">Copy summary</button>
        <button type="button" data-act="print" class="primary">Save as PDF</button>
      </div>
    `;
    saveReport({
      title: aoiInfo.title,
      eyebrow: `${aoiInfo.eyebrow}${hazardName ? ` · ${hazardName}` : ""}`,
      layer: cleanedName,
      html: analysisModalBody.innerHTML,
      text: (analysisModalBody.querySelector(".modal-summary") as HTMLElement | null)?.innerText ?? "",
    });
    openAnalysisModal();
  }

  const NO_AOI_TEXT = "No area selected. Pick a ward, search a place, or draw your own.";

  // --- Workflow state: what's unlocked at each step ---
  let currentAoi: Aoi | null = null;

  /** Step 4 (imagery scene) only means something for a live satellite layer
   * (Heat / Coastal Flooding / Drought). Lock it, with a pointer back to
   * the Data Layers list, until one is switched on. */
  function updateSceneSection(): void {
    const live = !!layers.getTopActiveDetail()?.style?.stac?.collection;
    sceneSectionEl.classList.toggle("locked", !live);
    searchScenesBtn.disabled = !live;
    if (!live) {
      sceneListEl.innerHTML = "";
      sceneSearchStatusEl.textContent = layers.getTopActiveLayerId()
        ? "This layer isn't tied to a single satellite scene, so there's nothing to pick here."
        : "Switch on a live satellite layer above (Extreme Heat, Coastal Flooding or Drought) to browse its scenes.";
    } else if (!sceneListEl.children.length && !sceneSearchStatusEl.textContent) {
      sceneSearchStatusEl.textContent = currentAoi
        ? "Search scenes that cover your area, or skip to use the most recent one."
        : "Search scenes, or skip to use the most recent one.";
    }
  }

  /** Step 5 button + hint: say exactly what's still missing. */
  function updateAnalysisState(): void {
    const hasLayer = !!layers.getTopActiveLayerId();
    runAnalysisBtn.disabled = !hasLayer || !currentAoi;
    setActionContext(hasLayer ? layers.getTopActiveDetail()?.name : null, currentAoi ? (currentAoi.source === "drawn" ? "your drawn area" : currentAoi.name) : null);
    const activeCount = layers.getActiveDetails().length;
    layerCountEl.textContent = activeCount ? `${activeCount} on` : "";
    aoiChipEl.textContent = currentAoi ? "Area set" : "";
    aoiSummaryEl.classList.toggle("set", !!currentAoi);
    saveAoiBtn.hidden = !currentAoi;
    analysisHintEl.hidden = hasLayer && !!currentAoi;
    analysisHintEl.textContent = !hasLayer && !currentAoi
      ? "Needs an active data layer and an area (Administrative Boundaries, search, or draw)."
      : !hasLayer
        ? "Switch on a data layer above."
        : "Pick a ward or LGA under Administrative Boundaries, search a place, or draw an area.";
  }

  // --- Area of interest: pick a boundary, or draw a custom polygon ---
  let drawnAoiLayer: L.GeoJSON | null = null;

  function clearDrawnAoiLayer(): void {
    if (drawnAoiLayer) {
      map.removeLayer(drawnAoiLayer);
      drawnAoiLayer = null;
    }
  }

  function setAoi(aoi: Aoi): void {
    currentAoi = aoi;
    clearDrawnAoiLayer();

    if (aoi.source === "drawn") {
      // A custom polygon replaces any ward highlight — but selectWard()
      // already owns its own layer swap, so only clear here for the
      // "drawn" branch; clearing unconditionally would wipe out a ward
      // highlight the instant selectWard() just added it.
      boundaryManager.clearSelection();
      wardSelect.value = "";
      drawnAoiLayer = L.geoJSON(aoi.geometry, {
        style: { color: "#f472b6", weight: 2, fillOpacity: 0.1 },
      }).addTo(map);
      aoiSummaryEl.textContent = "Custom drawn area";
    } else {
      aoiSummaryEl.textContent = `${aoi.level === "lga" ? "LGA" : aoi.level.charAt(0).toUpperCase() + aoi.level.slice(1)}: ${aoi.name}`;
    }

    clearBtn.hidden = false;
    updateAnalysisState();
    updateSceneSection();
    aoiResultEl.textContent = "";

    // Clip any active raster layer(s) to this shape instead of leaving them
    // as full rectangular tiles — see map/maskedTileLayer.ts.
    layers.setAoiMask(aoi.geometry);
    layers.refreshActiveRasterLayers().catch((err) => {
      console.error("Could not apply AOI mask to active layers:", err);
    });
  }

  function clearAoi(): void {
    currentAoi = null;
    boundaryManager.clearSelection();
    clearDrawnAoiLayer();
    aoiSummaryEl.textContent = NO_AOI_TEXT;
    clearBtn.hidden = true;
    updateAnalysisState();
    updateSceneSection();
    aoiResultEl.textContent = "";

    layers.setAoiMask(null);
    layers.refreshActiveRasterLayers().catch((err) => {
      console.error("Could not clear AOI mask from active layers:", err);
    });
  }

  boundaryManager.onSelect = (aoi) => setAoi(aoi);

  drawBtn.addEventListener("click", () => {
    drawTool.start();
    drawBtn.hidden = true;
    finishBtn.hidden = false;
    cancelBtn.hidden = false;
    aoiSummaryEl.textContent = "Click the map to place vertices (need at least 3).";
  });

  drawTool.onChange = (count) => {
    aoiSummaryEl.textContent = `Drawing your area — ${count} point${count === 1 ? "" : "s"} placed.`;
  };

  finishBtn.addEventListener("click", () => {
    const result = drawTool.finish();
    drawBtn.hidden = false;
    finishBtn.hidden = true;
    cancelBtn.hidden = true;
    if (!result) {
      toast("Place at least 3 points on the map before finishing.", "error");
      if (!currentAoi) aoiSummaryEl.textContent = NO_AOI_TEXT;
      return;
    }
    setAoi(result);
  });

  cancelBtn.addEventListener("click", () => {
    drawTool.cancel();
    drawBtn.hidden = false;
    finishBtn.hidden = true;
    cancelBtn.hidden = true;
    if (!currentAoi) aoiSummaryEl.textContent = NO_AOI_TEXT;
  });

  clearBtn.addEventListener("click", () => {
    wardSelect.value = "";
    clearAoi();
  });

  // --- Admin boundary cascade: State (Lagos, fixed) -> LGA -> Ward ---
  // Only the selected ward itself is drawn on the map — analysis only ever
  // runs at ward level, so the state outline and per-LGA outline used to
  // add visual clutter without being selectable/useful themselves. The LGA
  // dropdown below still narrows the ward list; it just no longer draws
  // anything on the map on its own.

  function resetWardOptions(placeholder: string, disabled: boolean): void {
    wardSelect.innerHTML = `<option value="">${placeholder}</option>`;
    wardSelect.disabled = disabled;
  }

  try {
    const lgas = await boundaryManager.listLgas();
    lgaSelect.innerHTML =
      `<option value="">Select LGA…</option>` +
      lgas.map((l) => `<option value="${l.code}">${l.name}</option>`).join("");
  } catch (err) {
    lgaSelect.innerHTML = `<option value="">Could not load LGAs</option>`;
  }

  lgaSelect.addEventListener("change", async () => {
    const lgaCode = lgaSelect.value;
    wardSelect.value = "";
    clearAoi();

    if (!lgaCode) {
      resetWardOptions("Select an LGA first…", true);
      return;
    }

    lgaSelect.disabled = true;
    resetWardOptions("Loading wards…", true);
    try {
      const wards = await boundaryManager.listWards(lgaCode);
      wardSelect.innerHTML =
        `<option value="">Select ward…</option>` +
        wards.map((w) => `<option value="${w.code}">${w.name}</option>`).join("");
      wardSelect.disabled = false;
    } catch (err) {
      resetWardOptions("Could not load wards", true);
      toast(`Could not load wards for this LGA. ${(err as Error).message}`, "error");
    } finally {
      lgaSelect.disabled = false;
    }
  });

  wardSelect.addEventListener("change", async () => {
    const wardCode = wardSelect.value;
    if (!wardCode) {
      clearAoi();
      return;
    }
    wardSelect.disabled = true;
    try {
      await boundaryManager.selectWard(wardCode);
    } catch (err) {
      wardSelect.value = "";
      toast(`Could not load this ward's boundary. ${(err as Error).message}`, "error");
    } finally {
      wardSelect.disabled = false;
    }
  });

  // --- Imagery scene browser (live STAC raster layers only) ---
  // Replaces the old single-date-anchor picker with a FarmScan-style flow:
  // search a date range, see every real scene that matched (date + cloud
  // cover), and pick exactly one rather than trusting an auto-pick.
  const todayStr = new Date().toISOString().slice(0, 10);
  sceneDateStart.max = todayStr;
  sceneDateEnd.max = todayStr;

  function formatSceneDate(iso: string | null | undefined): string {
    if (!iso) return "unknown date";
    return new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  }

  function renderSceneList(scenes: { id: string; datetime?: string | null; cloud_cover?: number | null }[]): void {
    sceneListEl.innerHTML = "";
    for (const scene of scenes) {
      const li = document.createElement("li");
      const dateSpan = document.createElement("span");
      dateSpan.textContent = formatSceneDate(scene.datetime);
      const cloudSpan = document.createElement("span");
      cloudSpan.className = "scene-cloud";
      cloudSpan.textContent =
        scene.cloud_cover !== undefined && scene.cloud_cover !== null ? `☁ ${scene.cloud_cover.toFixed(0)}%` : "";
      li.appendChild(dateSpan);
      li.appendChild(cloudSpan);
      li.addEventListener("click", async () => {
        sceneListEl.querySelectorAll("li").forEach((x) => x.classList.remove("selected"));
        li.classList.add("selected");
        sceneSearchStatusEl.textContent = "Loading selected scene...";
        try {
          layers.setSceneId(scene.id);
          await layers.refreshActiveRasterLayers();
          sceneSearchStatusEl.textContent = `Showing ${formatSceneDate(scene.datetime)}.`;
          if (aoiResultEl.textContent) {
            aoiResultEl.textContent = "Imagery scene changed. Select \u201cAnalyse this area\u201d again to refresh the result.";
          }
        } catch (err) {
          sceneSearchStatusEl.textContent = `Could not load that scene: ${(err as Error).message}`;
        }
      });
      sceneListEl.appendChild(li);
    }
  }

  searchScenesBtn.addEventListener("click", async () => {
    const activeDetail = layers.getTopActiveDetail();
    const collection = activeDetail?.style?.stac?.collection;
    if (!collection) {
      updateSceneSection();
      return;
    }

    // Default to the last 90 days if the user hasn't picked a range —
    // matches the recipes' own default lookback window.
    const end = sceneDateEnd.value || todayStr;
    const start =
      sceneDateStart.value ||
      new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const maxCloudCover = Number(sceneMaxCloud.value);

    searchScenesBtn.disabled = true;
    sceneSearchStatusEl.textContent = "Searching the satellite catalog...";
    sceneListEl.innerHTML = "";
    // Constrain the search to the selected ward's extent when there is one —
    // without this, results can come from any Sentinel-2/Landsat granule
    // touching all of Lagos State (~170km wide), and granules are only
    // ~110km square, so a scene can be returned that simply doesn't cover
    // the ward at all. That's what was behind "some scenes give a real
    // result, some give 0 sampled pixels" — it wasn't random, it depended on
    // which tile that particular date's scene happened to come from.
    const bbox = currentAoi ? (L.geoJSON(currentAoi.geometry).getBounds().toBBoxString().split(",").map(Number) as [number, number, number, number]) : undefined;

    try {
      const scenes = await api.searchScenes({ collection, startDate: start, endDate: end, maxCloudCover, bbox });
      if (scenes.length === 0) {
        sceneSearchStatusEl.textContent = currentAoi
          ? "No single scene fully covers your area at that cloud limit — try a higher cloud cover or a wider date range."
          : "No scenes found for that range/cloud filter — try widening it.";
        return;
      }
      sceneSearchStatusEl.textContent = currentAoi
        ? `${scenes.length} clearest scene${scenes.length === 1 ? "" : "s"} covering your area — pick one.`
        : `${scenes.length} clearest scene${scenes.length === 1 ? "" : "s"} over Lagos — pick one.`;
      renderSceneList(scenes);
    } catch (err) {
      sceneSearchStatusEl.textContent = `Search failed: ${(err as Error).message}`;
    } finally {
      updateSceneSection();
    }
  });

  runAnalysisBtn.addEventListener("click", async () => {
    const layerId = layers.getTopActiveLayerId();
    if (!layerId || !currentAoi) return;
    const activeDetail = layers.getTopActiveDetail();
    // Vector layers carry a `risk_class` property per feature, so
    // "area by class" is meaningful; raster layers (continuous pixel
    // values like temperature or NDWI) have no such classes, so those
    // request a plain numeric zonal-stats summary instead.
    const operation = activeDetail?.layer_type === "vector" ? "area_by_class" : "zonal_stats";
    runAnalysisBtn.disabled = true;
    setBusy(runAnalysisBtn, true);
    aoiResultEl.innerHTML = spinnerHtml("Calculating. This usually takes under 15 seconds.");
    // Detach raster layers for the duration of the request, which aborts
    // their in-flight tile loads. TiTiler serves requests one at a time,
    // and selecting a ward zooms to z16 and rebuilds every raster layer to
    // apply the AOI mask — so without this the statistics call queues
    // behind dozens of tiles and times out, even though it completes in
    // seconds against an idle tile server. See map/layerControl.ts.
    const restoreTiles = layers.suspendRasterTiles();
    const dismissNote = toast("Map imagery pauses while we calculate and returns on its own.", "info", 0);
    try {
      // Prefer the scene already resolved for the layer currently on the
      // map (activeDetail.scene_id) over re-resolving "most recent" from
      // scratch — layers.getSceneId() is only non-null once the user has
      // explicitly pinned a scene via the scene browser. Passing an exact
      // scene_id lets the backend fetch that one STAC item directly
      // instead of re-running the collection/date-range search that just
      // produced it a moment ago when this layer was displayed, which is
      // most of what made "Run analysis" feel slow, and also guarantees
      // the stats match what's actually shown on the map.
      const result = await api.runAnalysis({
        layer_id: layerId,
        geometry: currentAoi.geometry,
        operation,
        scene_id: layers.getSceneId() ?? activeDetail?.scene_id ?? undefined,
      });

      const layerName = activeDetail?.name ?? "this layer";
      const unit = activeDetail?.unit ?? "";
      const hazard = hazards.find((h) => h.id === activeDetail?.hazard_theme_id);
      const impactHtml = await areaImpactHtml(currentAoi.geometry);

      if (operation === "zonal_stats" && result.values) {
        const summaryHtml = buildRasterSummary(
          activeDetail?.id ?? "",
          layerName,
          unit,
          result.values,
          result.observed_at,
          result.relaxed_search ?? false
        );
        renderAnalysisModal({
          aoi: currentAoi,
          layerName,
          hazardName: hazard?.name,
          unit,
          summaryHtml:
            summaryHtml + impactHtml +
            `<p class="modal-note" style="margin-top:10px">Based on ${result.feature_count} sampled pixel(s) over ${result.area_km2} km².</p>`,
          figures: result.values,
          observedAt: result.observed_at,
          relaxedSearch: result.relaxed_search,
          notes: [],
        });
      } else if (operation === "area_by_class" && result.by_class) {
        const summaryHtml = buildVectorSummary(layerName, result.by_class);
        renderAnalysisModal({
          aoi: currentAoi,
          layerName,
          hazardName: hazard?.name,
          unit,
          summaryHtml: summaryHtml + impactHtml,
          figures: result.by_class,
          figureAreaUnit: "km²",
          notes: [],
        });
      } else {
        renderAnalysisModal({
          aoi: currentAoi,
          layerName,
          hazardName: hazard?.name,
          unit,
          summaryHtml: `<p>No pixel or feature values were returned for ${layerName} in this area.</p>` + impactHtml,
          figures: {},
          notes: [],
        });
      }

      aoiResultEl.innerHTML = "";
      toast("Analysis ready.", "success", 2500);
      const viewBtn = document.createElement("button");
      viewBtn.type = "button";
      viewBtn.className = "link-btn";
      viewBtn.textContent = "\u2713 Analysis ready. View the result again";
      viewBtn.addEventListener("click", () => openAnalysisModal());
      aoiResultEl.appendChild(viewBtn);
    } catch (err) {
      renderState(
        aoiResultEl,
        "error",
        "The analysis didn't finish",
        `${(err as Error).message}. The map server may be busy. Wait a few seconds, then try again.`,
        { label: "Try again", run: () => runAnalysisBtn.click() }
      );
    } finally {
      restoreTiles();
      dismissNote();
      setBusy(runAnalysisBtn, false);
      updateAnalysisState();
    }
  });

  // --- Hazard & scenario selectors ---
  let hazards: HazardTheme[] = [];
  let scenarios: Scenario[] = [];
  let allLayers: Layer[] = [];

  try {
    ({ hazards, scenarios, layers: allLayers } = await getCatalogue());
  } catch (err) {
    renderState(layerListEl, "error", "Can't reach the atlas server", `${(err as Error).message}. Check your connection, then reload the page.`, {
      label: "Reload",
      run: () => window.location.reload(),
    });
    return;
  }

  hazardSelect.innerHTML = hazards
    .map((h) => `<option value="${escapeHtml(h.id)}">${escapeHtml(h.name)}</option>`)
    .join("");
  scenarioSelect.innerHTML =
    `<option value="">All scenarios</option>` +
    scenarios.map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.label)}</option>`).join("");

  const cardsById = new Map<string, LayerCard>();

  /** Turn one layer on/off and wait for it (used by search, the library and
   * saved maps) — same path as ticking its checkbox. */
  async function setLayerOn(layerId: string, onState: boolean): Promise<void> {
    if (layers.isActive(layerId) === onState) return;
    layers.setSceneId(null);
    sceneListEl.innerHTML = "";
    sceneSearchStatusEl.textContent = "";
    const card = cardsById.get(layerId);
    card?.setLoading(true);
    try {
      await layers.toggle(layerId);
    } finally {
      if (card) {
        card.checkbox.checked = layers.isActive(layerId);
        card.setLoading(false);
        card.sync();
      }
      updateAnalysisState();
      updateSceneSection();
    }
  }

  /** Heading above a group of mutually exclusive layers in the Data Layers list. */
  function buildGroupHead(title: string, hint: string): HTMLLIElement {
    const li = document.createElement("li");
    li.className = "layer-group-head";
    const t = document.createElement("span");
    t.className = "layer-group-title";
    t.textContent = title;
    const h = document.createElement("span");
    h.className = "layer-group-hint";
    h.textContent = hint;
    li.append(t, h);
    return li;
  }

  async function refreshLayerList() {
    const hazard = hazardSelect.value || undefined;
    const scenario = scenarioSelect.value || undefined;
    showSkeleton(layerListEl, 2);
    let layerCatalogue: Layer[];
    try {
      layerCatalogue = await api.listLayers({ hazard, scenario });
    } catch (err) {
      renderState(layerListEl, "error", "Couldn't load map layers", (err as Error).message, {
        label: "Try again",
        run: () => void refreshLayerList(),
      });
      return;
    }

    layerListEl.innerHTML = "";
    cardsById.clear();
    if (!layerCatalogue.length) {
      renderState(
        layerListEl,
        "empty",
        "No map layers for this hazard yet",
        "This theme is still being prepared. Choose another hazard theme above."
      );
      return;
    }

    const groupHeadShown = new Set<string>();
    for (const layer of layerCatalogue) {
      const group = layer.style?.exclusive_group;
      if (group && !groupHeadShown.has(group)) {
        groupHeadShown.add(group);
        layerListEl.appendChild(buildGroupHead(layer.style?.group_label ?? group, "Show one at a time"));
      }
      const card = buildLayerCard(layer, layers.isActive(layer.id), layers.getOpacity(layer.id), (v) =>
        layers.setOpacity(layer.id, v)
      );
      cardsById.set(layer.id, card);
      const checkbox = card.checkbox;
      checkbox.addEventListener("change", async () => {
        checkbox.disabled = true;
        card.setLoading(true);
        // Members of an exclusive group (e.g. the 1–4 m surge levels) replace
        // each other: turn the others off before switching this one on.
        if (checkbox.checked && group) {
          for (const other of layerCatalogue) {
            if (other.id !== layer.id && other.style?.exclusive_group === group && layers.isActive(other.id)) {
              await setLayerOn(other.id, false);
            }
          }
        }
        // A pinned scene_id is only meaningful for the collection it was
        // searched against — toggling the layer selection at all resets it,
        // so a Sentinel-2 scene picked for Coastal Flooding can't get sent
        // to Landsat's collection when Extreme Heat becomes active instead
        // (that would 404: the id doesn't exist in that collection).
        layers.setSceneId(null);
        sceneListEl.innerHTML = "";
        sceneSearchStatusEl.textContent = "";
        try {
          await layers.toggle(layer.id);
        } catch (err) {
          checkbox.checked = false;
          toast(`Couldn't load "${layer.name}". ${(err as Error).message}`, "error", 7000);
        } finally {
          checkbox.disabled = false;
          card.setLoading(false);
          card.sync();
          updateAnalysisState();
          updateSceneSection();
        }
      });
      layerListEl.appendChild(card.li);
    }
  }

  updateAnalysisState();
  updateSceneSection();
  hazardSelect.addEventListener("change", refreshLayerList);
  scenarioSelect.addEventListener("change", refreshLayerList);
  await refreshLayerList();
  void markHazardAvailability(hazardSelect, hazards, async (id) => allLayers.filter((l) => l.hazard_theme_id === id).length).then(
    async (available) => {
      if (available.size && !available.has(hazardSelect.value)) {
        const first = hazards.find((h) => available.has(h.id));
        if (first) {
          hazardSelect.value = first.id;
          await refreshLayerList();
        }
      }
    }
  );

  // --- Search results (from the top bar) ---
  async function openPlace(r: SearchResult): Promise<void> {
    if (r.bbox) {
      map.fitBounds([
        [r.bbox[1], r.bbox[0]],
        [r.bbox[3], r.bbox[2]],
      ]);
    } else {
      map.setView([r.lat, r.lon], 13);
    }
    if (r.level && r.code) {
      try {
        const feature = await api.getBoundaryFeature(r.level, r.code);
        setAoi({ source: "boundary", level: r.level, code: r.code, name: r.label, geometry: feature.geometry! });
        expandSection("aoi-section");
      } catch (err) {
        toast(`Couldn't load that boundary. ${(err as Error).message}`, "error");
      }
    }
  }
  on("select-place", (r) => void openPlace(r));

  async function showHazard(hazardId: string): Promise<void> {
    if (hazardSelect.value !== hazardId && hazards.some((h) => h.id === hazardId)) {
      hazardSelect.value = hazardId;
      scenarioSelect.value = "";
      await refreshLayerList();
    }
  }

  on("add-layer", async ({ hazard, layerId }) => {
    await showHazard(hazard);
    expandSection("layer-list-section");
    try {
      await setLayerOn(layerId, true);
      toast(`${layers.getTopActiveDetail()?.name ?? "Layer"} is on the map.`, "success", 2500);
    } catch (err) {
      toast(`Couldn't load that layer. ${(err as Error).message}`, "error", 7000);
    }
  });

  // --- Saved areas of interest + saved map views ---
  function aoiPayload(aoi: Aoi): SavedAoiPayload {
    return aoi.source === "drawn"
      ? { source: "drawn", name: "Custom drawn area", geometry: aoi.geometry }
      : { source: "boundary", level: aoi.level, code: aoi.code, name: aoi.name, geometry: aoi.geometry };
  }

  function restoreAoi(p: SavedAoiPayload, fit: boolean): void {
    if (p.source === "drawn") {
      setAoi({ source: "drawn", geometry: p.geometry } as DrawnAoi);
    } else {
      setAoi({ source: "boundary", level: p.level!, code: p.code!, name: p.name, geometry: p.geometry });
    }
    if (fit) {
      const b = L.geoJSON(p.geometry).getBounds();
      if (b.isValid()) map.fitBounds(b, { padding: [24, 24] });
    }
    expandSection("aoi-section");
  }

  function requireSignIn(what: string): boolean {
    if (session.signedIn) return true;
    toast(`Sign in to ${what}. Your map stays as it is.`, "info", 5000);
    return false;
  }

  saveAoiBtn.addEventListener("click", async () => {
    if (!currentAoi || !requireSignIn("save areas of interest")) return;
    const suggested = currentAoi.source === "drawn" ? "My drawn area" : currentAoi.name;
    const name = await promptName("Save area of interest", "Area name", suggested);
    if (!name || !currentAoi) return;
    try {
      await savedItems.create("aoi", name, aoiPayload(currentAoi));
      toast(`Saved "${name}" to your Areas of Interest.`, "success", 3000);
    } catch (err) {
      toast((err as Error).message, "error");
    }
  });

  saveMapBtn.addEventListener("click", async () => {
    if (!requireSignIn("save map views")) return;
    const active = layers.getActiveDetails();
    const hazardName = hazards.find((h) => h.id === hazardSelect.value)?.name ?? "Map view";
    const suggested = currentAoi && currentAoi.source !== "drawn" ? `${hazardName} – ${currentAoi.name}` : hazardName;
    const name = await promptName("Save map view", "View name", suggested);
    if (!name) return;
    const c = map.getCenter();
    const payload: SavedMapPayload = {
      hazard: hazardSelect.value,
      scenario: scenarioSelect.value,
      layers: active.map((d) => d.id),
      center: [c.lat, c.lng],
      zoom: map.getZoom(),
      aoi: currentAoi ? aoiPayload(currentAoi) : null,
    };
    try {
      await savedItems.create("map", name, payload);
      toast(`Saved "${name}". Find it under Account Settings › Saved Maps.`, "success", 3500);
    } catch (err) {
      toast((err as Error).message, "error");
    }
  });

  on("open-saved-aoi", (p) => restoreAoi(p, true));

  on("open-saved-map", async (p) => {
    try {
      for (const d of layers.getActiveDetails()) {
        if (!p.layers.includes(d.id)) await setLayerOn(d.id, false);
      }
      if (hazards.some((h) => h.id === p.hazard)) hazardSelect.value = p.hazard;
      scenarioSelect.value = p.scenario ?? "";
      await refreshLayerList();
      if (p.aoi) restoreAoi(p.aoi, false);
      else if (currentAoi) clearAoi();
      map.setView(p.center, p.zoom);
      for (const id of p.layers) await setLayerOn(id, true);
      toast("Saved map view restored.", "success", 2500);
    } catch (err) {
      toast(`Part of this view couldn't be restored. ${(err as Error).message}`, "error", 7000);
    }
  });

  // --- Scene cloud-cover slider readout ---
  const paintCloud = () => (sceneMaxCloudOut.textContent = `${sceneMaxCloud.value}%`);
  sceneMaxCloud.addEventListener("input", paintCloud);
  paintCloud();

  // --- Mobile: the explorer slides over the map ---
  const setPanel = (open: boolean) => viewEl.classList.toggle("panel-open", open);
  document.getElementById("panel-open")?.addEventListener("click", () => setPanel(true));
  document.getElementById("panel-close")?.addEventListener("click", () => setPanel(false));

  // --- Routing: #/map and #/analysis share this view ---
  onShow("map", () => window.setTimeout(() => map.invalidateSize(), 0));
  onShow("analysis", () => {
    window.setTimeout(() => map.invalidateSize(), 0);
    setPanel(true);
    expandSection("aoi-section");
    expandSection("analysis-section");
    document.getElementById("analysis-section")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    if (!layers.getTopActiveLayerId()) expandSection("layer-list-section");
  });
  // Clicking the map on a phone closes the panel so the map is usable.
  map.on("click", () => {
    if (window.matchMedia("(max-width: 980px)").matches) setPanel(false);
  });
}
