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
