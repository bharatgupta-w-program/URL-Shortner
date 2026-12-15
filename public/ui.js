// Authenticated Dashboard logic (/).
// Uses HttpOnly session cookie (dusk_session); redirects to /login on 401.

const userAvatar = document.getElementById('userAvatar');
const userNameLabel = document.getElementById('userNameLabel');
const logoutBtn = document.getElementById('logoutBtn');
const createForm = document.getElementById('createForm');
const urlInput = document.getElementById('urlInput');
const slugInput = document.getElementById('slugInput');
const expirySelect = document.getElementById('expirySelect');
const createAlert = document.getElementById('createAlert');
const linksList = document.getElementById('linksList');
const loadMoreWrap = document.getElementById('loadMoreWrap');
const loadMoreBtn = document.getElementById('loadMoreBtn');
const statsBody = document.getElementById('statsBody');
const refreshLinksBtn = document.getElementById('refreshLinksBtn');
const refreshStatsBtn = document.getElementById('refreshStatsBtn');
const flushBtn = document.getElementById('flushBtn');

const editDialog = document.getElementById('editDialog');
const editForm = document.getElementById('editForm');
const editSlugLabel = document.getElementById('editSlugLabel');
const editUrlInput = document.getElementById('editUrlInput');
const editExpirySelect = document.getElementById('editExpirySelect');
const editCancelBtn = document.getElementById('editCancelBtn');

let selectedLink = null;
let editingLink = null;
let nextBefore = null;
let loadedItems = [];
let retryTimer = null;

function esc(str) {
  const d = document.createElement('div');
  d.textContent = str == null ? '' : String(str);
  return d.innerHTML;
}

async function api(method, path, body) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(path, opts);
  if (res.status === 401) {
    window.location.href = '/login';
    return { res, data: {} };
  }
  const data = res.status === 204 ? null : await res.json().catch(() => ({}));
  return { res, data };
}

async function copyToClipboard(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch { /* fall through to textarea fallback */ }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  document.execCommand('copy');
  document.body.removeChild(ta);
}

function showAlert(type, message) {
  if (retryTimer) { clearInterval(retryTimer); retryTimer = null; }
  createAlert.className = `alert ${type}`;
  createAlert.textContent = message;
}

function showCreatedBanner(shortUrl) {
  if (retryTimer) { clearInterval(retryTimer); retryTimer = null; }
  createAlert.className = 'alert ok alert-created';
  createAlert.innerHTML = `
    <span>Created <a class="created-url" href="${esc(shortUrl)}" target="_blank" rel="noopener">${esc(shortUrl)}</a></span>
    <button type="button" class="btn btn-copy-banner" id="bannerCopyBtn">Copy link</button>
  `;
  const btn = document.getElementById('bannerCopyBtn');
  btn.addEventListener('click', async () => {
    await copyToClipboard(shortUrl);
    btn.textContent = 'Copied ✓';
    btn.classList.add('copied');
    setTimeout(() => {
      btn.textContent = 'Copy link';
      btn.classList.remove('copied');
    }, 1800);
  });
}

function showRateLimitCountdown(seconds) {
  let left = Number(seconds) || 1;
  const render = () => {
    createAlert.className = 'alert warn';
    createAlert.textContent = `Rate limit hit (HTTP 429)! Retry-After says wait ${left}s…`;
  };
  if (retryTimer) clearInterval(retryTimer);
  render();
  retryTimer = setInterval(() => {
    left--;
    if (left <= 0) {
      clearInterval(retryTimer);
      retryTimer = null;
      showAlert('ok', 'Rate-limit window cooled down — you can try again now.');
    } else {
      render();
    }
  }, 1000);
}

// --- 0. Load Current Authenticated User ---
async function loadCurrentUser() {
  const { res, data } = await api('GET', '/api/auth/me');
  if (!res.ok || !data?.user) return;
  const name = data.user.name || data.user.email || `User #${data.user.id}`;
  userNameLabel.textContent = name;
  userNameLabel.title = data.user.email ? `${name} (${data.user.email})` : name;
  userAvatar.textContent = name.trim().charAt(0).toUpperCase() || 'U';
}

logoutBtn.addEventListener('click', async () => {
  await fetch('/api/auth/logout', { method: 'POST' });
  window.location.href = '/login';
});

// --- 1. Live Redis Telemetry (GET /health/cache) ---
async function refreshTelemetry() {
  try {
    const r = await fetch('/health/cache');
    if (!r.ok) return;
    const t = await r.json();

    const pct = t.hitRatio == null ? '—' : `${(t.hitRatio * 100).toFixed(1)}%`;
    document.getElementById('mHitRatio').textContent = pct;
    document.getElementById('mHitsDetail').textContent = `${t.hits} hits / ${t.misses} misses`;

    if (t.rateLimit) {
      document.getElementById('mRateAllowed').textContent = `${t.rateLimit.allowed} allowed`;
      document.getElementById('mRateBlocked').textContent = `${t.rateLimit.blocked} blocked (429)`;
    }

    if (t.clicks) {
      const pending = Math.max(0, t.clicks.recorded - t.clicks.flushedClicks);
      document.getElementById('mClicksPending').textContent = `${pending} waiting in Redis`;
      document.getElementById('mClicksFlushed').textContent = `${t.clicks.flushedClicks} flushed to Postgres`;
      if (t.clicks.lastFlushAt) {
        const time = new Date(t.clicks.lastFlushAt).toLocaleTimeString();
        document.getElementById('mLastFlush').textContent = `Last flush: ${time} (auto every 30 s)`;
      }
    }
  } catch { /* ignore transient poll failure */ }
}

