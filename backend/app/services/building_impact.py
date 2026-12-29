"""How many buildings each storm-surge level reaches, and how deep.

The result comes from one of three places, checked in this order:

1. A precomputed results file, backend/data/buildings/impact_results.json.gz.
   Written once by scripts/precompute_building_impact.py from the full
   footprint file. This is what production uses: the server reads a small
   file and never loads the full footprint set.
2. The footprint file itself, backend/data/buildings/lagos_building_footprints.geojson
   (or .geojson.gz), if it is in the repo. Same method, computed on the
   server. Fine for small files such as test data.
3. Neither: the summary still reports flooded area per surge level, and the
   building columns are marked unavailable.

Inputs (surge rasters are always needed):

  rasters/coastal_flood/Lagos_Surge_Depth_{1,2,3,4}m.tif
      Water depth in metres for a 1, 2, 3 or 4 m surge. 30 m grid, UTM 31N.
      0 = dry, nodata outside the modelled area. The four levels are nested.

Method
  1. Footprints are reprojected to the raster grid and burned onto it. Each
     building covers every 30 m cell it touches (all_touched=True), so small
     buildings are never lost between cells.
  2. A building's depth for a surge level is the deepest cell it touches in
     that level's raster (0 when it touches only dry cells).
  3. "Affected" means depth > 0. Depth bands are whole metres, 0-1, 1-2, 2-3
     and 3-4 m, the same bands as the coastal flood hazard raster.

A building is counted if ANY of its cells is wet, so the building count is a
slight over-estimate at the edge of a flood. Flooded area is the exact cell count.

Footprints are processed in chunks, so memory stays bounded however large the file is.
"""
from __future__ import annotations

import base64
import gzip
import io
import json
import os
import threading
from array import array
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable, Iterator

import numpy as np
import rasterio
import shapely
from pyproj import Transformer
from rasterio.features import geometry_mask
from rasterio.transform import Affine
from shapely.geometry import shape

from app.services.local_rasters import DATA_DIR

RASTER_DIR = DATA_DIR / "rasters" / "coastal_flood"
BUILDINGS_DIR = DATA_DIR / "buildings"
RESULTS_FILES = (BUILDINGS_DIR / "impact_results.json.gz", BUILDINGS_DIR / "impact_results.json")
FOOTPRINT_FILES = (
    BUILDINGS_DIR / "lagos_building_footprints.geojson",
    BUILDINGS_DIR / "lagos_building_footprints.geojson.gz",
)
SURGE_LEVELS = (1, 2, 3, 4)
BAND_LABELS = ("0–1 m", "1–2 m", "2–3 m", "3–4 m")  # index i holds depths in (i, i+1]
RESULTS_FORMAT = 3
ACCEPTED_RESULTS_FORMATS = (2, 3)
# Footprint outlines are stored as integers in units of 1e-5 degrees (about 1 m).
COORD_SCALE = 100_000
SIMPLIFY_DEG = 0.00001
CHUNK_SIZE = 50_000


class ImpactUnavailable(Exception):
    """The surge rasters aren't on the server, or the inputs can't be combined."""


class Outlines:
    """Outlines of the kept buildings, stored as one flat int32 array plus
    offsets. Far lighter in memory than a list of lists of Python ints."""

    def __init__(self, flat: np.ndarray, offsets: np.ndarray) -> None:
        self.flat = flat  # int32, all coordinates in COORD_SCALE units
        self.offsets = offsets  # int64, length n + 1

    def __len__(self) -> int:
        return len(self.offsets) - 1

    def get(self, i: int) -> np.ndarray:
        return self.flat[self.offsets[i]:self.offsets[i + 1]]

    @classmethod
    def from_iter(cls, sequences: Iterable[list[int]]) -> "Outlines":
        flat = array("i")
        offsets = array("q", [0])
        for seq in sequences:
            flat.extend(seq)
            offsets.append(len(flat))
        return cls(
            np.frombuffer(flat, dtype=np.int32).copy(),
            np.frombuffer(offsets, dtype=np.int64).copy(),
        )

    @classmethod
    def empty(cls, n: int) -> "Outlines":
        return cls(np.zeros(0, dtype=np.int32), np.zeros(n + 1, dtype=np.int64))


