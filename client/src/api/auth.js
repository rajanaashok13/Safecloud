import { apiRequest, clearCsrfToken, initCsrf } from './http.js';

export { initCsrf };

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
  clearCsrfToken();
  await initCsrf();
}
