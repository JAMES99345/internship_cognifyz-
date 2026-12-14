const statusElement = document.querySelector("#report-page-status");
const errorElement = document.querySelector("#report-page-error");
const descriptionElement = document.querySelector("#report-description");
const titleElement = document.querySelector("#report-page-title");
const cacheIndicator = document.querySelector("#cache-indicator");
const reportContainer = document.querySelector("#report");
const searchParams = new URLSearchParams(window.location.search);
let jobId = searchParams.get("jobId");
const reportTabToken = searchParams.get("tab");
let cancelled = false;

function observeReveal(node) {
  if (!("IntersectionObserver" in window)) {
    node.classList.add("is-visible");
    return;
  }
  const observer = new IntersectionObserver((entries, currentObserver) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      entry.target.classList.add("is-visible");
      currentObserver.unobserve(entry.target);
    });
  }, { threshold: 0.12 });
  observer.observe(node);
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatNumber(value) {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value);
}

async function requestJob(id) {
  const response = await fetch(`/api/report-jobs/${encodeURIComponent(id)}`, {
    headers: { Accept: "application/json" },
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || `Request failed (${response.status}).`);
  return payload.job;
}

function renderReport(report, cacheStatus) {
  reportContainer.replaceChildren();
  titleElement.textContent = report.fileName;
  document.title = `${report.fileName} | Cognifyz`;
  descriptionElement.textContent = "Your report is ready. The original CSV upload is not stored on the server.";

  const heading = element("div", "report-heading");
  heading.append(
    element("div", "report-file", report.fileName),
    element("div", "report-counts", `${formatNumber(report.rowCount)} rows · ${report.columnCount} columns`),
  );
  const metrics = element("div", "column-reports");
  report.columns.forEach((column) => {
    const card = element("article", "column-card card reveal");
    card.append(
      element("span", "column-type", column.type === "numeric" ? "NUMBER" : "TEXT"),
      element("h3", "", column.name),
      element("p", "column-summary", `${formatNumber(column.nonEmpty)} filled · ${formatNumber(column.empty)} empty · ${formatNumber(column.unique)} unique`),
    );
    if (column.type === "numeric") {
      const values = element("div", "numeric-stats");
      [["Min", column.min], ["Avg", column.average], ["Max", column.max]].forEach(([label, value]) => {
        const stat = element("span", "", `${label} `);
        stat.append(element("strong", "", formatNumber(value)));
        values.append(stat);
      });
      card.append(values);
    } else if (column.topValues.length) {
      const topValues = element("ul", "top-values");
      column.topValues.forEach((item) => topValues.append(element("li", "", `${item.value} · ${item.count}`)));
      card.append(topValues);
    }
    metrics.append(card);
    observeReveal(card);
  });

  const previewHeading = element("h3", "preview-heading", "Data preview");
  const tableWrap = element("div", "table-wrap");
  const table = document.createElement("table");
  table.className = "table table-dark table-hover align-middle mb-0";
  const thead = document.createElement("thead");
  const headerRow = document.createElement("tr");
  Object.keys(report.preview[0] || {}).forEach((name) => headerRow.append(element("th", "", name)));
  thead.append(headerRow);
  const tbody = document.createElement("tbody");
  report.preview.forEach((row) => {
    const tr = document.createElement("tr");
    Object.values(row).forEach((value) => tr.append(element("td", "", value)));
    tbody.append(tr);
  });
  table.append(thead, tbody);
  tableWrap.append(table);
  reportContainer.append(heading, metrics, previewHeading, tableWrap);
  cacheIndicator.textContent = `Cache: ${cacheStatus}`;
  cacheIndicator.classList.toggle("cache-hit", cacheStatus === "hit");
}

async function resolveJobId() {
  if (jobId) return jobId;
  if (!reportTabToken) return null;

  statusElement.textContent = "Waiting for the upload to finish…";
  const storageKey = `cognifyz-report-job:${reportTabToken}`;
  const deadline = Date.now() + 15000;
  while (!cancelled && Date.now() < deadline) {
    jobId = localStorage.getItem(storageKey);
    if (jobId) {
      localStorage.removeItem(storageKey);
      history.replaceState(null, "", `./report.html?jobId=${encodeURIComponent(jobId)}`);
      return jobId;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  if (!cancelled) throw new Error("The upload did not finish in time. Return to the upload page and try again.");
  return null;
}

async function pollReport() {
  const resolvedJobId = await resolveJobId();
  if (!resolvedJobId) {
    titleElement.textContent = "Report job missing";
    statusElement.textContent = "No report job ID was provided. Return to the upload page and generate a report.";
    return;
  }

  while (!cancelled) {
    const job = await requestJob(resolvedJobId);
    statusElement.textContent = job.status === "queued" ? "Queued · waiting for a worker…"
      : job.status === "processing" ? `Processing ${job.fileName}…`
        : job.status === "completed" ? "Report generated successfully."
          : `Report generation failed: ${job.error}`;

    if (job.status === "completed") {
      renderReport(job.report, job.cacheStatus);
      return;
    }
    if (job.status === "failed") {
      titleElement.textContent = "Report generation failed";
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 600));
  }
}

window.addEventListener("pagehide", () => { cancelled = true; });
document.querySelectorAll(".reveal").forEach(observeReveal);
document.querySelectorAll('[data-bs-toggle="tooltip"]').forEach((node) => {
  if (window.bootstrap?.Tooltip) window.bootstrap.Tooltip.getOrCreateInstance(node);
});
pollReport().catch((error) => {
  titleElement.textContent = "Unable to load report";
  statusElement.textContent = "The report status could not be retrieved.";
  errorElement.textContent = error.message;
  errorElement.hidden = false;
});