@dataclass
class Impact:
    summary: dict[str, Any]
    buildings_available: bool
    # Per surge level: indices into lon/lat of the affected buildings, and their depth.
    affected: dict[int, tuple[np.ndarray, np.ndarray]] = field(default_factory=dict)
    lon: np.ndarray | None = None
    lat: np.ndarray | None = None
    # Simplified outline of each affected building, as flat integer coordinates
    # (x0, y0, x1, y1, ...) in COORD_SCALE units. Aligned with lon/lat.
    geoms: Outlines | None = None
    # Gzipped GeoJSON per surge level, built on first request.
    gz_cache: dict[int, bytes] = field(default_factory=dict)


@dataclass
class Grid:
    depths: dict[int, np.ndarray]
    crs: Any
    transform: Any
    shape: tuple[int, int]
    cell_area_m2: float
    modelled_mask: np.ndarray


@dataclass
class Accumulated:
    n: int
    lon: np.ndarray
    lat: np.ndarray
    area: np.ndarray
    sampled: np.ndarray
    depth: dict[int, np.ndarray]
    geom: np.ndarray  # outlines of the buildings wet at any level, in keep order


_lock = threading.Lock()
_cached: Impact | None = None
_cached_signature: tuple | None = None


def _first_existing(paths: Iterable[Path]) -> Path | None:
    return next((p for p in paths if p.is_file()), None)


def _file_signature(path: Path) -> tuple:
    if not path.is_file():
        return (str(path), None)
    stat = path.stat()
    return (str(path), stat.st_mtime_ns, stat.st_size)


def _signature() -> tuple:
    rasters = tuple(_file_signature(RASTER_DIR / f"Lagos_Surge_Depth_{m}m.tif") for m in SURGE_LEVELS)
    return rasters + tuple(_file_signature(p) for p in RESULTS_FILES + FOOTPRINT_FILES)


def get_impact() -> Impact:
    """The cached impact result, reloaded if any input file has changed."""
    global _cached, _cached_signature
    signature = _signature()
    with _lock:
        if _cached is not None and _cached_signature == signature:
            return _cached
        _cached = _load()
        _cached_signature = signature
        return _cached


def _load() -> Impact:
    results = _first_existing(RESULTS_FILES)
    if results is not None:
        return read_results(results)
    grid = read_grid()
    base = base_summary(grid)
    footprints = _first_existing(FOOTPRINT_FILES)
    if footprints is None:
        return Impact(summary=base, buildings_available=False)
    acc = accumulate(iter_footprints(footprints), grid)
    return finish(base, acc, source=footprints.name)


# --- surge rasters ----------------------------------------------------------

def read_grid() -> Grid:
    depths: dict[int, np.ndarray] = {}
    modelled: np.ndarray | None = None
    grid_def: tuple | None = None
    cell_area_m2 = 0.0
    for level in SURGE_LEVELS:
        path = RASTER_DIR / f"Lagos_Surge_Depth_{level}m.tif"
        if not path.is_file():
            raise ImpactUnavailable(f"The {level} m surge raster hasn't been uploaded yet ({path.name}).")
        with rasterio.open(path) as src:
            this = (src.crs, src.transform, src.width, src.height)
            if grid_def is None:
                grid_def = this
                cell_area_m2 = abs(src.transform.a * src.transform.e)
            elif this != grid_def:
                raise ImpactUnavailable("The surge rasters must share the same grid, CRS and extent.")
            band = src.read(1, masked=True)
            masked = np.ma.getmaskarray(band)
            depths[level] = np.where(masked, 0.0, band.filled(0.0)).astype(np.float32)
            valid = ~masked
            modelled = valid if modelled is None else (modelled | valid)
    assert grid_def is not None and modelled is not None
    crs, transform, width, height = grid_def
    return Grid(
        depths=depths,
        crs=crs,
        transform=transform,
        shape=(height, width),
        cell_area_m2=cell_area_m2,
        modelled_mask=modelled,
    )


