const form = document.getElementById('loginForm');
const error = document.getElementById('error');
const button = document.getElementById('loginButton');
form.addEventListener('submit', async event => {
  event.preventDefault();
  error.textContent = '';
  button.disabled = true;
  try {
    const response = await fetch('/api/login', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: document.getElementById('password').value }),
    });
    if (!response.ok) {
      const result = await response.json();
      throw new Error(result.error || 'Inloggen mislukt');
    }
    window.location.assign('/');
  } catch (e) {
    error.textContent = e.message || 'Probeer het opnieuw';
    button.disabled = false;
  }
});
