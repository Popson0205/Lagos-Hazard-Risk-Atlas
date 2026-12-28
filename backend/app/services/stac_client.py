"""
Open satellite imagery via STAC.

This is the pipeline referenced in the architecture doc's data-sources layer:
it searches Earth Search's open STAC catalogue (AWS Open Data, run by
Element 84 — https://earth-search.aws.element84.com/v1) for candidate
imagery (Sentinel-2 L2A, Landsat Collection 2, Copernicus DEM, etc.) over the
Lagos State AOI, and hands the resulting (already-public, no signing needed)
asset URLs straight to TiTiler for on-the-fly COG tiling — no need to
download/store imagery for a first pass.

Previously used Microsoft's Planetary Computer, which needs every asset URL
signed with a short-lived SAS token; switched to Earth Search after a
transient TLS certificate error there, and because Earth Search's public
S3-hosted COGs need no signing at all — one less thing to go wrong. Same
collection ids (landsat-c2-l2, sentinel-2-l2a) but Sentinel-2 asset names
differ between the two (Earth Search uses common names — "green", "nir",
"red" — not Planetary Computer's "B03"/"B08"/"B04"); see
data/catalogue/hazard_layers.json for the recipes that depend on this.

Typical hazard <-> collection mapping (adjust as your methodology firms up):
  - Extreme heat / UHI        -> landsat-c2-l2 (thermal bands) [live STAC recipe]
  - Coastal flooding          -> sentinel-2-l2a (NDWI) [live STAC recipe]
  - Riverine flooding         -> JRC Global Surface Water "seasonality" tiles
                                 (pre-rendered, not STAC at all)
  - Drought / water stress    -> sentinel-2-l2a (NDVI) [live STAC recipe]
  - Coastal erosion           -> OSM coastline (vector) + JRC "change" tiles
                                 (pre-rendered, not STAC at all)
  - Landslides                -> cop-dem-glo-30 elevation, mosaicked OFFLINE
                                 (backend/scripts/build_dem_derived_layers.py)
                                 and served as a hosted COG — not a live STAC
                                 recipe, since DEM items are 1°x1° tiles, too
                                 small for one item to cover Lagos
  - Pluvial flooding          -> same cop-dem-glo-30 mosaic, offline local-
                                 relief derivative (same script)
  - Land subsidence           -> sentinel-1-grd time series — not built yet,
                                 needs a genuine InSAR pipeline
  - Compound flooding         -> not built yet; by definition needs at least
                                 two of the flooding themes above combined
"""
from __future__ import annotations

import re
import threading
import time
from datetime import date, datetime, timedelta
from urllib.parse import quote, urlencode
import json

from pystac_client import Client

from app.config import get_settings
from app.services.local_rasters import LOCAL_PREFIX, prepare_raster, resolve_raster

settings = get_settings()

_catalog: Client | None = None
_pc_catalog: Client | None = None

# Collections served from Microsoft's Planetary Computer instead of Earth
# Search. Same collection id and asset names ("lwir11" etc.) as before — only
# the catalogue and URL signing differ. Everything else stays on Earth Search.
PLANETARY_COMPUTER_COLLECTIONS = frozenset({"landsat-c2-l2"})

# planetary_computer.sign() keeps its own token cache but isn't built for a
# burst of identical first-time token requests; one lock makes the first
# request fetch the token and the rest reuse it.
_sign_lock = threading.Lock()

# Short-lived cache for find_best_scene()'s own search — searching Earth
# Search's catalogue (list + sort candidate items) is the single slowest
# step in resolving a "live" layer, and the same (collection, bbox,
# lookback_days, max_cloud_cover, day) combination gets asked repeatedly in
# quick succession: once when a hazard theme's layer is first displayed on
# the map, and (absent an explicit scene_id) again moments later when the
# user clicks "Run analysis" against it. A short TTL just collapses that
# immediate duplicate work; it's well under how often the underlying "most
# recent scene" can actually change.
_SCENE_CACHE_TTL_SECONDS = 300
_scene_cache: dict[tuple, tuple[float, object]] = {}
_item_locks: dict[tuple, threading.Lock] = {}
_item_locks_guard = threading.Lock()