def base_summary(grid: Grid) -> dict[str, Any]:
    """Everything that doesn't need the buildings: flooded area per surge level."""
    cell_km2 = grid.cell_area_m2 / 1e6
    scenarios = []
    for level in SURGE_LEVELS:
        flooded = int(np.count_nonzero(grid.depths[level] > 0))
        scenarios.append(
            {
                "id": f"surge_{level}m",
                "level_m": level,
                "label": f"{level} m surge",
                "flooded_area_km2": round(flooded * cell_km2, 2),
                "buildings_affected": None,
                "buildings_by_band": None,
                "affected_footprint_m2": None,
            }
        )
    return {
        "model": {
            "cell_size_m": round(float(grid.cell_area_m2) ** 0.5, 1),
            "crs": grid.crs.to_string() if grid.crs else None,
            "modelled_area_km2": round(int(np.count_nonzero(grid.modelled_mask)) * cell_km2, 2),
        },
        "bands": list(BAND_LABELS),
        "buildings": {"available": False, "source": None, "total": None, "not_sampled": None},
        "scenarios": scenarios,
    }


# --- footprints -------------------------------------------------------------

def iter_footprints(path: Path) -> Iterator[dict[str, Any]]:
    """Yield GeoJSON features one at a time. Streams with ijson when it is installed."""
    opener = gzip.open if path.suffix == ".gz" else open
    try:
        import ijson  # streaming parser; keeps memory flat for very large files
    except ImportError:
        ijson = None
    with opener(path, "rb") as fh:
        if ijson is not None:
            yield from ijson.items(fh, "features.item", use_float=True)
        else:
            data = json.load(fh)
            yield from data["features"]


def accumulate(features: Iterable[dict[str, Any]], grid: Grid, chunk_size: int = CHUNK_SIZE) -> Accumulated:
    to_grid = Transformer.from_crs("EPSG:4326", grid.crs.to_string(), always_xy=True)

    def project(coords: np.ndarray) -> np.ndarray:
        return np.column_stack(to_grid.transform(coords[:, 0], coords[:, 1]))

    parts: dict[str, list] = {"lon": [], "lat": [], "area": [], "sampled": [], "geom": []}
    for level in SURGE_LEVELS:
        parts[str(level)] = []
    total = 0

    height, width = grid.shape
    inverse = ~grid.transform

    def process(batch: list) -> None:
        nonlocal total
        m = len(batch)
        wgs = np.empty(m, dtype=object)
        wgs[:] = batch
        rep = shapely.point_on_surface(wgs)  # a point guaranteed to sit inside each footprint
        grid_geoms = shapely.transform(wgs, project)
        area = shapely.area(grid_geoms)
        sampled = np.zeros(m, dtype=bool)
        max_depth = {level: np.zeros(m, dtype=np.float32) for level in SURGE_LEVELS}
        # Each building is tested on its own, so buildings that share a 30 m cell
        # don't overwrite each other (a burned-raster approach would drop them).
        for i, geom in enumerate(grid_geoms):
            minx, miny, maxx, maxy = geom.bounds
            col_a, row_a = inverse * (minx, maxy)
            col_b, row_b = inverse * (maxx, miny)
            c0, c1 = max(int(np.floor(col_a)), 0), min(int(np.ceil(col_b)), width)
            r0, r1 = max(int(np.floor(row_a)), 0), min(int(np.ceil(row_b)), height)
            if c1 <= c0 or r1 <= r0:
                continue  # entirely outside the modelled grid
            window_transform = grid.transform * Affine.translation(c0, r0)
            mask = geometry_mask(
                [geom], out_shape=(r1 - r0, c1 - c0), transform=window_transform,
                invert=True, all_touched=True,
            )
            if not mask.any():
                continue
            sampled[i] = True
            for level in SURGE_LEVELS:
                max_depth[level][i] = grid.depths[level][r0:r1, c0:c1][mask].max()
        wet_any = np.zeros(m, dtype=bool)
        for level in SURGE_LEVELS:
            wet_any |= max_depth[level] > 0
        parts["geom"].append(shapely.simplify(wgs[wet_any], SIMPLIFY_DEG, preserve_topology=True))
        parts["lon"].append(shapely.get_x(rep).astype(np.float64))
        parts["lat"].append(shapely.get_y(rep).astype(np.float64))
        parts["area"].append(area.astype(np.float64))
        parts["sampled"].append(sampled)
        for level in SURGE_LEVELS:
            parts[str(level)].append(max_depth[level])
        total += m

    batch: list = []
    for feature in features:
        geometry = (feature or {}).get("geometry")
        if not geometry or geometry.get("type") not in ("Polygon", "MultiPolygon"):
            continue
        geom = shape(geometry)
        if geom.is_empty:
            continue
        batch.append(geom)
        if len(batch) >= chunk_size:
            process(batch)
            batch = []
    if batch:
        process(batch)
    if total == 0:
        raise ImpactUnavailable("The footprint file contains no building polygons.")

    def cat(key: str) -> np.ndarray:
        return np.concatenate(parts[key])

    return Accumulated(
        n=total,
        lon=cat("lon"),
        lat=cat("lat"),
        area=cat("area"),
        sampled=cat("sampled"),
        depth={level: cat(str(level)) for level in SURGE_LEVELS},
        geom=cat("geom"),
    )


