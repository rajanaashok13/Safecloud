import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.jsx';
import { fetchAuditLogs, verifyAuditChain } from '../api/audit.js';

const PAGE_LIMIT = 20;

function formatMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object') {
    return '—';
  }
  const parts = [];
  if (metadata.targetEmail) {
    parts.push(`target: ${metadata.targetEmail}`);
  } else if (metadata.targetUserId) {
    parts.push(`targetUserId: ${metadata.targetUserId}`);
  }
  if (metadata.previousLevel !== undefined && metadata.newLevel) {
    parts.push(
      metadata.previousLevel
        ? `level: ${metadata.previousLevel} -> ${metadata.newLevel}`
        : `level: ${metadata.newLevel}`
    );
  } else if (metadata.level) {
    parts.push(`level: ${metadata.level}`);
  }
  if (metadata.source) {
    parts.push(`source: ${metadata.source}`);
  }
  if (metadata.mimeType) {
    parts.push(`type: ${metadata.mimeType}`);
  }
  return parts.length > 0 ? parts.join(' · ') : '—';
}

export default function AuditPage() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();

  const [entries, setEntries] = useState([]);
  const [page, setPage] = useState(1);
  const [pagination, setPagination] = useState({
    page: 1,
    limit: PAGE_LIMIT,
    total: 0,
    totalPages: 1,
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [loggingOut, setLoggingOut] = useState(false);

  const [verifying, setVerifying] = useState(false);
  const [verifyResult, setVerifyResult] = useState(null);
  const [verifyError, setVerifyError] = useState('');

  const isAdmin = user?.role === 'admin';

  useEffect(() => {
    let active = true;

    async function loadPage() {
      setLoading(true);
      setError('');
      try {
        const data = await fetchAuditLogs({ page, limit: PAGE_LIMIT });
        if (active) {
          setEntries(data.entries || []);
          setPagination(
            data.pagination || {
              page,
              limit: PAGE_LIMIT,
              total: 0,
              totalPages: 1,
            }
          );
        }
      } catch (err) {
        if (active) {
          setError(err.message || 'Failed to load audit trail.');
        }
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    }

    loadPage();
    return () => {
      active = false;
    };
  }, [page]);

  async function handleLogout() {
    setLoggingOut(true);
    try {
      await logout();
      navigate('/login', { replace: true });
    } catch (err) {
      setError(err.message || 'Unable to log out.');
      setLoggingOut(false);
    }
  }

  async function handleVerifyChain() {
    setVerifying(true);
    setVerifyError('');
    setVerifyResult(null);
    try {
      const result = await verifyAuditChain();
      setVerifyResult(result);
    } catch (err) {
      setVerifyError(err.message || 'Failed to verify audit chain.');
    } finally {
      setVerifying(false);
    }
  }

  return (
    <main className="container container-wide">
      <section className="card">
        <div className="header-row">
          <div>
            <h1>Audit Trail</h1>
            <p className="muted">
              {isAdmin
                ? 'Viewing system-wide audit entries (excluding other users’ logins).'
                : 'Viewing audit entries for documents you own.'}
            </p>
          </div>
          <div className="doc-actions">
            <Link to="/" className="btn btn-secondary nav-link">
              Documents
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

        {isAdmin && (
          <div className="verify-bar">
            <button
              type="button"
              className="btn"
              onClick={handleVerifyChain}
              disabled={verifying}
            >
              {verifying ? 'Verifying chain…' : 'Verify chain'}
            </button>

            {verifyError && (
              <div className="alert verify-status" role="alert">
                {verifyError}
              </div>
            )}

            {verifyResult && (
              <div
                className={verifyResult.ok ? 'notice verify-status' : 'alert verify-status'}
                role="status"
              >
                <div>
                  <strong>
                    {verifyResult.ok
                      ? 'Audit chain verified.'
                      : `Audit chain broken at seq #${verifyResult.firstBrokenSeq ?? '?'}: ${verifyResult.error}`}
                  </strong>
                </div>
                <div className="verify-details">
                  <span>Entries: {verifyResult.count}</span>
                  <span>Head seq: {verifyResult.headSeq ?? '—'}</span>
                  <span className="hash-mono">
                    Head hash: {verifyResult.headHash ?? '—'}
                  </span>
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      <section className="card section-card">
        {loading ? (
          <p className="muted" role="status">
            Loading audit trail…
          </p>
        ) : error ? (
          <div className="alert" role="alert">
            {error}
          </div>
        ) : entries.length === 0 ? (
          <p className="muted">No audit entries found.</p>
        ) : (
          <>
            <ul className="doc-list">
              {entries.map((entry) => (
                <li key={entry.id} className="doc-item">
                  <div className="doc-row">
                    <strong>
                      #{entry.seq} · {entry.action}
                    </strong>
                    <span className="doc-meta">
                      {new Date(entry.timestamp).toLocaleString()}
                    </span>
                  </div>
                  <div className="doc-meta">
                    Actor:{' '}
                    {entry.actor
                      ? `${entry.actor.name} (${entry.actor.email})`
                      : 'System'}
                  </div>
                  <div className="doc-meta">
                    Document: {entry.document ? entry.document.name : '—'}
                  </div>
                  <div className="doc-meta">
                    Details: {formatMetadata(entry.metadata)}
                  </div>
                </li>
              ))}
            </ul>

            <div className="pagination-row">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={page <= 1 || loading}
              >
                Previous
              </button>
              <span className="muted pagination-label">
                Page {pagination.page} of {pagination.totalPages} ({pagination.total} total)
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() =>
                  setPage((p) => Math.min(pagination.totalPages, p + 1))
                }
                disabled={page >= pagination.totalPages || loading}
              >
                Next
              </button>
            </div>
          </>
        )}
      </section>
    </main>
  );
}
