"""How many buildings each storm-surge level reaches, and how deep.

Inputs, both in the repo under backend/data (see UPLOAD-DATA.md):

  rasters/coastal_flood/Lagos_Surge_Depth_{1,2,3,4}m.tif
      Water depth in metres for a 1, 2, 3 or 4 m surge. 30 m grid, UTM 31N.
      0 = dry, nodata outside the modelled area. The four levels are nested:
      each one floods everything the lower levels flood, and more.

  buildings/lagos_building_footprints.geojson  (or .geojson.gz)
      Building footprint polygons in WGS 84 (EPSG:4326), GeoJSON.
      Optional. Without it the summary still reports flooded area per level,
      and the building columns are marked unavailable.

Method
  1. Footprints are reprojected to the raster grid and burned onto it. Each
     building covers every 30 m cell it touches (all_touched), so small
     buildings are never lost between cells.
  2. A building's depth for a surge level is the deepest cell it touches in
     that level's raster (0 when it touches only dry cells).
  3. "Affected" means depth > 0. Depth bands are the whole metres above
     ground, 0-1, 1-2, 2-3 and 3-4 m, the same bands as the coastal flood
     hazard raster.

Because a building is counted if ANY of its cells is wet, the building count
is a slight over-estimate at the edge of the flood (a building clipped by a
single wet 30 m cell counts as affected). Flooded area is the exact cell count.

Results are computed once per process and cached. The cache is rebuilt when
a raster or footprint file changes on disk, so uploading new data takes
effect without a code change.
"""
from __future__ import annotations

import gzip
import json
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
import rasterio
import shapely
from pyproj import Transformer
from rasterio.features import rasterize
from shapely.geometry import shape

from app.services.local_rasters import DATA_DIR

RASTER_DIR = DATA_DIR / "rasters" / "coastal_flood"
FOOTPRINT_FILES = (
    DATA_DIR / "buildings" / "lagos_building_footprints.geojson",
    DATA_DIR / "buildings" / "lagos_building_footprints.geojson.gz",
)
SURGE_LEVELS = (1, 2, 3, 4)
BAND_LABELS = ("0–1 m", "1–2 m", "2–3 m", "3–4 m")  # index i holds depths in (i, i+1]
FOOTPRINT_SOURCE_NAME = "lagos_building_footprints.geojson"


class ImpactUnavailable(Exception):
    """The surge rasters aren't on the server, or can't be combined."""


@dataclass
class Impact:
    summary: dict[str, Any]
    buildings_available: bool
    # Per surge level: indices into the building arrays that are affected, and
    # their max depth. Only filled when footprints are loaded.
    affected: dict[int, tuple[np.ndarray, np.ndarray]] = field(default_factory=dict)
    lon: np.ndarray | None = None
    lat: np.ndarray | None = None


_lock = threading.Lock()
_cached: Impact | None = None
_cached_signature: tuple | None = None


def _file_signature(path: Path) -> tuple:
    if not path.is_file():
        return (str(path), None)
    stat = path.stat()
    return (str(path), stat.st_mtime_ns, stat.st_size)


def _signature() -> tuple:
    return tuple(
        _file_signature(RASTER_DIR / f"Lagos_Surge_Depth_{m}m.tif") for m in SURGE_LEVELS
    ) + tuple(_file_signature(p) for p in FOOTPRINT_FILES)


def get_impact() -> Impact:
    """The cached impact result, recomputed if any input file has changed."""
    global _cached, _cached_signature
    signature = _signature()
    with _lock:
        if _cached is not None and _cached_signature == signature:
            return _cached
        _cached = _compute()
        _cached_signature = signature
        return _cached


def _read_surge_grids() -> tuple[dict[int, np.ndarray], np.ndarray, Any, Any, tuple[int, int]]:
    depths: dict[int, np.ndarray] = {}
    valid_union: np.ndarray | None = None
    grid: tuple | None = None
    cell_area_m2 = 0.0
    for level in SURGE_LEVELS:
        path = RASTER_DIR / f"Lagos_Surge_Depth_{level}m.tif"
        if not path.is_file():
            raise ImpactUnavailable(f"The {level} m surge raster hasn't been uploaded yet ({path.name}).")
        with rasterio.open(path) as src:
            this_grid = (src.crs, src.transform, src.width, src.height)
            if grid is None:
                grid = this_grid
                cell_area_m2 = abs(src.transform.a * src.transform.e)
            elif this_grid != grid:
                raise ImpactUnavailable("The surge rasters must share the same grid, CRS and extent.")
            band = src.read(1, masked=True)
            masked = np.ma.getmaskarray(band)
            depths[level] = np.where(masked, 0.0, band.filled(0.0)).astype(np.float32)
            valid = ~masked
            valid_union = valid if valid_union is None else (valid_union | valid)
    assert grid is not None and valid_union is not None
    crs, transform, width, height = grid
    return depths, valid_union, crs, transform, (height, width), cell_area_m2


