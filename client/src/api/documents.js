import { apiRequest } from './http.js';

export async function fetchMyDocuments() {
  return apiRequest('/api/documents');
}

export async function uploadDocument(file) {
  const formData = new FormData();
  formData.append('file', file);
  const data = await apiRequest('/api/documents', {
    method: 'POST',
    body: formData,
  });
  return data.document;
}

export async function fetchDocumentContent(id, mode) {
  const endpoint = mode === 'download' ? 'download' : 'view';
  const response = await fetch(
    `/api/documents/${encodeURIComponent(id)}/${endpoint}`,
    {
      method: 'GET',
      credentials: 'include',
    }
  );

  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const error = new Error(data.error || 'Failed to access document.');
    error.status = response.status;
    throw error;
  }

  const contentType = response.headers.get('content-type') || '';
  const buffer = await response.arrayBuffer();
  const blob = new Blob([buffer], {
    type: contentType || 'application/octet-stream',
  });

  return {
    blob,
    contentType,
  };
}

export async function shareDocument(id, { email, level }) {
  const data = await apiRequest(
    `/api/documents/${encodeURIComponent(id)}/shares`,
    {
      method: 'POST',
      body: { email, level },
    }
  );
  return data.document;
}

export async function revokeShare(id, userId) {
  const data = await apiRequest(
    `/api/documents/${encodeURIComponent(id)}/shares/${encodeURIComponent(userId)}`,
    {
      method: 'DELETE',
    }
  );
  return data.document;
}

export async function deleteDocument(id) {
  return apiRequest(`/api/documents/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}