def _cached_or_call(key: tuple, fn):
    now = time.monotonic()
    cached = _scene_cache.get(key)
    if cached is not None and now - cached[0] < _SCENE_CACHE_TTL_SECONDS:
        return cached[1]
    result = fn()
    _scene_cache[key] = (now, result)
    return result

# Lagos State roughly spans 2.7-4.3E, 6.35-6.7N (matches frontend/src/map/mapInit.ts).
LAGOS_BBOX: list[float] = [2.7, 6.35, 4.3, 6.7]


def get_catalog(collection: str | None = None) -> Client:
    """The STAC client for a collection: Planetary Computer for Landsat,
    Earth Search for everything else (including collection=None)."""
    global _catalog, _pc_catalog
    if collection in PLANETARY_COMPUTER_COLLECTIONS:
        if _pc_catalog is None:
            # No `modifier`: items are cached for a long time, but PC's SAS
            # tokens expire within the hour, so signing happens at read time
            # (signed_item) rather than when the item is fetched.
            _pc_catalog = Client.open(settings.planetary_computer_stac_url)
        return _pc_catalog
    if _catalog is None:
        # No `modifier` needed — Earth Search's assets are public S3 COGs,
        # unlike Planetary Computer's short-lived SAS-token-signed URLs.
        _catalog = Client.open(settings.stac_api_url)
    return _catalog


def signed_item(item):
    """A copy of the item that is safe to read assets from right now.

    Earth Search items need nothing. Planetary Computer items get their asset
    hrefs signed with a short-lived SAS token (planetary_computer caches the
    token per storage container and refreshes it before expiry, so after the
    first call this is cheap). Always signs a *copy*: the cached item stays
    unsigned, so a token that expires can never get baked into the cache.
    """
    if item.collection_id not in PLANETARY_COMPUTER_COLLECTIONS:
        return item
    import planetary_computer

    with _sign_lock:
        return planetary_computer.sign(item)


def search_scenes(
    collection: str,
    bbox: list[float],
    start: date,
    end: date,
    max_cloud_cover: int | None = 20,
    limit: int = 20,
) -> list[dict]:
    """Search a Planetary Computer collection over the given bbox/date range.

    bbox: [min_lon, min_lat, max_lon, max_lat] — for Lagos State, roughly
          [2.7, 6.35, 4.3, 6.7]
    Returns a list of lightweight dicts: id, datetime, cloud_cover, assets
    (asset key -> already-signed href), ready to feed to TiTiler or a
    processing job.
    """
    catalog = get_catalog(collection)
    query = {}
    if max_cloud_cover is not None and collection in {"sentinel-2-l2a", "landsat-c2-l2"}:
        query["eo:cloud_cover"] = {"lt": max_cloud_cover}

    search = catalog.search(
        collections=[collection],
        bbox=bbox,
        datetime=f"{start.isoformat()}/{end.isoformat()}",
        query=query or None,
        limit=limit,
    )

    results = []
    for item in search.items():
        results.append(
            {
                "id": item.id,
                "datetime": str(item.datetime),
                "cloud_cover": item.properties.get("eo:cloud_cover"),
                "assets": {k: a.href for k, a in item.assets.items()},
            }
        )
    return results


def _tiler_source(raw: str, nodata: float | None) -> tuple[str, float | None]:
    """What to hand TiTiler for a stored raster: (url_or_path, nodata_param).

    Local rasters with a nodata value get a display copy instead of a query
    parameter (see services/local_rasters.py), so no parameter is returned.
    """
    if raw.startswith(LOCAL_PREFIX):
        return prepare_raster(raw, nodata), None
    return raw, nodata


def titiler_tile_url(
    cog_url: str,
    colormap_name: str | None = None,
    rescale: str | None = None,
    nodata: float | None = None,
    colormap: dict | None = None,
) -> str:
    """Build a TiTiler tile URL template for a given (already-signed) COG URL.

    WebMercatorQuad is the standard tile grid Leaflet itself uses — this
    {tileMatrixSetId} path segment is required by TiTiler's router (as of
    v0.19, the old default-less `/cog/tiles/{z}/{x}/{y}` route was removed
    entirely). Its absence here is exactly why every raster_url-backed
    layer's tiles 404'd while the layer metadata request itself worked
    fine — the same bug already fixed for stac_tile_url below, just never
    applied to this sibling function for stored COGs."""
    source, nodata_param = _tiler_source(cog_url, nodata)
    base = f"{settings.titiler_mount_path}/cog/tiles/WebMercatorQuad/{{z}}/{{x}}/{{y}}.png?url={source}"
    if colormap_name:
        base += f"&colormap_name={colormap_name}"
    if rescale:
        base += f"&rescale={rescale}"
    if nodata_param is not None:
        # Plain URLs only: treat this value as "no data" so it renders
        # transparent (local rasters get the same effect via a display copy).
        base += f"&nodata={nodata_param}"
    if colormap is not None:
        # Discrete colour table, e.g. {"1": [r, g, b, a], ...} for class rasters.
        # Passed as JSON (TiTiler accepts it in place of colormap_name).
        base += "&colormap=" + quote(json.dumps(colormap, separators=(",", ":")), safe="")
    return base


