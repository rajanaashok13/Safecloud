import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.jsx';
import {
  deleteDocument,
  fetchDocumentContent,
  fetchMyDocuments,
  revokeShare,
  shareDocument,
  uploadDocument,
} from '../api/documents.js';

const MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024;

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function sanitizeDownloadFilename(rawName) {
  const str = String(rawName || 'document');
  const base = str.split(/[/\\]/).pop() || 'document';
  const cleaned = base.replace(/[\x00-\x1f\x7f"\\/;<>:|?*]/g, '_').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'document';
  }
  return cleaned;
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
  const [busyDocId, setBusyDocId] = useState(null);
  const [shareForms, setShareForms] = useState({});
  const [preview, setPreview] = useState(null);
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

  useEffect(() => {
    return () => {
      if (preview?.url) {
        URL.revokeObjectURL(preview.url);
      }
    };
  }, [preview]);

  function closePreview() {
    setPreview((current) => {
      if (current?.url) {
        URL.revokeObjectURL(current.url);
      }
      return null;
    });
  }

  async function handleLogout() {
    setError('');
    setLoggingOut(true);
    try {
      closePreview();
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

  async function handleView(doc) {
    setError('');
    setNotice('');
    setBusyDocId(doc.id);
    try {
      const { blob, contentType } = await fetchDocumentContent(doc.id, 'view');
      const serverType = contentType.split(';')[0].trim().toLowerCase();
      const effectiveType = serverType || doc.mimeType;

      if (effectiveType === 'text/plain') {
        const text = await blob.text();
        closePreview();
        setPreview({
          id: doc.id,
          name: doc.originalName,
          mimeType: 'text/plain',
          text,
        });
      } else {
        const objectUrl = URL.createObjectURL(blob);
        closePreview();
        setPreview({
          id: doc.id,
          name: doc.originalName,
          mimeType: effectiveType,
          url: objectUrl,
        });
      }
    } catch (err) {
      setError(err.message || 'Unable to view document.');
    } finally {
      setBusyDocId(null);
    }
  }

  async function handleDownload(doc) {
    setError('');
    setNotice('');
    setBusyDocId(doc.id);
    try {
      const { blob } = await fetchDocumentContent(doc.id, 'download');
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = sanitizeDownloadFilename(doc.originalName);
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    } catch (err) {
      setError(err.message || 'Unable to download document.');
    } finally {
      setBusyDocId(null);
    }
  }

  function updateShareForm(docId, patch) {
    setShareForms((prev) => ({
      ...prev,
      [docId]: {
        email: prev[docId]?.email ?? '',
        level: prev[docId]?.level ?? 'view',
        ...patch,
      },
    }));
  }

  async function handleShareSubmit(event, doc) {
    event.preventDefault();
    setError('');
    setNotice('');

    const form = shareForms[doc.id] || { email: '', level: 'view' };
    const trimmedEmail = form.email.trim();
    if (!trimmedEmail) {
      setError('Recipient email is required.');
      return;
    }

    setBusyDocId(doc.id);
    try {
      const updated = await shareDocument(doc.id, {
        email: trimmedEmail,
        level: form.level,
      });
      setOwnedDocs((prev) =>
        prev.map((item) => (item.id === doc.id ? updated : item))
      );
      updateShareForm(doc.id, { email: '' });
      setNotice(`Updated sharing for "${doc.originalName}".`);
    } catch (err) {
      setError(err.message || 'Failed to share document.');
    } finally {
      setBusyDocId(null);
    }
  }

  async function handleRevoke(doc, shareUserId) {
    setError('');
    setNotice('');
    setBusyDocId(doc.id);
    try {
      const updated = await revokeShare(doc.id, shareUserId);
      setOwnedDocs((prev) =>
        prev.map((item) => (item.id === doc.id ? updated : item))
      );
      setNotice(`Revoked access to "${doc.originalName}".`);
    } catch (err) {
      setError(err.message || 'Failed to revoke access.');
    } finally {
      setBusyDocId(null);
    }
  }

  async function handleDelete(doc) {
    setError('');
    setNotice('');
    setBusyDocId(doc.id);
    try {
      await deleteDocument(doc.id);
      setOwnedDocs((prev) => prev.filter((item) => item.id !== doc.id));
      if (preview?.id === doc.id) {
        closePreview();
      }
      setNotice(`Deleted "${doc.originalName}".`);
    } catch (err) {
      setError(err.message || 'Failed to delete document.');
    } finally {
      setBusyDocId(null);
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
          <div className="doc-actions">
            <Link to="/audit" className="btn btn-secondary nav-link">
              Audit trail
            </Link>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={handleLogout}
              disabled={loggingOut}
            >
              {loggingOut ? 'Logging out…' : 'Log out'}
            </button>
          </div>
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

      {preview && (
        <section className="card section-card" aria-label="Document preview">
          <div className="header-row">
            <div>
              <h2>Preview: {preview.name}</h2>
              <p className="muted">{preview.mimeType}</p>
            </div>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={closePreview}
            >
              Close
            </button>
          </div>

          {preview.mimeType === 'text/plain' && (
            <pre className="preview-text">{preview.text}</pre>
          )}
          {(preview.mimeType === 'image/png' || preview.mimeType === 'image/jpeg') && (
            <img src={preview.url} alt={preview.name} className="preview-image" />
          )}
          {preview.mimeType === 'application/pdf' && (
            <iframe
              src={preview.url}
              title={preview.name}
              className="preview-frame"
            />
          )}
          {preview.mimeType !== 'text/plain' &&
            preview.mimeType !== 'image/png' &&
            preview.mimeType !== 'image/jpeg' &&
            preview.mimeType !== 'application/pdf' && (
              <iframe
                src={preview.url}
                title={preview.name}
                className="preview-frame"
                sandbox=""
              />
            )}
        </section>
      )}

      <section className="card section-card">
        <h2>Owned by me</h2>
        {loadingDocs ? (
          <p className="muted">Loading documents…</p>
        ) : ownedDocs.length === 0 ? (
          <p className="muted">You have not uploaded any documents yet.</p>
        ) : (
          <ul className="doc-list">
            {ownedDocs.map((doc) => {
              const shareForm = shareForms[doc.id] || { email: '', level: 'view' };
              const shares = doc.shares || [];

              return (
                <li key={doc.id} className="doc-item">
                  <div className="doc-row">
                    <div>
                      <strong>{doc.originalName}</strong>
                      <div className="doc-meta">
                        {doc.mimeType} · {formatBytes(doc.size)} ·{' '}
                        {new Date(doc.createdAt).toLocaleString()}
                      </div>
                    </div>
                    <div className="doc-actions">
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => handleView(doc)}
                        disabled={busyDocId === doc.id}
                      >
                        View
                      </button>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => handleDownload(doc)}
                        disabled={busyDocId === doc.id}
                      >
                        Download
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger"
                        onClick={() => handleDelete(doc)}
                        disabled={busyDocId === doc.id}
                      >
                        Delete
                      </button>
                    </div>
                  </div>

                  <form
                    className="share-form"
                    onSubmit={(e) => handleShareSubmit(e, doc)}
                  >
                    <input
                      type="email"
                      placeholder="Recipient email"
                      value={shareForm.email}
                      onChange={(e) =>
                        updateShareForm(doc.id, { email: e.target.value })
                      }
                      required
                    />
                    <select
                      aria-label="Share permission level"
                      value={shareForm.level}
                      onChange={(e) =>
                        updateShareForm(doc.id, { level: e.target.value })
                      }
                    >
                      <option value="view">View</option>
                      <option value="download">Download</option>
                    </select>
                    <button
                      type="submit"
                      className="btn btn-secondary"
                      disabled={busyDocId === doc.id}
                    >
                      Share
                    </button>
                  </form>

                  {shares.length > 0 && (
                    <ul className="share-list">
                      {shares.map((share) => (
                        <li key={share.userId} className="share-item">
                          <span>
                            {share.name ? `${share.name} (${share.email})` : share.email} —{' '}
                            <strong>{share.permission}</strong>
                          </span>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => handleRevoke(doc, share.userId)}
                            disabled={busyDocId === doc.id}
                          >
                            Revoke
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              );
            })}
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
              <li key={doc.id} className="doc-item doc-row">
                <div>
                  <strong>{doc.originalName}</strong>
                  <div className="doc-meta">
                    Owner: {doc.owner?.name || doc.owner?.email} · Permission:{' '}
                    {doc.permission} · {doc.mimeType} · {formatBytes(doc.size)}
                  </div>
                </div>
                <div className="doc-actions">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => handleView(doc)}
                    disabled={busyDocId === doc.id}
                  >
                    View
                  </button>
                  {doc.permission === 'download' && (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => handleDownload(doc)}
                      disabled={busyDocId === doc.id}
                    >
                      Download
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
