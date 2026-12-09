import { useState } from 'react';
import { NavLink, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.jsx';

export default function Navbar({ onBeforeLogout, onError }) {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const [loggingOut, setLoggingOut] = useState(false);

  async function handleLogout() {
    setLoggingOut(true);
    try {
      if (onBeforeLogout) {
        onBeforeLogout();
      }
      await logout();
      navigate('/login', { replace: true });
    } catch (err) {
      if (onError) {
        onError(err.message || 'Unable to log out.');
      }
      setLoggingOut(false);
    }
  }

  return (
    <header className="topbar">
      <div className="topbar-inner">
        <div className="topbar-left">
          <NavLink to="/" className="brand">
            <span className="brand-mark" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M12 3l7 3v6c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V6l7-3z" />
              </svg>
            </span>
            <span>Safecloud</span>
          </NavLink>

          <nav className="topnav" aria-label="Primary">
            <NavLink
              to="/"
              end
              className={({ isActive }) =>
                isActive ? 'topnav-link is-active' : 'topnav-link'
              }
            >
              Documents
            </NavLink>
            <NavLink
              to="/audit"
              className={({ isActive }) =>
                isActive ? 'topnav-link is-active' : 'topnav-link'
              }
            >
              Audit
            </NavLink>
          </nav>
        </div>

        <div className="topbar-right">
          <div className="user-chip">
            <span className="user-name">{user?.name}</span>
            <span className="user-email">{user?.email}</span>
            {user?.role === 'admin' && (
              <span className="badge badge-admin">Admin</span>
            )}
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={handleLogout}
            disabled={loggingOut}
          >
            {loggingOut ? 'Logging out…' : 'Log out'}
          </button>
        </div>
      </div>
    </header>
  );
}
