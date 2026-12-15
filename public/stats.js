// Dedicated authenticated Link Analytics page (/stats/:id).
(() => {
  const linkId = window.location.pathname.split('/').filter(Boolean)[1] || '';
  const userAvatar = document.getElementById('userAvatar');
  const userNameLabel = document.getElementById('userNameLabel');
  const logoutBtn = document.getElementById('logoutBtn');
  const pageAlert = document.getElementById('pageAlert');
  const slugHeading = document.getElementById('slugHeading');
  const targetLine = document.getElementById('targetLine');
  const datesLine = document.getElementById('datesLine');
  const totalClicksNum = document.getElementById('totalClicksNum');
  const visitBtn = document.getElementById('visitBtn');
  const copyBtn = document.getElementById('copyBtn');
  const flushNowBtn = document.getElementById('flushNowBtn');
  const deleteBtn = document.getElementById('deleteBtn');

  let currentSlug = null;

  function esc(str) {
    const d = document.createElement('div');
    d.textContent = str == null ? '' : String(str);
    return d.innerHTML;
  }

  function showAlert(type, msg) {
    pageAlert.className = `alert ${type}`;
    pageAlert.textContent = msg;
  }

  function renderBars(rows, keyName) {
    if (!rows || !rows.length) return `<p class="muted small">No flushed clicks recorded yet.</p>`;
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

  async function loadUser() {
    const res = await fetch('/api/auth/me');
    if (res.status === 401) { window.location.href = `/login?next=${encodeURIComponent(window.location.pathname)}`; return; }
    const data = await res.json().catch(() => ({}));
    if (data.user) {
      const name = data.user.name || data.user.email || `User #${data.user.id}`;
      userNameLabel.textContent = name;
      userAvatar.textContent = name.trim().charAt(0).toUpperCase() || 'U';
    }
  }

  async function loadPageStats() {
    const res = await fetch(`/links/${encodeURIComponent(linkId)}/stats`);
    if (res.status === 401) {
      window.location.href = `/login?next=${encodeURIComponent(window.location.pathname)}`;
      return;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      slugHeading.textContent = 'Link not found';
      targetLine.textContent = 'This link does not exist, was deleted, or belongs to another account.';
      document.getElementById('chartsGrid').classList.add('hidden');
      return;
    }

    currentSlug = data.slug;
    document.title = `/${data.slug} Analytics — Dusk`;
    slugHeading.textContent = `/${data.slug}`;
    targetLine.textContent = `Destination: ${data.targetUrl || ''}`;
    const created = data.createdAt ? new Date(data.createdAt).toLocaleString() : '—';
    const expires = data.expiresAt ? new Date(data.expiresAt).toLocaleString() : 'Never';
    datesLine.textContent = `Created: ${created}  ·  Expires: ${expires}`;
    totalClicksNum.textContent = String(data.totalClicks);
    visitBtn.href = `/${encodeURIComponent(data.slug)}`;

    document.getElementById('dailyBars').innerHTML = renderBars(data.last30Days, 'day');
    document.getElementById('refBars').innerHTML = renderBars(data.topReferrers, 'referrer');
    document.getElementById('countryBars').innerHTML = renderBars(data.topCountries, 'country');
    document.getElementById('uaBars').innerHTML = renderBars(data.topUserAgents, 'userAgent');
  }

  copyBtn.addEventListener('click', async () => {
    if (!currentSlug) return;
    await navigator.clipboard.writeText(`${window.location.origin}/${currentSlug}`);
    copyBtn.textContent = 'Copied!';
    setTimeout(() => { copyBtn.textContent = 'Copy URL'; }, 1200);
  });

  flushNowBtn.addEventListener('click', async () => {
    flushNowBtn.disabled = true;
    flushNowBtn.textContent = 'Flushing…';
    try {
      await fetch('/health/flush', { method: 'POST' });
      await loadPageStats();
      showAlert('ok', 'Flushed pending Redis click counters into Postgres.');
    } finally {
      flushNowBtn.disabled = false;
      flushNowBtn.textContent = 'Flush Redis to DB';
    }
  });

  deleteBtn.addEventListener('click', async () => {
    const res = await fetch(`/links/${encodeURIComponent(linkId)}`, { method: 'DELETE' });
    if (res.ok) {
      window.location.href = '/';
    } else {
      showAlert('err', 'Could not delete link.');
    }
  });

  document.querySelectorAll('[data-cc]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!currentSlug) return;
      const cc = btn.getAttribute('data-cc');
      const r = await fetch(`/${encodeURIComponent(currentSlug)}`, {
        headers: { 'X-Country': cc },
        redirect: 'manual',
      });
      if (r.status === 429) {
        showAlert('warn', `Rate limit hit (429). Retry-After: ${r.headers.get('retry-after') || 10}s`);
      } else {
        showAlert('ok', `Recorded +1 click from ${cc} in Redis (press "Flush Redis to DB" to update charts immediately).`);
      }
    });
  });

  logoutBtn.addEventListener('click', async () => {
    await fetch('/api/auth/logout', { method: 'POST' });
    window.location.href = '/login';
  });

  loadUser();
  loadPageStats();
})();
