# Uploading data to the Risk Atlas

This guide covers the data the Coastal Flooding theme and the Building Impact panel use:

| What | Where it goes in the repo | Required? |
|---|---|---|
| Storm-surge depth rasters, 1 m, 2 m, 3 m, 4 m | `backend/data/rasters/coastal_flood/` | Yes, for the four Storm Surge Depth layers |
| Coastal flood hazard raster (depth bands) | `backend/data/rasters/coastal_flood/` | Yes, for the Coastal Flood Hazard layer |
| Building impact results (`impact_results.json.gz`), made from the footprints | `backend/data/buildings/` | Optional, for the building counts and map in the Building Impact panel |

The building footprints themselves (616 MB) are too large for the repo. They are kept in the
GitHub release `footprints-v1`, and only the small results file is committed.

The app reads these files straight from the repo. Once they are on `main` and Railway
has redeployed, the layers and statistics work without any other change.

## 1. Prepare the files on your computer

Rename the rasters so they match the names above. The copies in the project folder
begin with `Copy of `, which the app does not expect.

Upload only these five files:

```
Copy of Lagos_Surge_Depth_1m.tif       ->  Lagos_Surge_Depth_1m.tif
Copy of Lagos_Surge_Depth_2m.tif       ->  Lagos_Surge_Depth_2m.tif
Copy of Lagos_Surge_Depth_3m.tif       ->  Lagos_Surge_Depth_3m.tif
Copy of Lagos_Surge_Depth_4m.tif       ->  Lagos_Surge_Depth_4m.tif
Copy of Lagos_Coastal_Flood_Hazard.tif ->  Coastal_Flood_Hazard.tif
```

Leave these out. The app does not use them, and some are ArcGIS lock files that will
break a Git commit:

- `*.lock` (ArcGIS lock files)
- `*.xml`, `*.aux.xml` (metadata, not read by the app)
- `*.ovr` (overviews, not needed at this size)
- `*.tfw` (the georeferencing is already inside the `.tif`)
- `*.vat.dbf` and `*.vat.cpg` (the attribute table; the app uses the colours and band labels in the catalogue instead)

Your folder on the computer should look like this:

```
rasters/
  coastal_flood/
    Lagos_Surge_Depth_1m.tif
    Lagos_Surge_Depth_2m.tif
    Lagos_Surge_Depth_3m.tif
    Lagos_Surge_Depth_4m.tif
    Coastal_Flood_Hazard.tif
```

## 1b. Building footprints (optional)

The footprints are used once, on your computer, to produce a small results file. The server
never reads the 616 MB file.

1. Download `lagos_building_footprints.geojson.gz` from the release
   `footprints-v1` (Releases on the repository page), and unzip it, or use your own
   `lagos_building_footprints.geojson` file in WGS 84 (EPSG:4326).
2. Use Python 3.12 with the backend requirements installed (`pip install -r requirements.txt`
   from the `backend` folder, after cloning the repo).
3. From the `backend` folder, run:

   ```bash
   python scripts/precompute_building_impact.py "C:\path\to\lagos_building_footprints.geojson"
   ```

   It writes `backend/data/buildings/impact_results.json.gz` and prints the totals for
   1–4 m. The file is typically a few megabytes.
4. Commit and push only that file:

   ```bash
   git checkout -b building-results
   git add backend/data/buildings/impact_results.json.gz
   git commit -m "Add precomputed building impact results"
   git push -u origin building-results
   ```

   Then open a pull request into `main`.

## 2. Upload to GitHub

### Option A: the GitHub website (good for a demo)

1. Open the repository on GitHub and go to the `backend/data` folder.
   (Click `backend`, then `data`.)
2. Click **Add file**, then **Upload files**.
3. Drag the whole `rasters` folder from your computer into the browser window. GitHub keeps
   the folder structure, so the files land in `backend/data/rasters/coastal_flood/`.
4. Check the file list. You should see the four `.tif` files and nothing else.
5. Under **Commit changes**, write a message such as `Add storm surge depth rasters (1–4 m)`.
6. Choose **Create a new branch for this commit and start a pull request**, name the branch
   `storm-surge-data`, and open the pull request.
7. Merge the pull request once it has been reviewed.

### Option B: the command line

```bash
git clone https://github.com/Popson0205/Lagos-Hazard-Risk-Atlas.git
cd Lagos-Hazard-Risk-Atlas
git checkout -b storm-surge-data
mkdir -p backend/data/rasters/coastal_flood
cp /path/to/rasters/coastal_flood/Lagos_Surge_Depth_*m.tif backend/data/rasters/coastal_flood/
git add backend/data/rasters/coastal_flood
git commit -m "Add storm surge depth rasters (1–4 m)"
git push -u origin storm-surge-data
```

Then open a pull request on GitHub from `storm-surge-data` into `main`.

## 3. After the merge

1. **Railway redeploys.** The Dockerfile copies `backend/data` into the image, so the
   rasters are served from the same container as the API.
2. **Load the catalogue once.** The four surge layers and the removal of the old NDWI
   layer are database rows, which are set by the seed script. Run it once against the
   production database from a machine that has the production `DATABASE_URL`:

   ```bash
   cd backend
   DATABASE_URL="postgresql+psycopg://…your Supabase session pooler string…" python -m app.seed
   ```

   It is safe to run again. It updates existing rows and removes the retired NDWI layer.
3. **Check it.**
   - `https://<your-app>/api/v1/impact/summary` should return flooded areas for 1–4 m.
   - In the explorer, under *Data Layers*, choose *Coastal Flooding & Storm Surge*. Tick
     *Storm Surge Depth — 4 m* and check that the blue-to-red depth map appears with a
     0–4 m legend.

## What the app shows when something is missing

| Missing | What you see |
|---|---|
| A surge raster | The layer shows *"… isn't on the server yet"* when ticked. The impact table reports that the raster is missing. |
| The results file (`impact_results.json.gz`) | The Building Impact table shows flooded area only, and *Map affected buildings* stays disabled. |

## How the numbers are calculated

- **Flooded area** is counted from the 30 m rasters. Every cell with water deeper than 0 m
  counts, so it is exact to the grid.
- **Buildings affected** means any part of a footprint touches a wet cell at that surge
  level. This slightly over-counts buildings at the very edge of the flood.
- **Depth band** for a building is the deepest water it touches, grouped in whole metres:
  0–1, 1–2, 2–3 and 3–4 m.
- The four surge levels are nested, so a building affected at 2 m is also affected at 3 m
  and 4 m.
