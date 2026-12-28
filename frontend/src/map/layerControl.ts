import L from "leaflet";
import type { LayerDetail } from "../types";
import { api } from "../api/client";
import { MaskedTileLayer } from "./maskedTileLayer";

/**
 * Manages the set of active Leaflet layers backing the sidebar's layer list
 * and legend/identify panels. Mirrors the System Flow: fetch layer metadata
 * -> route to raster (TiTiler tile URL) or vector (GeoJSON features) display.
 */
export class LayerManager {
  private map: L.Map;
  private active = new Map<string, L.Layer>();
  private details = new Map<string, LayerDetail>();
  /** STAC item id (from GET /api/v1/imagery/search) currently pinned for
   * live raster layers, or null for "most recent". Set via setSceneId()
   * from the sidebar's scene-browser UI; toggle() and
   * refreshActiveRasterLayers() both read this so any newly-activated or
   * re-activated raster layer honors it. Replaces the old single-date
   * anchor picker with a FarmScan-style "search, then pick one" flow. */
  private currentSceneId: string | null = null;
  /** Current Area of Interest geometry (from main.ts's setAoi/clearAoi), or
   * null if none selected. When set, raster layers are clipped to this
   * shape (MaskedTileLayer) instead of painted as a full rectangular tile
   * grid — see setAoiMask()'s docstring. */
  private aoiGeometry: GeoJSON.Geometry | null = null;
  onLegendChange: (detail: LayerDetail | null) => void = () => {};
  /** Per-layer opacity chosen with the sidebar slider (default 0.75). Kept
   * here so it survives the layer being rebuilt for a new AOI or scene. */
  private opacities = new Map<string, number>();

  getOpacity(layerId: string): number {
    return this.opacities.get(layerId) ?? 0.75;
  }

  setOpacity(layerId: string, value: number): void {
    this.opacities.set(layerId, value);
    const layer = this.active.get(layerId) as unknown as { setOpacity?: (v: number) => void; setStyle?: (s: object) => void } | undefined;
    if (!layer) return;
    if (typeof layer.setOpacity === "function") layer.setOpacity(value);
    else if (typeof layer.setStyle === "function") layer.setStyle({ fillOpacity: value * 0.6, opacity: value });
  }

  constructor(map: L.Map) {
    this.map = map;
  }

  isActive(layerId: string): boolean {
    return this.active.has(layerId);
  }

  setSceneId(sceneId: string | null): void {
    this.currentSceneId = sceneId;
  }

  getSceneId(): string | null {
    return this.currentSceneId;
  }

  /** Call whenever the AOI changes (selecting a boundary, drawing a
   * polygon, or clearing it) — pairs with refreshActiveRasterLayers() to
   * actually swap already-active layers over to the new mask, the same way
   * setSceneId() pairs with it for scene changes. Passing null goes back to
   * plain unclipped rectangular tiles. */
  setAoiMask(geometry: GeoJSON.Geometry | null): void {
    this.aoiGeometry = geometry;
  }

  private async activate(layerId: string): Promise<void> {
    const detail = await api.getLayer(layerId, this.currentSceneId);

    // Stretch the colour ramp (and legend) to the real min/max of this layer
    // over the selected AOI, or over all of Lagos when nothing is selected.
    // Done before the tile layer is added so tiles are only ever requested
    // once, with the final range. If it fails (no valid pixels, tile server
    // busy) we fall back to the catalogue's fixed rescale.
    if (
      detail.layer_type === "raster" &&
      detail.tile_url &&
      detail.style?.colormap_name &&
      !detail.style?.xyz_url &&
      !detail.style?.fixed_range
    ) {
      try {
        const range = await api.getLayerRange(layerId, this.aoiGeometry, detail.scene_id ?? this.currentSceneId);
        detail.tile_url = range.tile_url;
        detail.value_range = [range.min, range.max];
      } catch (err) {
        console.warn(`Could not calculate value range for ${layerId}; using the catalogue range.`, err);
      }
    }
    this.details.set(layerId, detail);

    let leafletLayer: L.Layer;
    if (detail.layer_type === "raster" && detail.tile_url) {
      const maxNativeZoom = detail.style?.max_native_zoom as number | undefined;
      const tileOptions = { opacity: this.getOpacity(layerId), ...(maxNativeZoom ? { maxNativeZoom } : {}) };
      // Clip to the selected AOI when there is one — an xyz_url layer (e.g.
      // JRC Global Surface Water) is served from a third-party host without
      // our CORS setup in mind, so masking (which draws the fetched image
      // onto a canvas) is skipped for those and it stays a plain rectangle;
      // our own TiTiler-backed tiles don't have that concern.
      const isThirdPartyXyz = !!detail.style?.xyz_url;
      leafletLayer =
        this.aoiGeometry && !isThirdPartyXyz
          ? new MaskedTileLayer(this.map, detail.tile_url, this.aoiGeometry, tileOptions)
          : L.tileLayer(detail.tile_url, tileOptions);
    } else if (detail.layer_type === "vector" && detail.features_url) {
      const geojson = await api.getFeatures(layerId);
      leafletLayer = L.geoJSON(geojson, {
        style: () => ({ color: "#2563eb", weight: 1, fillOpacity: 0.4 }),
      });
    } else {
      throw new Error(`Layer ${layerId} has no raster tile_url or vector features_url configured yet`);
    }

    leafletLayer.addTo(this.map);
    this.active.set(layerId, leafletLayer);
    this.onLegendChange(detail);
  }

