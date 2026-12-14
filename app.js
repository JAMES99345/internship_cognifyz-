const form = document.querySelector("#upload-form");
const fileInput = document.querySelector("#csv-file");
const dropZone = document.querySelector("#drop-zone");
const fileName = document.querySelector("#file-name");
const submitButton = document.querySelector("#submit-button");
const jobStatus = document.querySelector("#job-status");
const errorMessage = document.querySelector("#error-message");
const cacheIndicator = document.querySelector("#cache-indicator");

function setupMotion() {
  const revealItems = document.querySelectorAll(".reveal");
  if (!("IntersectionObserver" in window)) {
    revealItems.forEach((item) => item.classList.add("is-visible"));
    return;
  }
  const observer = new IntersectionObserver((entries, currentObserver) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      entry.target.classList.add("is-visible");
      currentObserver.unobserve(entry.target);
    });
  }, { threshold: 0.12 });
  revealItems.forEach((item) => observer.observe(item));
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { Accept: "application/json", ...(options.headers || {}) },
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
  return data;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function showError(message) {
  errorMessage.textContent = message;
  errorMessage.hidden = false;
}

async function refreshCacheStats() {
  try {
    const stats = await requestJson("/api/cache/stats");
    cacheIndicator.textContent = `Cache: ${stats.entries} saved`;
    cacheIndicator.title = `${stats.hits} hits · ${stats.misses} reports processed · ${stats.entries}/${stats.maxEntries} entries · ${stats.ttlSeconds}s TTL`;
  } catch {
    cacheIndicator.title = "Report cache statistics temporarily unavailable.";
  }
}

fileInput.addEventListener("change", () => {
  fileName.textContent = fileInput.files[0]?.name || "Choose a CSV file or drop it here";
});

for (const eventName of ["dragenter", "dragover"]) {
  dropZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    dropZone.classList.add("dragging");
  });
}
for (const eventName of ["dragleave", "drop"]) {
  dropZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    dropZone.classList.remove("dragging");
  });
}
dropZone.addEventListener("drop", (event) => {
  const [file] = event.dataTransfer.files;
  if (!file) return;
  const transfer = new DataTransfer();
  transfer.items.add(file);
  fileInput.files = transfer.files;
  fileInput.dispatchEvent(new Event("change"));
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!fileInput.files.length) return;
  const reportTabToken = crypto.randomUUID();
  const reportWindow = window.open(`./report.html?tab=${encodeURIComponent(reportTabToken)}`, "_blank");
  if (!reportWindow) {
    showError("Your browser blocked the report tab. Allow pop-ups for this site and try again.");
    return;
  }
  reportWindow.opener = null;
  errorMessage.hidden = true;
  jobStatus.hidden = false;
  jobStatus.textContent = "Uploading CSV…";
  submitButton.disabled = true;
  submitButton.textContent = "Uploading…";

  try {
    const formData = new FormData();
    formData.append("file", fileInput.files[0]);
    const queued = await requestJson("/api/report-jobs", { method: "POST", body: formData });
    jobStatus.textContent = `Report opened in a new tab · job ${queued.job.id.slice(0, 8)}.`;
    localStorage.setItem(`cognifyz-report-job:${reportTabToken}`, queued.job.id);
  } catch (error) {
    reportWindow.close();
    jobStatus.textContent = "Report job could not be started.";
    showError(error.message);
  } finally {
    submitButton.disabled = false;
    submitButton.innerHTML = 'Generate report <span aria-hidden="true">→</span>';
  }
});

refreshCacheStats();
setupMotion();
document.querySelectorAll('[data-bs-toggle="tooltip"]').forEach((node) => {
  if (window.bootstrap?.Tooltip) window.bootstrap.Tooltip.getOrCreateInstance(node);
});