def search_imagery(
    bbox: list[float] | None,
    collections: list[str],
    datetime_range: str | None = None,
    max_cloud_cover: float | None = 20.0,
    limit: int = 7,
    require_full_cover: bool = False,
) -> list:
    """Search one or more Planetary Computer collections for the raw imagery
    browser (GET /api/v1/imagery/search) — distinct from find_best_scene,
    which picks a single scene for a hazard recipe.

    Returns the `limit` best scenes: lowest cloud cover first (newest first
    among ties). With `require_full_cover`, only scenes whose footprint
    actually covers the whole `bbox` are kept — a plain STAC bbox search
    returns anything that merely *touches* it, and a scene covering just a
    corner of the study area gives empty/partial statistics. Because that
    filter runs after the search, a larger candidate pool is fetched first
    so there are still `limit` scenes left once it's applied."""
    query = {}
    if max_cloud_cover is not None and any(
        c in {"sentinel-2-l2a", "landsat-c2-l2"} for c in collections
    ):
        query["eo:cloud_cover"] = {"lt": max_cloud_cover}

    # Collections can live in different catalogues (Landsat is on Planetary
    # Computer, the rest on Earth Search): one search per catalogue, merged.
    by_catalog: dict[bool, list[str]] = {}
    for c in collections:
        by_catalog.setdefault(c in PLANETARY_COMPUTER_COLLECTIONS, []).append(c)

    items: list = []
    for is_pc, cols in by_catalog.items():
        search = get_catalog(cols[0] if is_pc else None).search(
            collections=cols,
            bbox=bbox or LAGOS_BBOX,
            datetime=datetime_range,
            query=query or None,
            limit=_CANDIDATE_POOL,
            max_items=_CANDIDATE_POOL,
            sortby=[{"field": "properties.eo:cloud_cover", "direction": "asc"}],
        )
        items.extend(search.items())

    if require_full_cover and bbox:
        items = [it for it in items if _covers_bbox(it, bbox)]

    items.sort(
        key=lambda it: (
            it.properties.get("eo:cloud_cover", 100),
            -(it.datetime.timestamp() if it.datetime else 0),
        )
    )
    return items[:limit]


# How many least-cloudy candidates to pull before the coverage filter and the
# final top-N cut. Generous because many candidates can be neighbouring tiles
# that only clip the study area.
_CANDIDATE_POOL = 150


def _covers_bbox(item, bbox: list[float], min_fraction: float = 0.995) -> bool:
    """True if the scene footprint covers (essentially all of) the bbox. The
    small tolerance absorbs footprint-edge rounding for areas that sit right
    at a scene edge."""
    from shapely.geometry import box, shape

    if not item.geometry:
        return False
    target = box(*bbox)
    if target.area == 0:
        return shape(item.geometry).intersects(target)
    return shape(item.geometry).intersection(target).area / target.area >= min_fraction


def item_to_dict(item) -> dict:
    """Flatten a signed pystac.Item down to the fields STACItemOut expects."""
    return {
        "id": item.id,
        "collection": item.collection_id,
        "datetime": str(item.datetime) if item.datetime else None,
        "cloud_cover": item.properties.get("eo:cloud_cover"),
        "assets": {k: a.href for k, a in item.assets.items()},
    }


def get_signed_asset_url(collection: str, item_id: str, asset: str) -> str:
    """An asset's href — Earth Search's are already public S3 URLs, no
    signing needed (unlike Planetary Computer's short-lived SAS tokens,
    which is why this used to be a just-in-time signing step; name kept for
    compatibility with callers)."""
    item = get_item_by_id(collection, item_id)
    if asset not in item.assets:
        raise KeyError(
            f"Asset '{asset}' not found on item '{item_id}' "
            f"(available: {sorted(item.assets)})"
        )
    return signed_item(item).assets[asset].href


