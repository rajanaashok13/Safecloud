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

export function setCsrfToken(token) {
  csrfToken = token;
}

export function clearCsrfToken() {
  csrfToken = null;
}

export async function apiRequest(
  path,
  { method = 'GET', body } = {},
  retriedCsrf = false
) {
  const isMutation = method !== 'GET' && method !== 'HEAD';
  if (isMutation && !csrfToken) {
    await initCsrf();
  }

  const headers = {};
  const isFormData = typeof FormData !== 'undefined' && body instanceof FormData;
  if (body !== undefined && !isFormData) {
    headers['Content-Type'] = 'application/json';
  }
  if (isMutation && csrfToken) {
    headers['X-CSRF-Token'] = csrfToken;
  }

  const response = await fetch(path, {
    method,
    credentials: 'include',
    headers,
    body: body === undefined ? undefined : isFormData ? body : JSON.stringify(body),
  });

  const data = await response.json().catch(() => ({}));

  if (
    isMutation &&
    !retriedCsrf &&
    response.status === 403 &&
    typeof data.error === 'string' &&
    data.error.toLowerCase().includes('csrf')
  ) {
    await initCsrf();
    return apiRequest(path, { method, body }, true);
  }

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