def finish(base: dict[str, Any], acc: Accumulated, source: str) -> Impact:
    summary = base
    for scenario in summary["scenarios"]:
        level = scenario["level_m"]
        depth = acc.depth[level]
        idx = np.flatnonzero(depth > 0)
        band = np.clip(np.ceil(depth[idx]), 1, len(BAND_LABELS)).astype(int) - 1
        scenario["buildings_affected"] = int(idx.size)
        scenario["buildings_by_band"] = {
            label: int(np.count_nonzero(band == i)) for i, label in enumerate(BAND_LABELS)
        }
        scenario["affected_footprint_m2"] = round(float(acc.area[idx].sum()), 1)
    summary["buildings"] = {
        "available": True,
        "source": source,
        "total": int(acc.n),
        # Footprints that touch no cell of the surge grid (outside the modelled area).
        "not_sampled": int(acc.n - np.count_nonzero(acc.sampled)),
    }

    any_wet = np.zeros(acc.n, dtype=bool)
    for level in SURGE_LEVELS:
        any_wet |= acc.depth[level] > 0
    keep = np.flatnonzero(any_wet)
    affected: dict[int, tuple[np.ndarray, np.ndarray]] = {}
    for level in SURGE_LEVELS:
        depth = acc.depth[level][keep]
        idx = np.flatnonzero(depth > 0)
        affected[level] = (idx, depth[idx])
    return Impact(
        summary=summary,
        buildings_available=True,
        affected=affected,
        lon=acc.lon[keep],
        lat=acc.lat[keep],
        geoms=Outlines.from_iter(_outline_ints(g) for g in acc.geom),
    )


def _outline_ints(geom) -> list[int]:
    """The outline of one building as flat integer coordinates. A multipart
    footprint keeps its largest part; holes are dropped."""
    if geom is None or geom.is_empty:
        return []
    if geom.geom_type == "MultiPolygon":
        geom = max(geom.geoms, key=lambda part: part.area)
    if geom.geom_type != "Polygon":
        return []
    ring = np.asarray(geom.exterior.coords)[:-1]  # drop the repeated closing point
    return np.round(ring * COORD_SCALE).astype(np.int64).ravel().tolist()


def footprint_geometry(impact: Impact, i: int) -> dict[str, Any]:
    """GeoJSON geometry for affected building i: its outline, or a point if the
    outline could not be kept."""
    flat = _outlines(impact).get(i)
    if len(flat) >= 6:
        ring = (flat.astype(np.float64).reshape(-1, 2) / COORD_SCALE).tolist()
        ring.append(ring[0])
        return {"type": "Polygon", "coordinates": [ring]}
    return {
        "type": "Point",
        "coordinates": [round(float(impact.lon[i]), 6), round(float(impact.lat[i]), 6)],
    }


# --- precomputed results ----------------------------------------------------

def _outlines(impact: Impact) -> Outlines:
    return impact.geoms if impact.geoms is not None else Outlines.empty(len(impact.lon))


def _b64(values: np.ndarray, dtype: str) -> str:
    return base64.b64encode(values.astype(dtype).tobytes()).decode("ascii")