class NoScenesFoundError(RuntimeError):
    """Raised when no STAC item satisfies a hazard recipe's search criteria."""


def get_item_by_id(collection: str, item_id: str):
    """Fetch one STAC item by id. A pinned/resolved scene_id never refers to
    a different item, so this is cached indefinitely (no TTL) per
    (collection, item_id) — unlike find_best_scene above, there's no "most
    recent" freshness to expire."""
    cache_key = ("get_item_by_id", collection, item_id)
    cached = _scene_cache.get(cache_key)
    if cached is not None:
        return cached[1]

    # Single-flight: with TiTiler embedded, a burst of tile requests can all
    # miss at once (the item was primed in a *different* uvicorn worker's
    # cache). Without this lock each of them would hit the STAC API for the
    # same item; with it, one fetches and the rest reuse the result.
    with _item_locks_guard:
        lock = _item_locks.setdefault(cache_key, threading.Lock())
    with lock:
        cached = _scene_cache.get(cache_key)
        if cached is not None:
            return cached[1]
        catalog = get_catalog(collection)
        item = catalog.get_collection(collection).get_item(item_id)
        if item is None:
            raise NoScenesFoundError(f"Item '{item_id}' not found in collection '{collection}'")
        _scene_cache[cache_key] = (time.monotonic(), item)
        return item


def find_best_scene_with_fallback(
    collection: str,
    bbox: list[float] | None = None,
    lookback_days: int = 90,
    max_cloud_cover: int | None = 20,
    anchor_date: date | None = None,
) -> tuple["object", bool]:
    """find_best_scene, but if the configured window/cloud-cover threshold
    turns up nothing, automatically retries with a much wider window and no
    cloud filter before giving up. This matters specifically for Lagos:
    it's coastal and monsoon-influenced, so a strict 60-90 day / 20%
    cloud-cover search genuinely has no hits a lot of the time — that's not
    a rare unlucky window, it's the normal state for parts of the year, so
    failing hard there isn't useful.

    Returns (item, relaxed) — relaxed is True if the fallback search is what
    actually found something, so callers can tell the user the result isn't
    from as clean a scene as usual.
    """
    try:
        return find_best_scene(collection, bbox, lookback_days, max_cloud_cover, anchor_date), False
    except NoScenesFoundError:
        pass
    # Retry: 4x the window, no cloud-cover filter at all — take whatever's
    # least cloudy in that wider range rather than nothing.
    return find_best_scene(collection, bbox, lookback_days * 4, None, anchor_date), True


def find_best_scene(
    collection: str,
    bbox: list[float] | None = None,
    lookback_days: int = 90,
    max_cloud_cover: int | None = 20,
    anchor_date: date | None = None,
):
    """Find the least-cloudy scene over the AOI in the lookback_days window
    ending at anchor_date (defaults to today) — this is what backs each
    'live' hazard layer: instead of a pre-baked COG, we pick a Planetary
    Computer item each time a layer is resolved (see
    app/services/hazard_recipes.py and routers/layers.py).

    Passing anchor_date lets the caller ask "what did this look like around
    <some past date>" instead of always "what does this look like right
    now" — the historical-date picker in the frontend uses this to search
    any past window rather than only ever the most recent one.

    Returns the signed pystac.Item, or raises NoScenesFoundError if nothing
    in the lookback window meets the cloud-cover threshold (common for
    Lagos's cloudy season, or for a window before satellite coverage began —
    widen lookback_days or relax max_cloud_cover for those months).
    """
    end = anchor_date or datetime.utcnow().date()
    start = end - timedelta(days=lookback_days)

    cache_key = (
        "find_best_scene",
        collection,
        tuple(bbox) if bbox else None,
        lookback_days,
        max_cloud_cover,
        end.isoformat(),
    )

    def _search():
        catalog = get_catalog(collection)
        query = {}
        if max_cloud_cover is not None and collection in {"sentinel-2-l2a", "landsat-c2-l2"}:
            query["eo:cloud_cover"] = {"lt": max_cloud_cover}

        search = catalog.search(
            collections=[collection],
            bbox=bbox or LAGOS_BBOX,
            datetime=f"{start.isoformat()}/{end.isoformat()}",
            query=query or None,
            limit=50,
        )
        items = list(search.items())
        if not items:
            window_desc = f"{start.isoformat()} to {end.isoformat()}"
            raise NoScenesFoundError(
                f"No '{collection}' scenes over Lagos between {window_desc} "
                f"under {max_cloud_cover}% cloud cover"
            )

        def cloud_cover(item):
            return item.properties.get("eo:cloud_cover", 100)

        items.sort(key=cloud_cover)
        best = items[0]
        # Prime get_item_by_id's cache: the embedded TiTiler resolves the
        # scene by (collection, id) for every tile, and without this the
        # first burst of tiles would all miss and each re-fetch the item from
        # the STAC API.
        _scene_cache[("get_item_by_id", collection, best.id)] = (time.monotonic(), best)
        return best

    return _cached_or_call(cache_key, _search)


