const crypto = require("crypto");
const path = require("path");
const express = require("express");
const helmet = require("helmet");
const multer = require("multer");
const { parse } = require("csv-parse/sync");

const app = express();
const port = Number(process.env.PORT) || 3008;
const host = process.env.HOST || "0.0.0.0";
const maxFileBytes = 1 * 1024 * 1024;
const maxRows = 5000;
const maxColumns = 30;
const maxQueuedJobs = 20;
const workerConcurrency = 2;
const jobRetentionMs = 30 * 60 * 1000;
const reportCacheTtlMs = 10 * 60 * 1000;
const reportCacheMaxEntries = 50;

app.disable("x-powered-by");
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "https://cdn.jsdelivr.net"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com", "https://cdn.jsdelivr.net"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      connectSrc: ["'self'"],
      imgSrc: ["'self'", "data:"],
      objectSrc: ["'none'"],
      upgradeInsecureRequests: process.env.NODE_ENV === "production" ? [] : null,
    },
  },
}));

app.use((req, res, next) => {
  req.requestId = crypto.randomUUID();
  req.startedAt = Date.now();
  res.setHeader("X-Request-Id", req.requestId);
  res.on("finish", () => {
    console.log(JSON.stringify({
      requestId: req.requestId,
      method: req.method,
      path: req.path,
      status: res.statusCode,
      durationMs: Date.now() - req.startedAt,
    }));
  });
  next();
});

app.use(express.json({ limit: "16kb", strict: true }));

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: maxFileBytes, files: 1, fields: 0, parts: 1 },
});

const jobs = new Map();
const pendingJobs = [];
const reportCache = new Map();
const cacheMetrics = { hits: 0, misses: 0, evictions: 0 };
let activeWorkers = 0;

function pruneReportCache(now = Date.now()) {
  for (const [key, entry] of reportCache) {
    if (entry.expiresAt <= now) reportCache.delete(key);
  }
}

function getCacheStats() {
  pruneReportCache();
  return {
    entries: reportCache.size,
    maxEntries: reportCacheMaxEntries,
    ttlSeconds: reportCacheTtlMs / 1000,
    ...cacheMetrics,
  };
}

function normalizeHeader(value, index) {
  const header = String(value || "").replace(/^\uFEFF/, "").trim();
  return header || `column_${index + 1}`;
}

function parseCsv(buffer) {
  let records;
  try {
    records = parse(buffer, {
      bom: true,
      skip_empty_lines: true,
      relax_column_count: false,
      max_record_size: 16 * 1024,
    });
  } catch (error) {
    throw new HttpError(400, `CSV could not be parsed: ${error.message}`);
  }

  if (!records.length) throw new HttpError(400, "The uploaded CSV is empty.");
  const headers = records[0].map(normalizeHeader);
  if (headers.length > maxColumns) throw new HttpError(400, `CSV files may have at most ${maxColumns} columns.`);
  const duplicate = headers.find((header, index) => headers.findIndex((other) => other.toLowerCase() === header.toLowerCase()) !== index);
  if (duplicate) throw new HttpError(400, `CSV column headers must be unique. Duplicate: "${duplicate}".`);

  const dataRows = records.slice(1);
  if (dataRows.length > maxRows) throw new HttpError(400, `CSV files may have at most ${maxRows} data rows.`);
  const rows = dataRows.map((row, index) => {
    if (row.length !== headers.length) {
      throw new HttpError(400, `Row ${index + 2} has ${row.length} values; expected ${headers.length}.`);
    }
    return row.map((value) => String(value).trim());
  });
  if (!rows.length) throw new HttpError(400, "The CSV needs a header row and at least one data row.");
  return { headers, rows };
}

function buildReport(headers, rows, fileName) {
  const columns = headers.map((name, columnIndex) => {
    const values = rows.map((row) => row[columnIndex]);
    const nonEmpty = values.filter((value) => value !== "");
    const numericValues = nonEmpty.map(Number).filter((value) => Number.isFinite(value));
    const isNumeric = nonEmpty.length > 0 && numericValues.length === nonEmpty.length;
    const report = {
      name,
      type: isNumeric ? "numeric" : "text",
      nonEmpty: nonEmpty.length,
      empty: values.length - nonEmpty.length,
      unique: new Set(nonEmpty).size,
    };
    if (isNumeric) {
      report.min = Math.min(...numericValues);
      report.max = Math.max(...numericValues);
      report.average = Number((numericValues.reduce((sum, value) => sum + value, 0) / numericValues.length).toFixed(2));
    } else {
      const frequencies = new Map();
      nonEmpty.forEach((value) => frequencies.set(value, (frequencies.get(value) || 0) + 1));
      report.topValues = [...frequencies.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 3)
        .map(([value, count]) => ({ value: value.slice(0, 80), count }));
    }
    return report;
  });
  return {
    fileName,
    rowCount: rows.length,
    columnCount: headers.length,
    columns,
    preview: rows.slice(0, 8).map((row) => Object.fromEntries(headers.map((header, index) => [header, row[index]]))),
  };
}

