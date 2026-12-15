// Sunset scroll: turns your scroll position into time of day.
//   p = 0 at the top of the page (midday) ... p = 1 at the bottom (night).
// Every frame we blend between a few "keyframe" palettes and write the result
// into CSS variables on <html>. style.css uses those variables for the sky,
// sun, hills, cards and text, so the whole page changes colour together.
(() => {
  const root = document.documentElement;

  // Each keyframe: at scroll position `at`, these are the colours [r, g, b, alpha].
  const KEYFRAMES = [
    { at: 0.00, name: 'Midday',
      sky1: [61, 155, 255, 1], sky2: [143, 208, 255, 1], sky3: [255, 240, 199, 1],
      sun: [255, 246, 194, 1], glow: [255, 236, 150, 0.75],
      hill1: [106, 163, 111, 1], hill2: [75, 138, 90, 1], hill3: [47, 107, 68, 1],
      ink: [29, 21, 48, 1], inkSoft: [29, 21, 48, 0.68],
      card: [255, 255, 255, 0.55], cardBorder: [255, 255, 255, 0.7],
      field: [255, 255, 255, 0.7], fieldBorder: [29, 21, 48, 0.14],
      accent: [255, 106, 61, 1], accent2: [255, 179, 71, 1], track: [29, 21, 48, 0.1] },

    { at: 0.30, name: 'Golden hour',
      sky1: [74, 120, 214, 1], sky2: [255, 184, 112, 1], sky3: [255, 222, 150, 1],
      sun: [255, 214, 120, 1], glow: [255, 180, 90, 0.8],
      hill1: [150, 128, 90, 1], hill2: [112, 92, 70, 1], hill3: [74, 62, 54, 1],
      ink: [40, 20, 30, 1], inkSoft: [40, 20, 30, 0.7],
      card: [255, 246, 235, 0.5], cardBorder: [255, 255, 255, 0.6],
      field: [255, 250, 242, 0.7], fieldBorder: [60, 30, 30, 0.16],
      accent: [235, 84, 44, 1], accent2: [255, 160, 60, 1], track: [60, 30, 30, 0.12] },

    { at: 0.55, name: 'Sunset',
      sky1: [52, 46, 120, 1], sky2: [226, 92, 110, 1], sky3: [255, 158, 95, 1],
      sun: [255, 120, 70, 1], glow: [255, 90, 60, 0.85],
      hill1: [98, 56, 92, 1], hill2: [68, 38, 72, 1], hill3: [42, 24, 52, 1],
      ink: [255, 244, 238, 1], inkSoft: [255, 236, 228, 0.78],
      card: [40, 22, 60, 0.38], cardBorder: [255, 200, 190, 0.28],
      field: [30, 16, 46, 0.4], fieldBorder: [255, 220, 210, 0.22],
      accent: [255, 140, 90, 1], accent2: [255, 196, 120, 1], track: [255, 230, 220, 0.16] },

    { at: 0.78, name: 'Dusk',
      sky1: [22, 22, 70, 1], sky2: [78, 44, 112, 1], sky3: [176, 82, 110, 1],
      sun: [230, 80, 70, 1], glow: [200, 60, 70, 0.5],
      hill1: [40, 28, 66, 1], hill2: [28, 20, 50, 1], hill3: [16, 12, 34, 1],
      ink: [242, 240, 255, 1], inkSoft: [222, 218, 245, 0.75],
      card: [24, 20, 56, 0.45], cardBorder: [200, 190, 255, 0.2],
      field: [16, 12, 40, 0.5], fieldBorder: [210, 200, 255, 0.2],
      accent: [255, 150, 170, 1], accent2: [200, 160, 255, 1], track: [220, 210, 255, 0.14] },

    { at: 1.00, name: 'Night',
      sky1: [5, 8, 24, 1], sky2: [12, 18, 52, 1], sky3: [30, 34, 82, 1],
      sun: [180, 60, 60, 1], glow: [120, 40, 60, 0.0],
      hill1: [16, 18, 40, 1], hill2: [10, 12, 30, 1], hill3: [5, 6, 18, 1],
      ink: [236, 240, 255, 1], inkSoft: [200, 208, 240, 0.72],
      card: [14, 18, 44, 0.55], cardBorder: [160, 180, 255, 0.18],
      field: [8, 10, 30, 0.6], fieldBorder: [170, 185, 255, 0.18],
      accent: [150, 178, 255, 1], accent2: [196, 160, 255, 1], track: [170, 185, 255, 0.14] },
  ];

  const COLOR_VARS = {
    sky1: '--sky-1', sky2: '--sky-2', sky3: '--sky-3',
    sun: '--sun-color', glow: '--sun-glow',
    hill1: '--hill-1', hill2: '--hill-2', hill3: '--hill-3',
    ink: '--ink', inkSoft: '--ink-soft',
    card: '--card', cardBorder: '--card-border',
    field: '--field', fieldBorder: '--field-border',
    accent: '--accent', accent2: '--accent-2', track: '--track',
  };

  const clamp = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  // smoothstep: 0 before edge0, 1 after edge1, a soft S-curve in between.
  const smooth = (e0, e1, x) => { const t = clamp((x - e0) / (e1 - e0)); return t * t * (3 - 2 * t); };
  const rgba = (c) => `rgba(${Math.round(c[0])}, ${Math.round(c[1])}, ${Math.round(c[2])}, ${c[3].toFixed(3)})`;

  // Find the two keyframes around p and blend every colour between them.
  function palette(p) {
    let i = 0;
    while (i < KEYFRAMES.length - 2 && p > KEYFRAMES[i + 1].at) i++;
    const a = KEYFRAMES[i];
    const b = KEYFRAMES[i + 1];
    const t = smooth(0, 1, (p - a.at) / (b.at - a.at));
    const out = { name: t < 0.5 ? a.name : b.name };
    for (const key of Object.keys(COLOR_VARS)) {
      out[key] = a[key].map((v, j) => lerp(v, b[key][j], t));
    }
    return out;
  }

  // Sprinkle stars (only in the upper part of the sky, above the hills).
  const starBox = document.getElementById('stars');
  if (starBox) {
    const frag = document.createDocumentFragment();
    for (let n = 0; n < 140; n++) {
      const s = document.createElement('span');
      const size = Math.random() < 0.85 ? 1 + Math.random() * 1.5 : 2.5 + Math.random();
      s.className = 'star';
      s.style.cssText =
        `left:${Math.random() * 100}vw;top:${Math.random() * 68}vh;width:${size}px;height:${size}px;` +
        `--tw:${(2 + Math.random() * 4).toFixed(2)}s;--td:${(Math.random() * 4).toFixed(2)}s;`;
      frag.appendChild(s);
    }
    starBox.appendChild(frag);
  }

  const chip = document.getElementById('phaseChip');
  let ticking = false;

  function update() {
    ticking = false;
    const max = root.scrollHeight - window.innerHeight;
    const preset = document.body.dataset.skyProgress;
    const p = max > 10 ? clamp(window.scrollY / max) : (preset != null ? clamp(Number(preset)) : 0);
    const pal = palette(p);
    const style = root.style;

    for (const [key, cssVar] of Object.entries(COLOR_VARS)) style.setProperty(cssVar, rgba(pal[key]));

    // Sun: sinks from high in the sky to below the hills (~90vh), drifting right and growing.
    const sunP = smooth(0, 0.82, p);
    style.setProperty('--sun-y', `${lerp(16, 92, sunP).toFixed(2)}vh`);
    style.setProperty('--sun-x', `${lerp(74, 80, sunP).toFixed(2)}vw`);
    style.setProperty('--sun-size', `${lerp(120, 210, sunP).toFixed(1)}px`);

    // Moon rises in the last third; stars fade in; clouds fade out and drift.
    style.setProperty('--moon-y', `${lerp(80, 14, smooth(0.62, 1, p)).toFixed(2)}vh`);
    style.setProperty('--moon-o', smooth(0.62, 0.85, p).toFixed(3));
    style.setProperty('--stars-o', smooth(0.6, 0.92, p).toFixed(3));
    style.setProperty('--cloud-o', (0.9 * (1 - smooth(0.25, 0.7, p))).toFixed(3));
    style.setProperty('--cloud-shift', `${(p * 160).toFixed(1)}px`);

    // Horizon glow is a bump that peaks right at sunset (p ~ 0.55).
    const glow = Math.exp(-Math.pow((p - 0.55) / 0.16, 2));
    style.setProperty('--horizon-o', (0.1 + glow * 0.9).toFixed(3));

    if (chip && chip.textContent !== pal.name) chip.textContent = pal.name;
    document.body.classList.toggle('is-night', p > 0.85);
  }

  // Only recompute once per animation frame, however fast the scroll events arrive.
  function onScroll() {
    if (!ticking) { ticking = true; requestAnimationFrame(update); }
  }

  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onScroll);
  // The links list loads later and makes the page taller, so recompute when the size changes.
  if ('ResizeObserver' in window) new ResizeObserver(onScroll).observe(document.body);
  update();
})();
