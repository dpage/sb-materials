import React, { useState, useEffect } from 'react';
import { Outlet, NavLink, useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../App';
import { useHelp } from './HelpContext';
import { useDeployment } from './DeploymentContext';
import { TEST_BANNER_RED } from './TestDeploymentBanner';
import { BackupFailureAlert } from './BackupFailureAlert';
import logoUrl from '../assets/sb-logo.png';

export function Layout() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const { open: openHelp, setTopic } = useHelp();
  const { testDeployment, deploymentLabel } = useDeployment();
  const [menuOpen, setMenuOpen] = useState(false);

  // Set help topic based on current route
  useEffect(() => {
    const path = location.pathname;
    if (path.startsWith('/reports/')) {
      setTopic('report-edit');
    } else if (path.startsWith('/collection-notes/')) {
      setTopic('collection-note-edit');
    } else if (path === '/collection-notes') {
      setTopic('collection-notes');
    } else if (path.startsWith('/travel/')) {
      setTopic('travel-edit');
    } else if (path === '/travel') {
      setTopic('travel');
    } else if (path.startsWith('/expenses/')) {
      setTopic('expense-edit');
    } else if (path === '/expenses') {
      setTopic('expenses');
    } else if (path === '/customers') {
      setTopic('customers');
    } else if (path === '/users') {
      setTopic('users');
    } else if (path === '/lookups') {
      setTopic('lookups');
    } else if (path === '/backups') {
      setTopic('backups');
    } else if (path === '/audit') {
      setTopic('audit');
    } else if (path === '/sales') {
      setTopic('sales');
    } else {
      setTopic('reports');
    }
  }, [location.pathname, setTopic]);

  const handleLogout = async () => {
    await logout();
    navigate('/login');
  };

  const navStyle = (isActive: boolean): React.CSSProperties => ({
    padding: '8px 12px',
    textDecoration: isActive ? 'underline' : 'none',
    textUnderlineOffset: 6,
    textDecorationThickness: 2,
    color: isActive ? '#1a5276' : '#57606a',
    background: 'transparent',
    fontSize: 14,
    fontWeight: isActive ? 700 : 500,
  });

  return (
    <div style={{ minHeight: '100vh' }}>
      <header
        style={{
          // The banner at the top of the page scrolls away, whilst this header
          // is sticky, so a test installation is tinted here as well: at no
          // scroll position should it be possible to mistake it for the live
          // system.
          background: testDeployment ? '#fff5f5' : '#ffffff',
          color: '#24292f',
          borderBottom: testDeployment ? `2px solid ${TEST_BANNER_RED}` : '1px solid #e1e4e8',
          padding: '0 20px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          height: 60,
          boxShadow: '0 1px 3px rgba(0,0,0,0.06)',
          position: 'sticky',
          top: 0,
          zIndex: 100,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 24 }}>
          <NavLink to="/" style={{ display: 'flex', alignItems: 'center', textDecoration: 'none' }}>
            <img src={logoUrl} alt="SB Materials" className="brand-logo" style={{ width: 'auto', display: 'block' }} />
          </NavLink>

          {testDeployment && (
            <span
              style={{
                background: TEST_BANNER_RED,
                color: '#ffffff',
                borderRadius: 4,
                padding: '3px 8px',
                fontSize: 12,
                fontWeight: 700,
                letterSpacing: 0.5,
                textTransform: 'uppercase',
                whiteSpace: 'nowrap',
              }}
            >
              {deploymentLabel}
            </span>
          )}

          {/* Desktop nav */}
          <nav style={{ display: 'flex', gap: 4 }} className="desktop-nav">
            <NavLink to="/" end style={({ isActive }) => navStyle(isActive)}>
              Reports
            </NavLink>
            <NavLink to="/collection-notes" style={({ isActive }) => navStyle(isActive)}>
              Collection Notes
            </NavLink>
            {user?.isSuperuser && (
              <NavLink to="/sales" style={({ isActive }) => navStyle(isActive)}>
                Sales
              </NavLink>
            )}
            <NavLink to="/travel" style={({ isActive }) => navStyle(isActive)}>
              Travel
            </NavLink>
            <NavLink to="/expenses" style={({ isActive }) => navStyle(isActive)}>
              Expenses
            </NavLink>
            <NavLink to="/customers" style={({ isActive }) => navStyle(isActive)}>
              Customers
            </NavLink>
            <NavLink to="/lookups" style={({ isActive }) => navStyle(isActive)}>
              Lookups
            </NavLink>
            {user?.isSuperuser && (
              <NavLink to="/users" style={({ isActive }) => navStyle(isActive)}>
                Users
              </NavLink>
            )}
            {user?.isSuperuser && (
              <NavLink to="/backups" style={({ isActive }) => navStyle(isActive)}>
                Backups
              </NavLink>
            )}
            {user?.isSuperuser && (
              <NavLink to="/audit" style={({ isActive }) => navStyle(isActive)}>
                Audit Log
              </NavLink>
            )}
          </nav>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: 13, color: '#57606a' }} className="desktop-nav">
            {user?.displayName}
          </span>
          <button
            onClick={handleLogout}
            style={{
              background: '#f6f8fa',
              border: '1px solid #d0d7de',
              color: '#24292f',
              padding: '6px 14px',
              borderRadius: 6,
              cursor: 'pointer',
              fontSize: 13,
            }}
          >
            Logout
          </button>
          <button
            onClick={() => openHelp()}
            title="Help"
            style={{
              background: '#f6f8fa',
              border: '1px solid #d0d7de',
              color: '#24292f',
              width: 32,
              height: 32,
              borderRadius: 6,
              cursor: 'pointer',
              fontSize: 15,
              fontWeight: 700,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            ?
          </button>
          {/* Mobile menu toggle */}
          <button
            onClick={() => setMenuOpen(!menuOpen)}
            className="mobile-menu-btn"
            aria-label={menuOpen ? 'Close menu' : 'Open menu'}
            aria-expanded={menuOpen}
            style={{
              display: 'none',
              alignItems: 'center',
              justifyContent: 'center',
              width: 36,
              height: 36,
              padding: 0,
              background: 'none',
              border: 'none',
              color: '#24292f',
              cursor: 'pointer',
            }}
          >
            {/* Drawn rather than the ☰ character, which has no glyph in some
                of the fonts this ends up rendered with. */}
            <svg
              width="22"
              height="22"
              viewBox="0 0 22 22"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <path d="M3 6h16M3 11h16M3 16h16" />
            </svg>
          </button>
        </div>
      </header>

      {/* Mobile nav */}
      {menuOpen && (
        <nav
          style={{
            background: '#ffffff',
            borderBottom: '1px solid #e1e4e8',
            padding: '8px 20px 12px',
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            position: 'fixed',
            top: 60,
            left: 0,
            right: 0,
            zIndex: 99,
            boxShadow: '0 4px 12px rgba(0,0,0,0.12)',
          }}
          className="mobile-nav"
        >
          <NavLink to="/" end style={({ isActive }) => navStyle(isActive)} onClick={() => setMenuOpen(false)}>
            Reports
          </NavLink>
          <NavLink
            to="/collection-notes"
            style={({ isActive }) => navStyle(isActive)}
            onClick={() => setMenuOpen(false)}
          >
            Collection Notes
          </NavLink>
          {user?.isSuperuser && (
            <NavLink to="/sales" style={({ isActive }) => navStyle(isActive)} onClick={() => setMenuOpen(false)}>
              Sales
            </NavLink>
          )}
          <NavLink to="/travel" style={({ isActive }) => navStyle(isActive)} onClick={() => setMenuOpen(false)}>
            Travel
          </NavLink>
          <NavLink to="/expenses" style={({ isActive }) => navStyle(isActive)} onClick={() => setMenuOpen(false)}>
            Expenses
          </NavLink>
          <NavLink to="/customers" style={({ isActive }) => navStyle(isActive)} onClick={() => setMenuOpen(false)}>
            Customers
          </NavLink>
          <NavLink to="/lookups" style={({ isActive }) => navStyle(isActive)} onClick={() => setMenuOpen(false)}>
            Lookups
          </NavLink>
          {user?.isSuperuser && (
            <NavLink to="/users" style={({ isActive }) => navStyle(isActive)} onClick={() => setMenuOpen(false)}>
              Users
            </NavLink>
          )}
          {user?.isSuperuser && (
            <NavLink to="/backups" style={({ isActive }) => navStyle(isActive)} onClick={() => setMenuOpen(false)}>
              Backups
            </NavLink>
          )}
          {user?.isSuperuser && (
            <NavLink to="/audit" style={({ isActive }) => navStyle(isActive)} onClick={() => setMenuOpen(false)}>
              Audit Log
            </NavLink>
          )}
        </nav>
      )}

      <style>{`
        .brand-logo { height: 34px; }
        @media (max-width: 768px) {
          .desktop-nav { display: none !important; }
          .mobile-menu-btn { display: inline-flex !important; }
          .brand-logo { height: 26px; }
        }
        @media (max-width: 380px) {
          .brand-logo { height: 22px; }
        }
        @media (min-width: 769px) {
          .mobile-nav { display: none !important; }
        }
      `}</style>

      <main style={{ maxWidth: 1200, margin: '0 auto', padding: '20px' }}>
        <BackupFailureAlert />
        <Outlet />
      </main>
    </div>
  );
}