flushBtn.addEventListener('click', async () => {
  flushBtn.disabled = true;
  flushBtn.textContent = 'Flushing…';
  try {
    await api('POST', '/health/flush');
    await refreshTelemetry();
    if (selectedLink) await loadStats(selectedLink);
  } finally {
    flushBtn.disabled = false;
    flushBtn.textContent = 'Flush clicks now';
  }
});

// --- 2. Create Short Link (POST /links) ---
createForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const payload = { url: urlInput.value.trim() };
  if (slugInput.value.trim()) payload.customSlug = slugInput.value.trim();
  if (expirySelect.value) {
    payload.expiresAt = new Date(Date.now() + Number(expirySelect.value) * 1000).toISOString();
  }

  const { res, data } = await api('POST', '/links', payload);
  await refreshTelemetry();

  if (res.status === 429) {
    showRateLimitCountdown(res.headers.get('retry-after') || data?.retryAfter || 10);
    return;
  }
  if (!res.ok) {
    showAlert('err', data?.error || `Error (${res.status})`);
    return;
  }

  const shortUrl = `${window.location.origin}/${data.slug}`;
  showCreatedBanner(shortUrl);
  urlInput.value = '';
  slugInput.value = '';
  expirySelect.value = '';
  await loadLinks();
  await loadStats(data);
});

// --- 3. List Links (GET /links with keyset pagination) ---
function renderLinksList() {
  if (!loadedItems.length) {
    linksList.innerHTML = `<p class="muted">No links yet. Paste any URL above to shorten your first link!</p>`;
    loadMoreWrap.classList.add('hidden');
    return;
  }

  linksList.innerHTML = '';
  for (const item of loadedItems) {
    const shortHref = `${window.location.origin}/${encodeURIComponent(item.slug)}`;
    const isExpired = item.expiresAt && Date.parse(item.expiresAt) <= Date.now();
    const expiryBadge = item.expiresAt
      ? `<span class="badge ${isExpired ? 'expired' : ''}">${isExpired ? 'Expired' : 'Expires ' + esc(new Date(item.expiresAt).toLocaleTimeString())}</span>`
      : '';

    const row = document.createElement('div');
    row.className = 'link-item' + (selectedLink && selectedLink.id === item.id ? ' active' : '');
    row.innerHTML = `
      <div class="link-top">
        <div>
          <a class="short-link" href="/${encodeURIComponent(item.slug)}" target="_blank" rel="noopener">/${esc(item.slug)}</a>
          ${expiryBadge}
        </div>
        <div class="link-actions">
          <button type="button" class="btn btn-ghost" data-act="copy">Copy</button>
          <button type="button" class="btn btn-ghost" data-act="stats">Stats</button>
          <a class="btn btn-ghost" href="/stats/${encodeURIComponent(item.id)}">Page &nearr;</a>
          <button type="button" class="btn btn-ghost" data-act="edit">Edit</button>
          <button type="button" class="btn btn-danger" data-act="del">Delete</button>
        </div>
      </div>
      <div class="target-url" title="${esc(item.targetUrl)}">&rarr; ${esc(item.targetUrl)}</div>
    `;

    row.querySelector('.short-link').addEventListener('click', () => {
      setTimeout(refreshTelemetry, 250);
    });

    row.querySelector('[data-act="copy"]').addEventListener('click', async (ev) => {
      await copyToClipboard(shortHref);
      ev.target.textContent = 'Copied!';
      setTimeout(() => { ev.target.textContent = 'Copy'; }, 1200);
    });

    row.querySelector('[data-act="stats"]').addEventListener('click', () => loadStats(item));
    row.querySelector('[data-act="edit"]').addEventListener('click', () => openEdit(item));
    row.querySelector('[data-act="del"]').addEventListener('click', () => deleteLink(item));

    linksList.appendChild(row);
  }

  loadMoreWrap.classList.toggle('hidden', !nextBefore);
}

async function loadLinks(append = false) {
  const qs = append && nextBefore ? `?limit=15&before=${encodeURIComponent(nextBefore)}` : '?limit=15';
  const { res, data } = await api('GET', `/links${qs}`);
  if (!res.ok) {
    linksList.innerHTML = `<p class="muted">Could not load links (${esc(data?.error || res.status)}).</p>`;
    return;
  }
  const batch = data.items || [];
  loadedItems = append ? loadedItems.concat(batch) : batch;
  nextBefore = data.nextBefore || null;
  renderLinksList();
}

