import { apiRequest } from './http.js';

export async function fetchAuditLogs({ page = 1, limit = 20 } = {}) {
  const params = new URLSearchParams({
    page: String(page),
    limit: String(limit),
  });
  return apiRequest(`/api/audit?${params.toString()}`);
}

export async function verifyAuditChain() {
  return apiRequest('/api/audit/verify');
}
