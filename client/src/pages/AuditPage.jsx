import { useCallback, useEffect, useState } from 'react';
import Navbar from '../components/Navbar.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import { fetchAuditLogs, verifyAuditChain } from '../api/audit.js';

const PAGE_LIMIT = 20;

const ACTION_BADGE_CLASS = {
  upload: 'action-upload',
  share: 'action-share',
  view: 'action-view',
  download: 'action-download',
  revoke: 'action-revoke',
  delete: 'action-delete',
  signup: 'action-auth',
  login: 'action-auth',
  logout: 'action-auth',
  admin_grant: 'action-admin',
};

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
  const { user } = useAuth();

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

  const [verifying, setVerifying] = useState(false);
  const [verifyResult, setVerifyResult] = useState(null);
  const [verifyError, setVerifyError] = useState('');

  const isAdmin = user?.role === 'admin';

  const loadPage = useCallback(async (targetPage) => {
    setLoading(true);
    setError('');
    try {
      const data = await fetchAuditLogs({ page: targetPage, limit: PAGE_LIMIT });
      setEntries(data.entries || []);
      setPagination(
        data.pagination || {
          page: targetPage,
          limit: PAGE_LIMIT,
          total: 0,
          totalPages: 1,
        }
      );
    } catch (err) {
      setError(err.message || 'Failed to load audit trail.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadPage(page);
  }, [page, loadPage]);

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
    <div className="page-shell">
      <Navbar onError={setError} />

      <main className="page-main">
        <section className="card">
          <div className="section-head">
            <div>
              <h1>Audit Trail</h1>
              <p className="muted">
                {isAdmin
                  ? 'Viewing all system and document events (other users’ logins are excluded).'
                  : 'Viewing append-only activity for documents you own, including deleted files.'}
              </p>
            </div>
          </div>

          {isAdmin && (
            <div className="verify-bar">
              <div className="verify-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={handleVerifyChain}
                  disabled={verifying}
                >
                  {verifying ? 'Verifying chain…' : 'Verify chain'}
                </button>
                <span className="muted verify-hint">
                  Record the verified head hash outside the database to detect full-database rewrites.
                </span>
              </div>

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
                  <div className="verify-result-header">
                    <span className={`badge ${verifyResult.ok ? 'badge-download' : 'badge-danger-pill'}`}>
                      {verifyResult.ok ? 'Verified' : 'Broken'}
                    </span>
                    <strong>
                      {verifyResult.ok
                        ? 'Hash chain intact.'
                        : `Broken at seq #${verifyResult.firstBrokenSeq ?? '?'}: ${verifyResult.error}`}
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
            <p className="state-text" role="status">
              Loading audit trail…
            </p>
          ) : error ? (
            <div className="alert state-alert" role="alert">
              <span>{error}</span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => loadPage(page)}
              >
                Retry
              </button>
            </div>
          ) : entries.length === 0 ? (
            <div className="empty-state">
              <p className="empty-title">No audit entries yet</p>
              <p className="muted">
                {isAdmin
                  ? 'Account and document events will appear here as users interact with Safecloud.'
                  : 'Upload, share, view, or download one of your documents on the Documents page to see recorded events here.'}
              </p>
            </div>
          ) : (
            <>
              <div className="table-wrap">
                <table className="audit-table">
                  <thead>
                    <tr>
                      <th>Seq</th>
                      <th>Action</th>
                      <th>Actor</th>
                      <th>Document</th>
                      <th>Details</th>
                      <th>Time</th>
                    </tr>
                  </thead>
                  <tbody>
                    {entries.map((entry) => {
                      const badgeClass =
                        ACTION_BADGE_CLASS[entry.action] || 'action-auth';
                      return (
                        <tr key={entry.id}>
                          <td className="mono-cell">#{entry.seq}</td>
                          <td>
                            <span className={`action-badge ${badgeClass}`}>
                              {entry.action}
                            </span>
                          </td>
                          <td>
                            {entry.actor ? (
                              <div className="actor-cell">
                                <span>{entry.actor.name}</span>
                                <span className="cell-sub">{entry.actor.email}</span>
                              </div>
                            ) : (
                              'System'
                            )}
                          </td>
                          <td>{entry.document ? entry.document.name : '—'}</td>
                          <td className="details-cell">{formatMetadata(entry.metadata)}</td>
                          <td className="time-cell">
                            {new Date(entry.timestamp).toLocaleString()}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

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
    </div>
  );
}