_POSITIONAL_BAND = re.compile(r"\bb(\d+)\b", re.IGNORECASE)


def _titiler_expression(expression: str | None, assets: list[str]) -> str | None:
    """Translate a recipe's positional expression to the form TiTiler expects.

    Recipes (data/catalogue/hazard_layers.json, and the rows already in the
    database) write expressions with positional b1/b2/... references matching
    the order of `assets` — e.g. assets ["green","nir"] with
    "(b1-b2)/(b1+b2)". TiTiler >= 1.0 (rio-tiler >= 7) no longer reads those:
    it wants each band named by asset, "<asset>_b1" (first band of that
    asset). Translating here, at the one place URLs are built, keeps every
    stored recipe valid as-is — no SQL fix needed.
    """
    if not expression:
        return expression

    def repl(m: re.Match) -> str:
        idx = int(m.group(1))
        if not 1 <= idx <= len(assets):
            raise ValueError(
                f"Expression {expression!r} references b{idx} but only "
                f"{len(assets)} asset(s) were given: {assets}"
            )
        return f"{assets[idx - 1]}_b1"

    return _POSITIONAL_BAND.sub(repl, expression)


def stac_item_ref(collection: str, item_id: str) -> str:
    """The `url` value handed to the embedded TiTiler's /stac endpoints for a
    STAC item. TiTiler runs inside this process now (app/tiler.py), so
    instead of a URL it has to fetch over HTTP — once per tile — this is a
    `stac-item://<collection>/<item_id>` reference that
    app.tiler.InProcessSTACReader resolves from get_item_by_id's cache."""
    return f"stac-item://{collection}/{item_id}"


def stac_statistics_url(
    item_json_url: str,
    assets: list[str],
    expression: str | None = None,
    nodata: float | None = None,
    max_size: int | None = None,
) -> tuple[str, list[tuple[str, str]]]:
    """URL + query params for TiTiler's POST /stac/statistics — same asset
    URL as stac_tile_url above, but for zonal stats over an AOI instead of a
    map tile. TiTiler expects the AOI as a GeoJSON Feature/FeatureCollection
    POST body (see routers/analysis.py), not a query param.

    Expressions must use rio-tiler's standard positional b1/b2/... band
    convention (matching the order `assets` are given in), not the literal
    asset name — rio-tiler's core expression parser treats any token
    matching b<digits> (case-insensitively) as a band index, which
    Sentinel-2's real asset names ("B03", "B08", ...) collide with: passing
    literal "B03" gets read as band index 3, not "the asset named B03",
    throwing "Invalid band/asset name 'b03'". b1/b2/... side-steps this
    entirely since it's the convention rio-tiler expects in the first place.

    `nodata` matters a lot here specifically: Landsat/Sentinel-2 fill pixels
    (cloud gaps, scene edges) are commonly 0 in the raw band, and without an
    explicit nodata value TiTiler can't tell those apart from real
    readings — they get counted as "valid" and run through the expression
    like everything else, producing a uniform, wrong result (e.g. LST's
    formula turns raw 0 into a bogus ~-124°C) rather than being excluded.

    `max_size` caps the resolution statistics are actually computed at —
    without it, a State/large-LGA AOI at Sentinel-2's native 10m means
    reading and holding a much bigger array than TiTiler's free-tier
    instance comfortably can, which is what's been behind large-area
    analysis requests timing out. Downsampling first keeps the same valid
    min/max/mean statistics (they're computed over resampled pixels, not
    literally every native pixel) while using a fraction of the memory/time.
    """
    params: list[tuple[str, str]] = [("url", item_json_url)]
    if expression:
        # TiTiler derives which assets to read from the expression itself
        # (passing `assets` too just triggers a warning and is ignored).
        params.append(("expression", _titiler_expression(expression, assets)))
    else:
        for asset in assets:
            params.append(("assets", asset))
    if nodata is not None:
        params.append(("nodata", str(nodata)))
    if max_size is not None:
        params.append(("max_size", str(max_size)))
    return f"{settings.titiler_internal}/stac/statistics", params