def _load_footprints(path: Path) -> list[Any]:
    opener = gzip.open if path.suffix == ".gz" else open
    with opener(path, "rt", encoding="utf-8") as fh:
        data = json.load(fh)
    features = data["features"] if data.get("type") == "FeatureCollection" else [data]
    geoms = []
    for feat in features:
        geometry = feat.get("geometry") if feat.get("type") == "Feature" else feat
        if not geometry or geometry.get("type") not in ("Polygon", "MultiPolygon"):
            continue
        geom = shape(geometry)
        if not geom.is_empty:
            geoms.append(geom)
    return geoms


def _compute() -> Impact:
    depths, valid, crs, transform, out_shape, cell_area_m2 = _read_surge_grids()
    cell_km2 = cell_area_m2 / 1e6

    scenarios = []
    for level in SURGE_LEVELS:
        flooded_cells = int(np.count_nonzero(depths[level] > 0))
        scenarios.append(
            {
                "id": f"surge_{level}m",
                "level_m": level,
                "label": f"{level} m surge",
                "flooded_area_km2": round(flooded_cells * cell_km2, 2),
                "buildings_affected": None,
                "buildings_by_band": None,
                "affected_footprint_m2": None,
            }
        )

    summary: dict[str, Any] = {
        "model": {
            "cell_size_m": round(float(cell_area_m2) ** 0.5, 1),
            "crs": crs.to_string() if crs else None,
            "modelled_area_km2": round(int(np.count_nonzero(valid)) * cell_km2, 2),
        },
        "bands": list(BAND_LABELS),
        "buildings": {
            "available": False,
            "source": None,
            "total": None,
            "not_sampled": None,
        },
        "scenarios": scenarios,
    }

    footprint_path = next((p for p in FOOTPRINT_FILES if p.is_file()), None)
    if footprint_path is None:
        return Impact(summary=summary, buildings_available=False)

    loaded = _load_footprints(footprint_path)
    n = len(loaded)
    geoms_wgs84 = np.empty(n, dtype=object)
    geoms_wgs84[:] = loaded
    if n == 0:
        raise ImpactUnavailable(f"{footprint_path.name} has no building polygons.")

    # Centroid for map markers: a point guaranteed to sit inside the footprint.
    rep = shapely.point_on_surface(geoms_wgs84)
    lon = shapely.get_x(rep).astype(np.float64)
    lat = shapely.get_y(rep).astype(np.float64)

    to_grid = Transformer.from_crs("EPSG:4326", crs.to_string(), always_xy=True)
    geoms_grid = shapely.transform(
        geoms_wgs84, lambda c: np.column_stack(to_grid.transform(c[:, 0], c[:, 1]))
    )
    footprint_m2 = shapely.area(geoms_grid).astype(np.float64)

    burn = rasterize(
        ((g, i + 1) for i, g in enumerate(geoms_grid)),
        out_shape=out_shape,
        transform=transform,
        fill=0,
        dtype="int32",
        all_touched=True,
    ).ravel()
    covered = burn > 0
    cell_building = burn[covered] - 1
    sampled = np.zeros(n, dtype=bool)
    sampled[cell_building] = True

    affected: dict[int, tuple[np.ndarray, np.ndarray]] = {}
    for scenario, level in zip(scenarios, SURGE_LEVELS):
        cell_depth = depths[level].ravel()[covered]
        max_depth = np.zeros(n, dtype=np.float32)
        np.maximum.at(max_depth, cell_building, cell_depth)

        is_affected = max_depth > 0
        idx = np.flatnonzero(is_affected)
        band_index = np.clip(np.ceil(max_depth[idx]), 1, len(BAND_LABELS)).astype(int) - 1
        by_band = {label: int(np.count_nonzero(band_index == i)) for i, label in enumerate(BAND_LABELS)}

        scenario["buildings_affected"] = int(idx.size)
        scenario["buildings_by_band"] = by_band
        scenario["affected_footprint_m2"] = round(float(footprint_m2[idx].sum()), 1)
        affected[level] = (idx, max_depth[idx])

    summary["buildings"] = {
        "available": True,
        "source": FOOTPRINT_SOURCE_NAME,
        "total": int(n),
        # Footprints that touch no cell of the surge grid (outside the modelled area).
        "not_sampled": int(n - np.count_nonzero(sampled)),
    }
    return Impact(
        summary=summary,
        buildings_available=True,
        affected=affected,
        lon=lon,
        lat=lat,
    )


def band_label(depth_m: float) -> str:
    """The depth band a single depth in metres falls into (for map tooltips)."""
    index = int(np.clip(np.ceil(depth_m), 1, len(BAND_LABELS))) - 1
    return BAND_LABELS[index]
