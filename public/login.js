// Login & Signup page logic (/login and /signup).
(() => {
  const tabLogin = document.getElementById('tabLogin');
  const tabSignup = document.getElementById('tabSignup');
  const nameField = document.getElementById('nameField');
  const nameInput = document.getElementById('nameInput');
  const emailInput = document.getElementById('emailInput');
  const passwordInput = document.getElementById('passwordInput');
  const authHeading = document.getElementById('authHeading');
  const submitAuthBtn = document.getElementById('submitAuthBtn');
  const authForm = document.getElementById('authForm');
  const authAlert = document.getElementById('authAlert');
  const demoLoginBtn = document.getElementById('demoLoginBtn');

  let mode = window.location.pathname === '/signup' ? 'signup' : 'login';

  function getNextUrl() {
    const next = new URLSearchParams(window.location.search).get('next') || '/';
    // Only allow relative same-site paths to prevent open-redirect vulnerabilities.
    return next.startsWith('/') && !next.startsWith('//') ? next : '/';
  }

  function showAlert(type, msg) {
    authAlert.className = `alert ${type}`;
    authAlert.textContent = msg;
  }

  function setMode(nextMode) {
    mode = nextMode;
    const isSignup = mode === 'signup';
    tabLogin.classList.toggle('active', !isSignup);
    tabSignup.classList.toggle('active', isSignup);
    tabLogin.setAttribute('aria-selected', String(!isSignup));
    tabSignup.setAttribute('aria-selected', String(isSignup));
    nameField.classList.toggle('hidden', !isSignup);
    nameInput.required = isSignup;
    authHeading.textContent = isSignup ? 'Create your account' : 'Sign in';
    submitAuthBtn.textContent = isSignup ? 'Create account' : 'Sign in';
    passwordInput.autocomplete = isSignup ? 'new-password' : 'current-password';
    authAlert.classList.add('hidden');
  }

  tabLogin.addEventListener('click', () => {
    history.replaceState(null, '', '/login' + window.location.search);
    setMode('login');
  });
  tabSignup.addEventListener('click', () => {
    history.replaceState(null, '', '/signup' + window.location.search);
    setMode('signup');
  });

  authForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    submitAuthBtn.disabled = true;
    try {
      const endpoint = mode === 'signup' ? '/api/auth/signup' : '/api/auth/login';
      const payload = {
        email: emailInput.value.trim(),
        password: passwordInput.value,
      };
      if (mode === 'signup') payload.name = nameInput.value.trim();

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));

      if (res.status === 429) {
        const wait = res.headers.get('retry-after') || data.retryAfter || 15;
        showAlert('warn', `Too many attempts (429). Please wait ${wait}s and try again.`);
        return;
      }
      if (!res.ok) {
        showAlert('err', data.error || `Sign-in failed (${res.status})`);
        return;
      }
      window.location.href = getNextUrl();
    } finally {
      submitAuthBtn.disabled = false;
    }
  });

  demoLoginBtn.addEventListener('click', async () => {
    demoLoginBtn.disabled = true;
    demoLoginBtn.textContent = 'Signing into Demo…';
    try {
      const res = await fetch('/api/auth/demo', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showAlert('err', data.error || 'Could not start demo session');
        return;
      }
      window.location.href = getNextUrl();
    } finally {
      demoLoginBtn.disabled = false;
      demoLoginBtn.textContent = 'One-click Demo Account (includes seeded links)';
    }
  });

  setMode(mode);
})();
