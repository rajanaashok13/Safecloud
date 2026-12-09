import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.jsx';
import { fetchMyDocuments, uploadDocument } from '../api/documents.js';

const MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024;

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export default function HomePage() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const fileInputRef = useRef(null);

  const [loggingOut, setLoggingOut] = useState(false);
  const [selectedFile, setSelectedFile] = useState(null);
  const [uploading, setUploading] = useState(false);
  const [loadingDocs, setLoadingDocs] = useState(true);
  const [ownedDocs, setOwnedDocs] = useState([]);
  const [sharedDocs, setSharedDocs] = useState([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function loadDocuments() {
    setLoadingDocs(true);
    try {
      const data = await fetchMyDocuments();
      setOwnedDocs(data.owned || []);
      setSharedDocs(data.shared || []);
    } catch (err) {
      setError(err.message || 'Failed to load documents.');
    } finally {
      setLoadingDocs(false);
    }
  }

  useEffect(() => {
    loadDocuments();
  }, []);

  async function handleLogout() {
    setError('');
    setLoggingOut(true);
    try {
      await logout();
      navigate('/login', { replace: true });
    } catch (err) {
      setError(err.message || 'Unable to log out.');
      setLoggingOut(false);
    }
  }

  async function handleUpload(event) {
    event.preventDefault();
    setError('');
    setNotice('');

    if (!selectedFile) {
      setError('Please choose a file to upload.');
      return;
    }

    if (selectedFile.size === 0) {
      setError('Empty files cannot be uploaded.');
      return;
    }

    if (selectedFile.size > MAX_FILE_SIZE_BYTES) {
      setError('File exceeds the 5 MB size limit.');
      return;
    }

    setUploading(true);
    try {
      const uploaded = await uploadDocument(selectedFile);
      setOwnedDocs((prev) => [uploaded, ...prev]);
      setSelectedFile(null);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
      setNotice(`Uploaded "${uploaded.originalName}".`);
    } catch (err) {
      setError(err.message || 'Failed to upload document.');
    } finally {
      setUploading(false);
    }
  }

  return (
    <main className="container container-wide">
      <section className="card">
        <div className="header-row">
          <div>
            <h1>TrustVault</h1>
            <p className="muted">
              Signed in as {user?.name} ({user?.email})
            </p>
          </div>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={handleLogout}
            disabled={loggingOut}
          >
            {loggingOut ? 'Logging out…' : 'Log out'}
          </button>
        </div>

        {notice && (
          <div className="notice" role="status">
            {notice}
          </div>
        )}

        {error && (
          <div className="alert" role="alert">
            {error}
          </div>
        )}

        <form onSubmit={handleUpload} className="upload-form">
          <label className="field">
            <span>Upload document (PDF, PNG, JPG, TXT — max 5 MB)</span>
            <input
              ref={fileInputRef}
              type="file"
              accept=".pdf,.png,.jpg,.jpeg,.txt"
              onChange={(e) => setSelectedFile(e.target.files?.[0] || null)}
            />
          </label>
          <button type="submit" className="btn" disabled={uploading}>
            {uploading ? 'Uploading…' : 'Upload'}
          </button>
        </form>
      </section>

      <section className="card section-card">
        <h2>Owned by me</h2>
        {loadingDocs ? (
          <p className="muted">Loading documents…</p>
        ) : ownedDocs.length === 0 ? (
          <p className="muted">You have not uploaded any documents yet.</p>
        ) : (
          <ul className="doc-list">
            {ownedDocs.map((doc) => (
              <li key={doc.id} className="doc-item">
                <div>
                  <strong>{doc.originalName}</strong>
                  <div className="doc-meta">
                    {doc.mimeType} · {formatBytes(doc.size)} ·{' '}
                    {new Date(doc.createdAt).toLocaleString()}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card section-card">
        <h2>Shared with me</h2>
        {loadingDocs ? (
          <p className="muted">Loading documents…</p>
        ) : sharedDocs.length === 0 ? (
          <p className="muted">No documents have been shared with you.</p>
        ) : (
          <ul className="doc-list">
            {sharedDocs.map((doc) => (
              <li key={doc.id} className="doc-item">
                <div>
                  <strong>{doc.originalName}</strong>
                  <div className="doc-meta">
                    Owner: {doc.owner?.name || doc.owner?.email} · Permission:{' '}
                    {doc.permission} · {doc.mimeType} · {formatBytes(doc.size)}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