function publicJob(job) {
  return {
    id: job.id,
    fileName: job.fileName,
    status: job.status,
    createdAt: job.createdAt,
    startedAt: job.startedAt || null,
    completedAt: job.completedAt || null,
    report: job.report || null,
    error: job.error || null,
    cacheStatus: job.cacheStatus || null,
  };
}

function pruneJobs() {
  const cutoff = Date.now() - jobRetentionMs;
  for (const [id, job] of jobs) {
    if (job.completedAt && job.completedAt < cutoff) jobs.delete(id);
  }
}

function processQueue() {
  while (activeWorkers < workerConcurrency && pendingJobs.length > 0) {
    const job = pendingJobs.shift();
    activeWorkers += 1;
    job.status = "processing";
    job.startedAt = Date.now();
    setImmediate(() => {
      try {
        const report = buildReport(job.headers, job.rows, job.fileName);
        const cached = reportCache.get(job.contentHash);
        if (cached && cached.expiresAt > Date.now()) {
          cacheMetrics.hits += 1;
          job.report = { ...cached.report, fileName: job.fileName };
          job.cacheStatus = "hit";
        } else {
          cacheMetrics.misses += 1;
          job.report = report;
          job.cacheStatus = "miss";
          reportCache.set(job.contentHash, { report, expiresAt: Date.now() + reportCacheTtlMs });
          pruneReportCache();
          while (reportCache.size > reportCacheMaxEntries) {
            reportCache.delete(reportCache.keys().next().value);
            cacheMetrics.evictions += 1;
          }
        }
        job.status = "completed";
      } catch (error) {
        job.error = "The report could not be generated.";
        console.error(JSON.stringify({ jobId: job.id, error: error.message }));
        job.status = "failed";
      } finally {
        job.rows = null;
        job.headers = null;
        job.completedAt = Date.now();
        activeWorkers -= 1;
        pruneJobs();
        setImmediate(processQueue);
      }
    });
  }
}

app.get("/healthz", (req, res) => {
  res.json({ status: "ok", queueDepth: pendingJobs.length, activeWorkers });
});

app.get("/api/cache/stats", (req, res) => {
  res.json(getCacheStats());
});

app.post("/api/report-jobs", upload.single("file"), (req, res, next) => {
  try {
    pruneJobs();
    if (!req.file) throw new HttpError(400, "Choose one CSV file to upload.");
    if (path.extname(req.file.originalname).toLowerCase() !== ".csv") {
      throw new HttpError(400, "Only .csv files are supported.");
    }
    if (pendingJobs.length >= maxQueuedJobs) {
      throw new HttpError(503, "The report queue is full. Try again in a moment.");
    }
    const { headers, rows } = parseCsv(req.file.buffer);
    const contentHash = crypto.createHash("sha256").update(req.file.buffer).digest("hex");
    const job = {
      id: crypto.randomUUID(),
      fileName: path.basename(req.file.originalname).slice(0, 120),
      contentHash,
      headers,
      rows,
      status: "queued",
      createdAt: Date.now(),
    };
    jobs.set(job.id, job);
    pendingJobs.push(job);
    setImmediate(processQueue);
    res.status(202).json({ job: publicJob(job), statusUrl: `/api/report-jobs/${job.id}` });
  } catch (error) {
    next(error);
  }
});

app.get("/api/report-jobs/:id", (req, res) => {
  pruneJobs();
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Report job not found or expired." });
  res.json({ job: publicJob(job) });
});

app.use(express.static(path.join(__dirname, "public")));

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const status = error instanceof multer.MulterError
    ? error.code === "LIMIT_FILE_SIZE" ? 413 : 400
    : error instanceof SyntaxError && error.status === 400 ? 400 : error.status || 500;
  const message = error instanceof multer.MulterError
    ? error.code === "LIMIT_FILE_SIZE" ? "CSV files must be 1 MB or smaller." : "Upload one CSV file only."
    : status === 400 && error instanceof SyntaxError ? "Request body must be valid JSON."
      : error.message || "Something went wrong.";
  if (status >= 500) console.error(JSON.stringify({ requestId: req.requestId, error: error.message }));
  res.status(status).json({ error: message, requestId: req.requestId });
});

app.listen(port, host, () => {
  console.log(`CSV Report Studio listening on http://${host}:${port}`);
});