loadMoreBtn.addEventListener('click', () => loadLinks(true));

// --- 4. Edit & Delete (PATCH /links/:id, DELETE /links/:id) ---
function openEdit(item) {
  editingLink = item;
  editSlugLabel.textContent = `/${item.slug}`;
  editUrlInput.value = item.targetUrl;
  editExpirySelect.value = 'keep';
  editDialog.showModal();
}

editCancelBtn.addEventListener('click', () => editDialog.close());

editForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!editingLink) return;
  const body = { url: editUrlInput.value.trim() };
  if (editExpirySelect.value === 'clear') {
    body.expiresAt = null;
  } else if (editExpirySelect.value !== 'keep') {
    body.expiresAt = new Date(Date.now() + Number(editExpirySelect.value) * 1000).toISOString();
  }

  const { res, data } = await api('PATCH', `/links/${editingLink.id}`, body);
  if (!res.ok) {
    showAlert('err', data?.error || `Update failed (${res.status})`);
    return;
  }
  editDialog.close();
  showAlert('ok', `Updated /${data.slug} and invalidated its Redis cache entry.`);
  await loadLinks();
});

async function deleteLink(item) {
  const { res, data } = await api('DELETE', `/links/${item.id}`);
  if (!res.ok) {
    showAlert('err', data?.error || `Delete failed (${res.status})`);
    return;
  }
  showAlert('ok', `Deleted /${item.slug} (soft-deleted in DB + invalidated in Redis -> now returns 410 Gone).`);
  if (selectedLink && selectedLink.id === item.id) {
    selectedLink = null;
    refreshStatsBtn.classList.add('hidden');
    statsBody.innerHTML = `<p class="muted">Link deleted. Visiting <a class="mono" href="/${encodeURIComponent(item.slug)}" target="_blank">/${esc(item.slug)}</a> now shows the <strong>410 Gone</strong> sunset page.</p>`;
  }
  await loadLinks();
}

// --- 5. Analytics Panel (GET /links/:id/stats) + Geo Click Simulator ---
function renderBars(rows, keyName) {
  if (!rows || !rows.length) return `<p class="muted small">None flushed yet.</p>`;
  const max = Math.max(...rows.map((r) => r.clicks), 1);
  return rows.map((r) => {
    const pct = Math.round((r.clicks / max) * 100);
    const label = r[keyName];
    return `
      <div class="bar-row">
        <span class="bar-label" title="${esc(label)}">${esc(label)}</span>
        <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
        <span class="bar-num">${r.clicks}</span>
      </div>`;
  }).join('');
}

async function loadStats(item) {
  selectedLink = item;
  refreshStatsBtn.classList.remove('hidden');
  renderLinksList();

  const { res, data } = await api('GET', `/links/${item.id}/stats`);
  if (!res.ok) {
    statsBody.innerHTML = `<p class="muted">Could not load stats (${esc(data?.error || res.status)}).</p>`;
    return;
  }

  statsBody.innerHTML = `
    <div class="stats-hero">
      <div>
        <div class="mono">/${esc(data.slug)}</div>
        <div class="muted small">Flushed Postgres totals · <a class="mono" href="/stats/${encodeURIComponent(data.linkId)}">Open full analytics page &nearr;</a></div>
      </div>
      <strong>${data.totalClicks}</strong>
    </div>

    <div class="stats-group">
      <h4>Daily Clicks (Last 30 Days)</h4>
      ${renderBars(data.last30Days, 'day')}
    </div>
    <div class="stats-group">
      <h4>Top Referrers</h4>
      ${renderBars(data.topReferrers, 'referrer')}
    </div>
    <div class="stats-group">
      <h4>Top Countries</h4>
      ${renderBars(data.topCountries, 'country')}
    </div>
    <div class="stats-group">
      <h4>Top Browsers / Clients</h4>
      ${renderBars(data.topUserAgents, 'userAgent')}
    </div>

    <div class="sim-box">
      <span class="muted small">Simulate click from country:</span>
      <button type="button" class="btn btn-ghost" data-cc="IN">India (IN)</button>
      <button type="button" class="btn btn-ghost" data-cc="US">USA (US)</button>
      <button type="button" class="btn btn-ghost" data-cc="DE">Germany (DE)</button>
      <button type="button" class="btn btn-ghost" data-cc="JP">Japan (JP)</button>
    </div>
  `;

  statsBody.querySelectorAll('[data-cc]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const cc = btn.getAttribute('data-cc');
      const r = await fetch(`/${encodeURIComponent(data.slug)}`, {
        headers: { 'X-Country': cc },
        redirect: 'manual',
      });
      if (r.status === 429) {
        showRateLimitCountdown(r.headers.get('retry-after') || 10);
      }
      await refreshTelemetry();
    });
  });
}

refreshLinksBtn.addEventListener('click', () => loadLinks(false));
refreshStatsBtn.addEventListener('click', () => { if (selectedLink) loadStats(selectedLink); });

loadCurrentUser();
loadLinks(false);
refreshTelemetry();
setInterval(refreshTelemetry, 2000);