  async toggle(layerId: string): Promise<void> {
    if (this.active.has(layerId)) {
      const layer = this.active.get(layerId)!;
      this.map.removeLayer(layer);
      this.active.delete(layerId);
      this.details.delete(layerId);
      this.onLegendChange(null);
      return;
    }
    try {
      await this.activate(layerId);
    } catch (err) {
      // activate() records the layer's details before it knows whether the
      // layer can actually be drawn; don't leave a half-registered layer
      // behind, or analysis/legend logic would treat it as switched on.
      if (!this.active.has(layerId)) this.details.delete(layerId);
      throw err;
    }
  }

  /** Re-fetches every currently-active *raster* layer against the current
   * pinned scene (see setSceneId) and current AOI mask (see setAoiMask),
   * and swaps its tiles in place. Vector layers are left alone — neither a
   * specific scene nor a clip mask has meaning for them here (vector
   * features can be styled/filtered directly instead). Call this after
   * setSceneId()/setAoiMask() so an already-toggled-on layer actually
   * reflects the change instead of only affecting layers toggled on
   * afterwards. */
  async refreshActiveRasterLayers(): Promise<void> {
    const rasterIds = [...this.active.keys()].filter(
      (id) => this.details.get(id)?.layer_type === "raster"
    );
    for (const id of rasterIds) {
      const oldLayer = this.active.get(id)!;
      this.map.removeLayer(oldLayer);
      this.active.delete(id);
      this.details.delete(id);
      await this.activate(id);
    }
  }

  /** Detach active raster layers from the map so their in-flight tile
   * requests are abandoned, and return a function that puts them back.
   *
   * Why this exists: TiTiler runs a single worker, so it processes requests
   * strictly one at a time. Selecting a ward zooms the map to z16 AND
   * rebuilds every raster layer to apply the AOI mask, which fires a burst
   * of tile requests. Clicking "Run analysis" right after that puts the
   * statistics call at the back of a queue dozens of tiles long — which is
   * exactly how it ends up as a 504, even though the same request succeeds
   * in seconds when the queue is empty.
   *
   * Removing a Leaflet layer aborts its pending tile image loads, so this
   * clears the queue and lets the statistics request go first. Tiles are
   * re-requested on restore and mostly come from the browser cache. */
  suspendRasterTiles(): () => void {
    const suspended = [...this.active.entries()].filter(
      ([id]) => this.details.get(id)?.layer_type === "raster"
    );
    for (const [, layer] of suspended) {
      this.map.removeLayer(layer);
    }
    let restored = false;
    return () => {
      if (restored) return;
      restored = true;
      for (const [id, layer] of suspended) {
        // Skip anything the user toggled off while the analysis was running.
        if (this.active.get(id) === layer) layer.addTo(this.map);
      }
    };
  }

  getActiveDetails(): LayerDetail[] {
    return [...this.details.values()];
  }

  /** Which active layer should answer an identify click — last one toggled on. */
  getTopActiveLayerId(): string | null {
    const ids = [...this.active.keys()];
    return ids.length ? ids[ids.length - 1] : null;
  }

  /** Full metadata (incl. layer_type) for the layer getTopActiveLayerId()
   * points at — lets callers (e.g. the AOI analysis flow) branch on
   * raster vs vector without a second network round-trip. */
  getTopActiveDetail(): LayerDetail | null {
    const id = this.getTopActiveLayerId();
    return id ? this.details.get(id) ?? null : null;
  }
}
