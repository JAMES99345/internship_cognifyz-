# Task 8 — CSV Report Studio

A file-processing demo that implements advanced server-side features:

- **Bootstrap UI:** Bootstrap 5.3.3 components and responsive layout, complemented by custom transitions and motion that respect reduced-motion preferences.
- **Request middleware:** multipart upload handling, JSON body parsing, security headers, request IDs, structured request/response logging, validation, and centralized errors.
- **Background processing:** parsed CSV files are queued and processed by a bounded in-process worker pool. The browser polls for each job's status and report.
- **Server-side cache:** generated reports are cached by file-content SHA-256 for ten minutes, up to 50 reports.

Uploads stay in memory and are not written to disk. The app accepts `.csv` files up to 1 MB, with at most 5,000 data rows and 30 columns. Reports include numeric min/average/max, empty and unique counts, common text values, and an eight-row preview.

The queue and report cache are intentionally in memory for this demo. They reset when the Node process restarts and are not shared across instances. For production multi-instance workloads, use a durable job queue and shared cache such as Redis or a managed queue service.

## Run locally

From this folder:

```powershell
npm install
$env:PORT = "3008"
npm start
```

Open [http://localhost:3008](http://localhost:3008), then upload a CSV or download the included sample file. Each generated report opens in a separate tab while the upload page stays available. Uploading the same content again within ten minutes should use the cached report.

## Deploy

This is a standard Node.js web service and can be deployed to platforms that support Node buildpacks or Docker (for example Render, Railway, Fly.io, or a VPS):

- **Buildpack deployment:** set the service root to this folder, use `npm ci` as the build command, and `npm start` as the start command. The service listens on the platform-provided `PORT` and binds to `0.0.0.0`.
- **Docker deployment:** build the included `Dockerfile` from this folder and deploy the resulting image. The container runs as a non-root user and honors the platform-provided `PORT`.
- **Health check:** configure the platform to check `GET /healthz`.
- **Environment:** set `NODE_ENV=production`. No API keys or persistent disk are required.

The job queue, job results, and report cache live only in process memory. For a stable public demo, run one instance and avoid automatic restarts while jobs are active. Restarts clear jobs and cache; multiple instances do not share them. Use a shared job queue and cache (such as Redis) before scaling horizontally or handling important user reports.

## API

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/healthz` | Health and queue/worker counts |
| `POST` | `/api/report-jobs` | Upload one multipart CSV file using field `file` |
| `GET` | `/api/report-jobs/:id` | Poll job state and retrieve its completed report |
| `GET` | `/api/cache/stats` | Report-cache entries, TTL, hits, misses, and evictions |

Malformed CSVs and invalid uploads return explicit JSON errors. Completed job records are retained for 30 minutes. The API does not require credentials or an external database.
