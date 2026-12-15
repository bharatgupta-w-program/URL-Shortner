// Renders a Sunset-themed HTML page for real browser navigations on 404 / 410,
// while API / CLI / benchmark clients continue receiving JSON.

const esc = (s) => String(s || '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

const wantsHtml = (req) => /\btext\/html\b/i.test(req.get('accept') || '');

function renderStatusHtml({ code, title, message, skyProgress = '0.72' }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${code} ${esc(title)} — Dusk</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,500;9..144,700&family=Inter:wght@400;500;600&display=swap" rel="stylesheet" />
  <link rel="stylesheet" href="/static/style.css" />
</head>
<body data-sky-progress="${esc(skyProgress)}">
  <div class="sky" aria-hidden="true">
    <div class="stars" id="stars"></div>
    <div class="shooting-star"></div>
    <div class="moon"></div>
    <div class="sun"><div class="sun-core"></div></div>
    <div class="horizon-glow"></div>
    <svg class="hills" viewBox="0 0 1440 320" preserveAspectRatio="none">
      <path class="hill hill-back"  d="M0,170 C180,110 330,150 480,120 C650,85 780,150 960,115 C1120,85 1290,130 1440,105 L1440,320 L0,320 Z" />
      <path class="hill hill-mid"   d="M0,215 C160,175 300,230 470,195 C640,160 760,225 930,200 C1110,172 1260,225 1440,190 L1440,320 L0,320 Z" />
      <path class="hill hill-front" d="M0,262 C200,232 360,282 560,255 C760,228 900,284 1100,262 C1250,246 1350,270 1440,258 L1440,320 L0,320 Z" />
    </svg>
  </div>

  <header class="topbar">
    <a class="brand" href="/"><span class="brand-dot"></span>Dusk</a>
    <span class="phase-chip" id="phaseChip">Dusk</span>
    <a class="btn btn-ghost" href="/">Dashboard</a>
  </header>

  <main class="status-center">
    <div class="glass status-card">
      <div class="status-code">${code}</div>
      <h2>${esc(title)}</h2>
      <p class="muted" style="margin:12px 0 24px;">${esc(message)}</p>
      <a class="btn btn-primary" href="/">Go to Dusk Dashboard</a>
    </div>
  </main>

  <script src="/static/sky.js"></script>
</body>
</html>`;
}

module.exports = { wantsHtml, renderStatusHtml };
