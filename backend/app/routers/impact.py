"""Building exposure to storm-surge depth (see services/building_impact.py)."""
import gzip
import json

from typing import Any

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel
from fastapi.responses import Response

from app.services import building_impact

router = APIRouter(prefix="/impact", tags=["impact"])


def _load() -> building_impact.Impact:
    try:
        return building_impact.get_impact()
    except building_impact.ImpactUnavailable as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.get("/summary")
def impact_summary():
    """Flooded area per surge level, plus buildings affected and their depth
    bands when building footprints are loaded."""
    return _load().summary


@router.get("/buildings")
def affected_buildings(level: int = Query(..., ge=1, le=4, description="Surge level in metres (1-4)")):
    """Affected buildings for one surge level, as footprint outlines (simplified
    to about 1 m), with the deepest water under that building."""
    impact = _load()
    if not impact.buildings_available:
        raise HTTPException(
            status_code=404,
            detail="Building footprints haven't been uploaded yet — see UPLOAD-DATA.md.",
        )
    idx, depth = impact.affected[level]
    features = [
        {
            "type": "Feature",
            "geometry": building_impact.footprint_geometry(impact, i),
            "properties": {
                "depth_m": round(float(d), 2),
                "band": building_impact.band_label(float(d)),
            },
        }
        for i, d in zip(idx.tolist(), depth.tolist())
    ]
    # Large response (tens of MB uncompressed for the 4 m level): send it gzipped.
    body = gzip.compress(
        json.dumps({"type": "FeatureCollection", "level_m": level, "features": features},
                   separators=(",", ":")).encode("utf-8"),
        compresslevel=6,
    )
    return Response(
        content=body,
        media_type="application/geo+json",
        headers={"Content-Encoding": "gzip", "Vary": "Accept-Encoding"},
    )


class AreaRequest(BaseModel):
    geometry: dict[str, Any]  # GeoJSON geometry of the area (state, LGA, ward or drawn)


@router.post("/area")
def buildings_for_area(body: AreaRequest):
    """Affected buildings inside an area, per surge level and depth band."""
    impact = _load()
    if not impact.buildings_available:
        return {"available": False, "scenarios": []}
    return {
        "available": True,
        "scenarios": building_impact.buildings_in_area(impact, body.geometry),
    }
