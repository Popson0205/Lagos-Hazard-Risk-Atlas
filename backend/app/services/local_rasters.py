"""Rasters shipped inside the repo (backend/data/rasters/...).

A layer's `raster_url` can be a `local://` path, relative to backend/data:

    "raster_url": "local://rasters/coastal_flood/Lagos_Surge_Depth_1m.tif"

It is resolved to an absolute path here, so the same catalogue entry works
on a laptop (backend/data) and in the Docker image (the Dockerfile copies
backend/data to /app/data). TiTiler opens the file straight from disk, so
these layers need no hosting and no signing.

Plain http(s) URLs pass through untouched.

No-data values
  A layer's style.nodata (e.g. 0 m of surge water = dry land) has to be
  treated as no data, so it renders transparent and drops out of statistics.
  TiTiler's own `nodata` query parameter can't do that here: it replaces the
  file's nodata value rather than adding to it, so the file's outside-area
  fill would then paint as real data. Instead a display copy is written once
  per source file, with both values set to one nodata value, and TiTiler
  reads that copy. The copy lives in the system temp folder and is rebuilt
  whenever the source file changes.
"""
from __future__ import annotations

import os
import tempfile
import threading
from pathlib import Path

import numpy as np
import rasterio

DATA_DIR = Path(__file__).resolve().parents[2] / "data"
LOCAL_PREFIX = "local://"
DERIVED_DIR = Path(tempfile.gettempdir()) / "atlas-derived-rasters"
DERIVED_NODATA = -9999.0

_derive_lock = threading.Lock()


def _local_path(raw: str) -> Path:
    path = (DATA_DIR / raw[len(LOCAL_PREFIX):]).resolve()
    # Refuse anything that escapes backend/data (defence in depth: catalogue
    # rows are admin-controlled, but a `..` should never reach GDAL).
    if DATA_DIR.resolve() not in path.parents:
        raise ValueError(f"Raster path escapes the data folder: {raw}")
    return path


def resolve_raster(raw: str) -> str:
    """Absolute filesystem path for a `local://` raster, or `raw` unchanged."""
    if not raw.startswith(LOCAL_PREFIX):
        return raw
    return str(_local_path(raw))


def raster_file_exists(raw: str) -> bool:
    """False when a `local://` raster hasn't been uploaded to the server yet."""
    if not raw.startswith(LOCAL_PREFIX):
        return True
    return _local_path(raw).is_file()


def prepare_raster(raw: str, nodata: float | None) -> str:
    """Path TiTiler should read for this layer.

    With no `nodata`, that's the original file. With one, it's a cached
    display copy in which `nodata` (and the file's own nodata) are masked.
    Only applies to `local://` rasters; plain URLs are returned unchanged
    and the caller passes nodata to TiTiler instead.
    """
    source = resolve_raster(raw)
    if nodata is None or not raw.startswith(LOCAL_PREFIX):
        return source
    return str(_derived_copy(Path(source), float(nodata)))


def _derived_copy(source: Path, nodata: float) -> Path:
    stat = source.stat()
    stem = f"{source.stem}__nodata_{str(nodata).replace('.', 'p').replace('-', 'm')}__{stat.st_mtime_ns}_{stat.st_size}"
    target = DERIVED_DIR / f"{stem}.tif"
    if target.is_file():
        return target
    with _derive_lock:
        if target.is_file():  # another request built it while we waited
            return target
        DERIVED_DIR.mkdir(parents=True, exist_ok=True)
        tmp = target.with_suffix(f".{os.getpid()}.tmp")
        with rasterio.open(source) as src:
            band = src.read(1, masked=True)
            masked = np.ma.getmaskarray(band) | (band.data == nodata)
            out = np.where(masked, DERIVED_NODATA, band.data).astype("float32")
            profile = src.profile.copy()
            profile.update(
                dtype="float32",
                nodata=DERIVED_NODATA,
                compress="deflate",
                tiled=True,
                blockxsize=256,
                blockysize=256,
                driver="GTiff",
            )
            with rasterio.open(tmp, "w", **profile) as dst:
                dst.write(out, 1)
        os.replace(tmp, target)
    return target


def warm_surge_derived_copies(nodata: float = 0.0) -> None:
    """Create the display copies of the storm-surge rasters now, at startup.

    The copies live in the temporary folder, which is emptied when the server
    restarts. Tile URLs already open in a browser point at them, so without
    this they return 404 until the layer is reselected.
    """
    raster_dir = DATA_DIR / "rasters" / "coastal_flood"
    for path in sorted(raster_dir.glob("Lagos_Surge_Depth_*m.tif")):
        prepare_raster(f"{LOCAL_PREFIX}rasters/coastal_flood/{path.name}", nodata)