def write_results(path: Path, impact: Impact) -> None:
    """Write the affected buildings and summary as one small gzipped JSON file."""
    n = len(impact.lon)
    depth_payload: dict[str, list[float]] = {}
    for level in SURGE_LEVELS:
        dense = np.zeros(n, dtype=np.float64)
        idx, values = impact.affected[level]
        dense[idx] = values
        rounded = np.round(dense, 3)
        # Keep genuinely wet cells wet after rounding, so affected counts don't change.
        rounded = np.where((dense > 0) & (rounded <= 0), 0.001, rounded)
        depth_payload[str(level)] = rounded.tolist()
    payload = {
        "format": RESULTS_FORMAT,
        "summary": impact.summary,
        "lon": np.round(impact.lon, 6).tolist(),
        "lat": np.round(impact.lat, 6).tolist(),
        "geom_flat": _b64(_outlines(impact).flat, "<i4"),
        "geom_offsets": _b64(_outlines(impact).offsets, "<i4"),
        "depth": depth_payload,
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    with gzip.open(tmp, "wt", encoding="utf-8") as fh:
        json.dump(payload, fh, separators=(",", ":"))
    os.replace(tmp, path)


def read_results(path: Path) -> Impact:
    opener = gzip.open if path.suffix == ".gz" else open
    with opener(path, "rt", encoding="utf-8") as fh:
        payload = json.load(fh)
    if payload.get("format") not in ACCEPTED_RESULTS_FORMATS:
        raise ImpactUnavailable(f"{path.name} was made by a different version of the precompute script.")
    lon = np.asarray(payload["lon"], dtype=np.float64)
    lat = np.asarray(payload["lat"], dtype=np.float64)
    if "geom_flat" in payload:  # format 3: compact base64 arrays
        flat = np.frombuffer(base64.b64decode(payload["geom_flat"]), dtype="<i4").copy()
        offsets = np.frombuffer(base64.b64decode(payload["geom_offsets"]), dtype="<i4").astype(np.int64)
        geoms = Outlines(flat, offsets)
    else:  # format 2: a list of coordinate lists
        geoms = Outlines.from_iter(payload.get("geom") or [[]] * len(lon))
    summary = payload["summary"]
    affected: dict[int, tuple[np.ndarray, np.ndarray]] = {}
    for level in SURGE_LEVELS:
        depth = np.asarray(payload["depth"][str(level)], dtype=np.float32)
        idx = np.flatnonzero(depth > 0)
        affected[level] = (idx, depth[idx])
    return Impact(
        summary=summary,
        buildings_available=True,
        affected=affected,
        lon=lon,
        lat=lat,
        geoms=geoms,
    )


def level_geojson_gz(impact: Impact, level: int) -> bytes:
    """Affected buildings for one surge level as gzipped GeoJSON. Built once per
    level and kept, so repeat requests don't rebuild 40 MB of JSON."""
    cached = impact.gz_cache.get(level)
    if cached is not None:
        return cached
    idx, depth = impact.affected[level]
    # Stream each feature into the gzip writer, so the full JSON text is never
    # held in memory at once.
    buf = io.BytesIO()
    with gzip.GzipFile(fileobj=buf, mode="wb", compresslevel=6) as gz:
        gz.write(('{"type":"FeatureCollection","level_m":%d,"features":[' % level).encode("utf-8"))
        for n, (i, d) in enumerate(zip(idx.tolist(), depth.tolist())):
            feature = {
                "type": "Feature",
                "geometry": footprint_geometry(impact, i),
                "properties": {"depth_m": round(float(d), 2), "band": band_label(float(d))},
            }
            gz.write(((b"," if n else b"") + json.dumps(feature, separators=(",", ":")).encode("utf-8")))
        gz.write(b"]}")
    gz_bytes = buf.getvalue()
    impact.gz_cache[level] = gz_bytes
    return gz_bytes


def buildings_in_area(impact: Impact, geometry: dict[str, Any]) -> list[dict[str, Any]]:
    """Affected buildings inside an area (GeoJSON geometry), per surge level.
    A building counts when its interior point lies inside the area."""
    area = shape(geometry)
    scenarios: list[dict[str, Any]] = []
    for level in SURGE_LEVELS:
        idx, depth = impact.affected[level]
        inside = shapely.contains_xy(area, impact.lon[idx], impact.lat[idx])
        d = depth[inside]
        band = np.clip(np.ceil(d), 1, len(BAND_LABELS)).astype(int) - 1
        scenarios.append({
            "level_m": level,
            "label": f"{level} m surge",
            "buildings_affected": int(d.size),
            "buildings_by_band": {
                label: int(np.count_nonzero(band == i)) for i, label in enumerate(BAND_LABELS)
            },
        })
    return scenarios

def band_label(depth_m: float) -> str:
    """The depth band a single depth in metres falls into (for map tooltips)."""
    index = int(np.clip(np.ceil(depth_m), 1, len(BAND_LABELS))) - 1
    return BAND_LABELS[index]
