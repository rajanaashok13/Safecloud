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

  return {
    blob: await response.blob(),
    contentType: response.headers.get('content-type') || '',
  };
}