def cog_statistics_url(
    raster_url: str, max_size: int | None = None, nodata: float | None = None
) -> tuple[str, list[tuple[str, str]]]:
    """Same as stac_statistics_url, for a layer with a stored/static COG
    (layer.raster_url) rather than a live STAC recipe."""
    source, nodata_param = _tiler_source(raster_url, nodata)
    params: list[tuple[str, str]] = [("url", source)]
    if nodata_param is not None:
        params.append(("nodata", str(nodata_param)))
    if max_size is not None:
        params.append(("max_size", str(max_size)))
    return f"{settings.titiler_internal}/cog/statistics", params


def stac_point_url(
    item_json_url: str, assets: list[str], expression: str | None = None, nodata: float | None = None
) -> tuple[str, list[tuple[str, str]]]:
    """URL + query params for TiTiler's GET /stac/point/{lon},{lat} — a
    single-pixel value lookup, i.e. the raster equivalent of the vector
    identify click (routers/features.py). Same expression/nodata handling
    as stac_statistics_url above."""
    params: list[tuple[str, str]] = [("url", item_json_url)]
    if expression:
        # TiTiler derives which assets to read from the expression itself
        # (passing `assets` too just triggers a warning and is ignored).
        params.append(("expression", _titiler_expression(expression, assets)))
    else:
        for asset in assets:
            params.append(("assets", asset))
    if nodata is not None:
        params.append(("nodata", str(nodata)))
    return f"{settings.titiler_internal}/stac/point", params


def cog_point_url(
    raster_url: str, nodata: float | None = None
) -> tuple[str, list[tuple[str, str]]]:
    """Same as stac_point_url, for a layer with a stored/static COG."""
    source, nodata_param = _tiler_source(raster_url, nodata)
    params: list[tuple[str, str]] = [("url", source)]
    if nodata_param is not None:
        params.append(("nodata", str(nodata_param)))
    return f"{settings.titiler_internal}/cog/point", params


def stac_tile_url(
    item_json_url: str,
    assets: list[str],
    expression: str | None = None,
    rescale: str | None = None,
    colormap_name: str | None = None,
    nodata: float | None = None,
) -> str:
    """Build a TiTiler /stac/tiles URL template that reads one or more
    assets from a STAC item (via item_json_url) and optionally combines them
    with a band-math expression — this is how NDWI/NDVI-style two-band
    hazard layers get computed on the fly, without ever downloading or
    storing the source imagery ourselves.

    See stac_statistics_url's docstring on why expressions must use
    positional b1/b2/... band references rather than literal asset names,
    and why `nodata` needs to be passed explicitly.
    """
    params: list[tuple[str, str]] = [("url", item_json_url)]
    if expression:
        # TiTiler derives which assets to read from the expression itself
        # (passing `assets` too just triggers a warning and is ignored).
        params.append(("expression", _titiler_expression(expression, assets)))
    else:
        for asset in assets:
            params.append(("assets", asset))
    if rescale:
        params.append(("rescale", rescale))
    if colormap_name:
        params.append(("colormap_name", colormap_name))
    if nodata is not None:
        params.append(("nodata", str(nodata)))
    query = urlencode(params, safe="{}/:")
    # WebMercatorQuad is the standard tile grid Leaflet itself uses — this
    # {tileMatrixSetId} path segment is required by TiTiler's router; its
    # absence (my earlier mistake) is exactly why every tile request 404'd
    # while /stac/statistics (no TMS in its path at all) worked fine.
    return f"{settings.titiler_mount_path}/stac/tiles/WebMercatorQuad/{{z}}/{{x}}/{{y}}.png?{query}"
