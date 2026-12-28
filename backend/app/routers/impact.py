"""Building exposure to storm-surge depth (see services/building_impact.py)."""
from fastapi import APIRouter, HTTPException, Query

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
    """Affected buildings for one surge level, as points at each footprint's
    interior point, with the deepest water under that building."""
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
            "geometry": {
                "type": "Point",
                "coordinates": [round(float(impact.lon[i]), 6), round(float(impact.lat[i]), 6)],
            },
            "properties": {
                "depth_m": round(float(d), 2),
                "band": building_impact.band_label(float(d)),
            },
        }
        for i, d in zip(idx.tolist(), depth.tolist())
    ]
    return {"type": "FeatureCollection", "level_m": level, "features": features}
