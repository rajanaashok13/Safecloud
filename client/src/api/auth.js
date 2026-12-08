let csrfToken = null;

export async function initCsrf() {
  const response = await fetch('/api/auth/csrf', {
    method: 'GET',
    credentials: 'include',
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || 'Failed to initialize CSRF token.');
  }
  csrfToken = data.csrfToken;
  return csrfToken;
}

async function apiRequest(path, { method = 'GET', body } = {}) {
  const isMutation = method !== 'GET' && method !== 'HEAD';
  if (isMutation && !csrfToken) {
    await initCsrf();
  }

  const headers = {};
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (isMutation && csrfToken) {
    headers['X-CSRF-Token'] = csrfToken;
  }

  const response = await fetch(path, {
    method,
    credentials: 'include',
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const error = new Error(data.error || 'Request failed.');
    error.status = response.status;
    error.details = data.details || null;
    throw error;
  }

  if (data.csrfToken) {
    csrfToken = data.csrfToken;
  }

  return data;
}

export async function fetchCurrentUser() {
  try {
    const data = await apiRequest('/api/auth/me');
    return data.user;
  } catch (error) {
    if (error.status === 401) {
      return null;
    }
    throw error;
  }
}

export async function signupRequest({ name, email, password }) {
  const data = await apiRequest('/api/auth/signup', {
    method: 'POST',
    body: { name, email, password },
  });
  return data.user;
}

export async function loginRequest({ email, password }) {
  const data = await apiRequest('/api/auth/login', {
    method: 'POST',
    body: { email, password },
  });
  return data.user;
}

export async function logoutRequest() {
  await apiRequest('/api/auth/logout', { method: 'POST' });
  csrfToken = null;
  await initCsrf();
}
