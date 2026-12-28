"""Precompute building impact from the full footprint file.

Run this on your own computer, not on the server. It reads the footprint file
and the four surge rasters from backend/data, and writes one small file:

    backend/data/buildings/impact_results.json.gz

Commit that file (it is a few MB). The server reads it instead of the footprints,
so the full footprint set never needs to be uploaded to the repo or loaded by the app.

Usage (from the backend folder):

    pip install -r requirements.txt ijson
    python scripts/precompute_building_impact.py "path/to/lagos_building_footprints.geojson.gz"

The input can be .geojson or .geojson.gz. It is read in chunks, so memory stays modest.
"""
from __future__ import annotations

import sys
import time
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND))

from app.services import building_impact as bi  # noqa: E402


def main() -> int:
    if len(sys.argv) != 2:
        print(__doc__)
        return 2
    source = Path(sys.argv[1]).expanduser()
    if not source.is_file():
        print(f"Footprint file not found: {source}")
        return 1

    out = bi.BUILDINGS_DIR / "impact_results.json.gz"
    started = time.time()
    print("Reading surge rasters…")
    grid = bi.read_grid()
    base = bi.base_summary(grid)
    print(f"Processing footprints from {source.name} (this can take a while for large files)…")
    acc = bi.accumulate(bi.iter_footprints(source), grid)
    print(f"  {acc.n:,} buildings read.")
    impact = bi.finish(base, acc, source=source.name)
    bi.write_results(out, impact)

    size_mb = out.stat().st_size / 1e6
    print(f"Wrote {out.relative_to(BACKEND.parent)} ({size_mb:.1f} MB) in {time.time() - started:.0f} s.")
    for scenario in impact.summary["scenarios"]:
        print(
            f"  {scenario['label']:<12} flooded {scenario['flooded_area_km2']:>8.2f} km²   "
            f"buildings affected {scenario['buildings_affected']:>9,}"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
