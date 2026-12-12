'use strict';
let loginCsrf = null;
let loginTempToken = null;
let captchaWidget = null;
let captchaRequired = false;
const loginError = document.getElementById('login-error');
const signIn = document.getElementById('sign-in');
signIn.disabled = true;

async function authRequest(action, body) {
  const res = await fetch(`/api/auth/${action}`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(loginCsrf ? { 'X-CSRF-Token': loginCsrf } : {}) },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Unable to sign in.');
  return data;
}

function handleLogin(data) {
  if (data.status === '2fa_required') {
    loginTempToken = data.tempToken;
    document.getElementById('admin-login-form').hidden = true;
    document.getElementById('admin-otp-form').hidden = false;
    document.getElementById('otp').focus();
    return;
  }
  if (data.user?.role !== 'admin') throw new Error('Administrator access required.');
  loginCsrf = data.csrfToken;
  document.getElementById('password').value = '';
  if (data.status === 'change_password') {
    document.getElementById('admin-login-form').hidden = true;
    document.getElementById('admin-otp-form').hidden = true;
    document.getElementById('admin-password-form').hidden = false;
    document.getElementById('current-password').focus();
  } else window.location.replace('/admin');
}

document.getElementById('admin-login-form').addEventListener('submit', async event => {
  event.preventDefault();
  loginError.textContent = '';
  signIn.disabled = true;
  try {
    handleLogin(await authRequest('login', {
      username: document.getElementById('username').value.trim(),
      password: document.getElementById('password').value,
      turnstileToken: captchaRequired ? window.turnstile.getResponse(captchaWidget) : undefined,
    }));
  } catch (err) {
    loginError.textContent = err.message;
    if (captchaRequired && captchaWidget !== null) window.turnstile.reset(captchaWidget);
  } finally { signIn.disabled = captchaRequired; }
});
document.getElementById('admin-otp-form').addEventListener('submit', async event => {
  event.preventDefault();
  loginError.textContent = '';
  try {
    handleLogin(await authRequest('verify-otp', { tempToken: loginTempToken, otp: document.getElementById('otp').value.trim() }));
  } catch (err) { loginError.textContent = err.message; }
});
document.getElementById('admin-password-form').addEventListener('submit', async event => {
  event.preventDefault();
  loginError.textContent = '';
  try {
    await authRequest('change-password', {
      currentPassword: document.getElementById('current-password').value,
      newPassword: document.getElementById('new-password').value,
    });
    window.location.replace('/admin');
  } catch (err) { loginError.textContent = err.message; }
});

(async () => {
  try {
    const res = await fetch('/admin/login-config', { cache: 'no-store' });
    if (!res.ok) throw new Error('Unable to load sign-in configuration. Reload to try again.');
    const config = await res.json();
    captchaRequired = !!config.turnstileSiteKey;
    if (!captchaRequired) { signIn.disabled = false; return; }
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.onload = () => {
      window.turnstile.ready(() => {
        captchaWidget = window.turnstile.render('#captcha', {
          sitekey: config.turnstileSiteKey, theme: 'dark',
          callback: () => { signIn.disabled = false; },
          'expired-callback': () => { signIn.disabled = true; },
          'error-callback': () => { signIn.disabled = true; },
        });
      });
    };
    script.onerror = () => { loginError.textContent = 'Unable to load captcha. Reload to try again.'; };
    document.head.appendChild(script);
  } catch (err) { loginError.textContent = err.message; }
})();
