export interface HazardTheme {
  id: string;
  name: string;
  description?: string | null;
  icon?: string | null;
  display_order: number;
}

export interface Scenario {
  id: string;
  label: string;
  time_period?: string | null;
  description?: string | null;
}

export interface LayerStyle {
  colormap_name?: string;
  rescale?: string;
  classification?: string;
  breaks?: (number | string)[];
  colors?: string[];
  /** A plain public XYZ tile template (e.g. JRC Global Surface Water) —
   * served directly, bypassing TiTiler/STAC entirely. */
  xyz_url?: string;
  max_native_zoom?: number;
  /** Fixed [min, max] for pre-rendered layers that can't be calculated
   * (e.g. JRC seasonality, 0-12 months). Shown on the legend ramp. */
  legend_range?: [number, number];
  /** Raster value that means "no data" and is drawn transparent (0 m of
   * surge water is dry land, not the bottom of the colour ramp). */
  nodata?: number;
  /** Keep the catalogue's rescale/legend range instead of stretching it to
   * the values in the current area. Used by the storm-surge layers so the
   * four levels stay directly comparable. */
  fixed_range?: boolean;
  /** Layers sharing this key are shown one at a time: switching one on turns
   * the others off. */
  exclusive_group?: string;
  group_label?: string;
  surge_level_m?: number;
  /** Discrete colour table for class rasters (TiTiler colormap JSON). */
  colormap?: Record<string, number[]>;
  /** Legend entries for class rasters: one swatch per class value. */
  classes?: { value: number; label: string; color: string }[];
  /** Present only on "live" layers — which Planetary Computer STAC
   * collection to browse/search scenes from (see STACItem below). */
  stac?: { collection: string };
}

/** One Planetary Computer scene, as returned by GET /api/v1/imagery/search —
 * this is what the scene-browser list (main.ts) renders for the user to
 * pick from, replacing the old single-date-anchor picker. */
export interface STACItem {
  id: string;
  collection: string;
  datetime?: string | null;
  cloud_cover?: number | null;
}

export interface Layer {
  id: string;
  hazard_theme_id: string;
  scenario_id?: string | null;
  name: string;
  layer_type: "raster" | "vector";
  source?: string | null;
  date_published?: string | null;
  unit?: string | null;
  resolution?: string | null;
  methodology?: string | null;
  style?: LayerStyle | null;
  is_public: boolean;
}

export interface LayerDetail extends Layer {
  tile_url?: string | null;
  features_url?: string | null;
  /** Which actual scene this is, for live STAC layers — the requested date
   * and the scene found can differ, since search picks the least-cloudy
   * item in the window, not necessarily that exact day. */
  observed_at?: string | null;
  cloud_cover?: number | null;
  relaxed_search?: boolean;
  /** Min/max actually calculated over the current area (the selected AOI,
   * or all of Lagos). The map tiles are stretched to this same range. */
  value_range?: [number, number] | null;
  /** The STAC item id actually behind this layer right now (resolved
   * server-side, or the user's pinned scene echoed back). Reusing this for
   * "Run analysis" lets that request skip re-searching the catalogue and
   * fetch the exact same scene by id instead — see main.ts. */
  scene_id?: string | null;
}

export interface SearchResult {
  label: string;
  type: "administrative" | "asset" | "location";
  lat: number;
  lon: number;
  level?: BoundaryLevel | null;
  code?: string | null;
  bbox?: [number, number, number, number] | null;
}

export type BoundaryLevel = "state" | "lga" | "ward";

export interface BoundaryLevelInfo {
  level: BoundaryLevel;
  label: string;
  parent_level: BoundaryLevel | null;
  feature_count: number;
}

export interface BoundarySummary {
  level: BoundaryLevel;
  code: string;
  name: string;
  parent_code: string | null;
  parent_name: string | null;
  centroid: [number, number]; // [lon, lat]
  bbox: [number, number, number, number];
}

export interface BoundaryFeatureProperties {
  level: BoundaryLevel;
  code: string;
  name: string;
  parent_code: string | null;
  parent_name: string | null;
}

export interface AnalysisRequest {
  layer_id: string;
  geometry: GeoJSON.Geometry;
  operation: "zonal_stats" | "area_by_class";
  /** Pin an exact scene (from GET /api/v1/imagery/search) instead of
   * auto-picking the most recent one — same as api.getLayer's scene_id. */
  scene_id?: string;
}

export interface AnalysisResult {
  layer_id: string;
  operation: "zonal_stats" | "area_by_class";
  feature_count: number;
  area_km2: number;
  by_class?: Record<string, number> | null;
  values?: Record<string, number> | null;
  observed_at?: string | null;
  relaxed_search?: boolean;
}

/* ---------- Accounts, Data Portal, saved items ---------- */

export interface User {
  id: number;
  email: string;
  full_name: string;
  role: "contributor" | "admin" | string;
  professional_role?: string | null;
  organization?: string | null;
  preferences: {
    alerts?: Record<string, boolean>;
    access_request?: { at: string; note: string };
    [k: string]: unknown;
  };
  /** Profile picture URL, or null to show initials. */
  avatar_url?: string | null;
  created_at: string;
}

export type RecordStatus = "draft" | "submitted" | "published" | "rejected";

export interface DatasetRecord {
  id: number;
  code: string;
  title: string;
  description?: string | null;
  hazard_theme_id: string;
  region: string;
  status: RecordStatus;
  data_url?: string | null;
  data_format?: string | null;
  review_note?: string | null;
  owner_id: number;
  owner_name: string;
  created_at: string;
  updated_at: string;
  can_edit: boolean;
  can_review: boolean;
}

export interface RecordPage {
  items: DatasetRecord[];
  total: number;
  page: number;
  page_size: number;
}

export interface RecordStats {
  total: number;
  published: number;
  submitted: number;
  draft: number;
  rejected: number;
}

export interface SavedMapPayload {
  hazard: string;
  scenario: string;
  layers: string[];
  center: [number, number];
  zoom: number;
  aoi?: SavedAoiPayload | null;
}

export interface SavedAoiPayload {
  source: "boundary" | "drawn";
  level?: BoundaryLevel;
  code?: string;
  name: string;
  geometry: GeoJSON.Geometry;
}

export interface SavedItem<P = SavedMapPayload | SavedAoiPayload> {
  id: number;
  kind: "map" | "aoi";
  name: string;
  payload: P;
  created_at: string;
}

/** GET /api/v1/impact/summary — see backend/app/services/building_impact.py. */
export interface ImpactScenario {
  id: string;
  level_m: number;
  label: string;
  flooded_area_km2: number;
  buildings_affected: number | null;
  /** Keyed by band label ("0–1 m", …). Null when footprints aren't loaded. */
  buildings_by_band: Record<string, number> | null;
  affected_footprint_m2: number | null;
}

export interface ImpactSummary {
  model: { cell_size_m: number; crs: string | null; modelled_area_km2: number };
  bands: string[];
  buildings: {
    available: boolean;
    source: string | null;
    total: number | null;
    not_sampled: number | null;
  };
  scenarios: ImpactScenario[];
}

/** Affected buildings inside one area, from POST /impact/area. */
export interface ImpactAreaResult {
  available: boolean;
  scenarios: {
    level_m: number;
    label: string;
    buildings_affected: number;
    buildings_by_band: Record<string, number>;
  }[];
}
