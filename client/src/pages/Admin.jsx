import { useState, useEffect, useCallback } from 'react';
import { getAdminStudents, getAdminStats, getLeaderboard, exportCSV, loginAdmin, getDb2SecurityLog } from '../api';
import { STANDARD_BRANCHES } from '../config';
import QrModal from '../components/QrModal';
import ThemeToggle from '../components/ThemeToggle';
import Captcha from '../components/Captcha';
import RequiredStar from '../components/RequiredStar';
import { useLockout } from '../utils/useLockout';
import {
  validatePasswordPin,
  validateCaptchaAnswer,
  scrollToFirstError,
} from '../utils/formValidation';

const STATUS_LABELS = {
  'in-progress': 'In Progress',
  advanced:      'Advanced',
  eliminated:    'Eliminated',
  completed:     'Completed',
};

function formatTime(seconds) {
  if (!seconds && seconds !== 0) return '—';
  let s = Number(seconds) || 0;
  // Convert milliseconds to seconds if value is unreasonably large
  if (s > 10000) s = Math.round(s / 1000);
  // Clamp to max 33 minutes (1980 seconds)
  s = Math.min(Math.max(s, 0), 1980);
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

// ── Password Gate ─────────────────────────────────────────────────────────────
function PasswordGate({ onAuth }) {
  const [pwd, setPwd]       = useState('');
  const [pwdFieldError, setPwdFieldError] = useState('');
  const [err, setErr]       = useState('');
  const [loading, setLoading] = useState(false);
  const [captchaId, setCaptchaId]       = useState('');
  const [captchaAnswer, setCaptchaAnswer] = useState('');
  const [captchaError, setCaptchaError]   = useState('');
  const [captchaRefresh, setCaptchaRefresh] = useState(0);
  const { isLocked, retryAfter, lockForSeconds, clearLockout } = useLockout('admin_login');

  const isAdminGateValid =
    !validatePasswordPin(pwd, 4, 'Admin Password') &&
    !validateCaptchaAnswer(captchaAnswer);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (loading || isLocked) return;
    const pwdErr = validatePasswordPin(pwd, 4, 'Admin Password');
    const cErr = validateCaptchaAnswer(captchaAnswer);
    if (pwdErr || cErr) {
      if (pwdErr) setPwdFieldError(pwdErr);
      if (cErr) setCaptchaError(cErr);
      const invalidOrder = [];
      if (pwdErr) invalidOrder.push('admin-gate-password');
      if (cErr) invalidOrder.push('admin-captcha-input');
      scrollToFirstError(invalidOrder);
      return;
    }
    setPwdFieldError('');
    setLoading(true);
    setErr('');
    setCaptchaError('');
    try {
      await loginAdmin({ username: 'admin', password: pwd.trim(), captchaId, captchaAnswer });
      clearLockout();
      sessionStorage.setItem('admin_pwd', pwd.trim());
      onAuth(pwd.trim());
    } catch (ex) {
      if (ex.response?.status === 429) {
        lockForSeconds(ex.response.data.retryAfter || 15);
        setCaptchaRefresh(r => r + 1);
      } else if (ex.response?.data?.captchaFailed) {
        setCaptchaError(ex.response.data.error || 'Captcha incorrect. Please try again.');
        setCaptchaRefresh(r => r + 1);
      } else {
        setErr(ex.response?.data?.error || 'Incorrect password. Please try again.');
        setCaptchaRefresh(r => r + 1);
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="admin-gate">
      <div className="admin-gate-card">
        <h2 className="admin-gate-title">🔐 Admin Access</h2>
        <p className="admin-gate-subtitle">Enter the admin password to continue.</p>
        <form onSubmit={handleSubmit} className="admin-gate-form" noValidate>
          {isLocked && (
            <div className="lockout-countdown-banner">
              <span className="lockout-icon">🔒</span>
              Too many attempts. Try again in {retryAfter}s
            </div>
          )}
          <div className="form-group">
            <label className="form-label" htmlFor="admin-gate-password">
              Admin Password <RequiredStar />
            </label>
            <input
              id="admin-gate-password"
              type="password"
              className={`form-input${pwdFieldError ? ' form-input-error' : ''}`}
              value={pwd}
              onChange={e => {
                const val = e.target.value;
                setPwd(val);
                setErr('');
                if (pwdFieldError) {
                  setPwdFieldError(validatePasswordPin(val, 4, 'Admin Password'));
                }
              }}
              placeholder="Enter admin password"
              disabled={loading || isLocked}
              autoFocus
            />
            {pwdFieldError && <p className="form-error">{pwdFieldError}</p>}
          </div>
          <Captcha
            captchaId={captchaId}
            setCaptchaId={setCaptchaId}
            captchaAnswer={captchaAnswer}
            setCaptchaAnswer={setCaptchaAnswer}
            disabled={loading || isLocked}
            error={captchaError}
            onClearError={() => setCaptchaError('')}
            refreshTrigger={captchaRefresh}
            idPrefix="admin"
          />
          {err && <p className="form-error">{err}</p>}
          <button
            type="submit"
            className={`btn btn-primary w-full${!isAdminGateValid ? ' btn-incomplete' : ''}`}
            disabled={loading || isLocked}
            aria-disabled={loading || isLocked || !isAdminGateValid}
          >
            {loading ? 'Verifying…' : 'Access Admin Panel'}
          </button>
        </form>
      </div>
    </div>
  );
}

// ── Stats Strip ───────────────────────────────────────────────────────────────
function StatsStrip({ stats }) {
  if (!stats) return null;
  const items = [
    { label: 'Total Registered', value: stats.total, color: 'var(--color-text)' },
    { label: 'In Progress',      value: stats.inProgress, color: 'var(--color-warning)' },
    { label: 'Advanced',         value: stats.advanced,   color: 'var(--color-primary)' },
    { label: 'Eliminated',       value: stats.eliminated, color: 'var(--color-danger)' },
    { label: 'Completed L4',     value: stats.completed,  color: 'var(--color-success)' },
  ];
  return (
    <div className="stats-strip">
      {items.map((it) => (
        <div key={it.label} className="stat-card">
          <span className="stat-value" style={{ color: it.color }}>{it.value}</span>
          <span className="stat-label">{it.label}</span>
        </div>
      ))}
    </div>
  );
}

// ── Main Admin Component ──────────────────────────────────────────────────────
export default function Admin() {
  const [password, setPassword] = useState(() => sessionStorage.getItem('admin_pwd') || '');
  const [authed, setAuthed]     = useState(!!sessionStorage.getItem('admin_pwd'));

  const [tab, setTab]           = useState('students'); // 'students' | 'leaderboard'
  const [students, setStudents] = useState([]);
  const [leaderboard, setLeaderboard] = useState([]);
  const [stats, setStats]       = useState(null);
  const [loading, setLoading]   = useState(false);
  const [error, setError]       = useState('');
  const [showQrModal, setShowQrModal] = useState(false);
  const [securityLog, setSecurityLog]     = useState([]);
  const [secLogLoading, setSecLogLoading] = useState(false);

  // Filters for student list
  const [search, setSearch]     = useState('');
  const [filterBranch, setFilterBranch] = useState('');
  const [filterStatus, setFilterStatus] = useState('');
  const [branchFilterOptions, setBranchFilterOptions] = useState(STANDARD_BRANCHES);

  const fetchSecurityLog = useCallback(async (pwd) => {
    try {
      setSecLogLoading(true);
      const res = await getDb2SecurityLog(pwd);
      setSecurityLog(res.data?.data || []);
    } catch (_) {
      // Db2 may not be enabled — ignore silently
    } finally {
      setSecLogLoading(false);
    }
  }, []);

  const load = useCallback(async (pwd) => {
    setLoading(true);
    setError('');
    try {
      const [studRes, statsRes, lbRes] = await Promise.all([
        getAdminStudents(pwd, {
          search:  search  || undefined,
          branch:  filterBranch || undefined,
          status:  filterStatus || undefined,
        }),
        getAdminStats(pwd),
        getLeaderboard(pwd),
      ]);
      setStudents(studRes.data.data);
      const customSeen = (studRes.data.data || [])
        .map((s) => (s?.branch || '').trim())
        .filter((b) => b && b !== 'Other');
      setBranchFilterOptions((prev) => Array.from(new Set([...STANDARD_BRANCHES, ...prev, ...customSeen])));
      setStats(statsRes.data.data);
      setLeaderboard(lbRes.data.data);
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to load data. Check connection.');
    } finally {
      setLoading(false);
    }
  }, [search, filterBranch, filterStatus]);

  useEffect(() => {
    if (authed && password) {
      load(password);
      fetchSecurityLog(password);
    }
  }, [authed, password, load, fetchSecurityLog]);

  const handleAuth = (pwd) => {
    setPassword(pwd);
    setAuthed(true);
  };

  const handleExport = async () => {
    try {
      const res = await exportCSV(password);
      const url = URL.createObjectURL(res.data);
      const a = document.createElement('a');
      a.href = url;
      a.download = `quiz-results-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      alert('Export failed. Please try again.');
    }
  };

  if (!authed) return <PasswordGate onAuth={handleAuth} />;

  return (
    <div className="admin-page">
      <QrModal isOpen={showQrModal} onClose={() => setShowQrModal(false)} />

      {/* Header */}
      <div className="admin-header">
        <div>
          <h1 className="admin-title">📊 Admin Dashboard</h1>
          <p style={{ color: 'var(--color-text-muted)', fontSize: '0.875rem' }}>
            Freshers Orientation Quiz — Live Results
          </p>
        </div>
        <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap', alignItems: 'center' }}>
          <ThemeToggle />
          <button className="btn btn-secondary" onClick={() => setShowQrModal(true)}>
            📱 Quiz QR Code
          </button>
          <button className="btn btn-secondary" onClick={() => load(password)} disabled={loading}>
            {loading ? 'Refreshing…' : '↻ Refresh'}
          </button>
          <button className="btn btn-primary" onClick={handleExport}>
            ↓ Export CSV
          </button>
        </div>
      </div>

      {/* Stats */}
      <StatsStrip stats={stats} />

      {/* Tabs */}
      <div className="admin-tabs">
        <button className={`admin-tab${tab === 'students' ? ' active' : ''}`} onClick={() => setTab('students')}>
          All Students
        </button>
        <button className={`admin-tab${tab === 'leaderboard' ? ' active' : ''}`} onClick={() => setTab('leaderboard')}>
          🏆 Level 4 Leaderboard
        </button>
      </div>

      {error && <div className="server-error" style={{ marginBottom: '1rem' }}>{error}</div>}

      {/* ── Students Tab ── */}
      {tab === 'students' && (
        <>
          <div className="admin-filters">
            <input
              className="admin-search"
              placeholder="Search by name or mobile…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <select className="admin-filter-select" value={filterBranch} onChange={(e) => setFilterBranch(e.target.value)}>
              <option value="">All Branches</option>
              {branchFilterOptions.map((b) => <option key={b} value={b}>{b}</option>)}
            </select>
            <select className="admin-filter-select" value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)}>
              <option value="">All Statuses</option>
              {['in-progress', 'advanced', 'eliminated', 'completed'].map((s) => (
                <option key={s} value={s}>{STATUS_LABELS[s]}</option>
              ))}
            </select>
            <button className="btn btn-secondary" onClick={() => load(password)}>Apply</button>
          </div>

          <div className="table-container">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Name</th>
                  <th>Mobile</th>
                  <th>Branch</th>
                  <th>Status</th>
                  <th>Level</th>
                  {Array.from({ length: Math.max(1, ...(students || []).map((s) => s.currentLevel || 1), ...((students || []).flatMap((s) => (s.levels || []).map((l) => l.level || 1)))) }, (_, idx) => (
                    <th key={idx + 1}>L{idx + 1}</th>
                  ))}
                  <th>Total Score</th>
                  <th>Total Time</th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr><td colSpan={12} style={{ textAlign: 'center', padding: '2rem' }}>Loading…</td></tr>
                ) : students.length === 0 ? (
                  <tr><td colSpan={12} style={{ textAlign: 'center', padding: '2rem', color: 'var(--color-text-muted)' }}>No students found.</td></tr>
                ) : students.map((s, i) => {
                  const maxL = Math.max(1, ...(students || []).map((st) => st.currentLevel || 1), ...((students || []).flatMap((st) => (st.levels || []).map((l) => l.level || 1))));
                  return (
                    <tr key={s._id}>
                      <td style={{ color: 'var(--color-text-dim)' }}>{i + 1}</td>
                      <td style={{ fontWeight: 600 }}>{s.name}</td>
                      <td style={{ fontFamily: 'monospace', fontSize: '0.8rem' }}>{s.mobile}</td>
                      <td>{s.branch}</td>
                      <td><span className={`status-badge ${s.status}`}>{STATUS_LABELS[s.status]}</span></td>
                      <td style={{ textAlign: 'center' }}>{s.currentLevel}</td>
                      {Array.from({ length: maxL }, (_, idx) => {
                        const lvlNum = idx + 1;
                        return <td key={lvlNum}>{s.levels?.find((l) => l.level === lvlNum)?.score ?? '—'}</td>;
                      })}
                      <td style={{ fontWeight: 700, color: 'var(--color-primary)' }}>{s.totalScore}</td>
                      <td>{formatTime(s.totalTimeTaken)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}

      {/* ── Leaderboard Tab ── */}
      {tab === 'leaderboard' && (
        <div className="leaderboard">
          <div className="leaderboard-header">
            Final Leaderboard — Level 4 Completers
            <span style={{ float: 'right', fontWeight: 400, textTransform: 'none', letterSpacing: 0 }}>
              Sorted: Score ↓ · Time ↑
            </span>
          </div>
          {loading ? (
            <div style={{ padding: '2rem', textAlign: 'center' }}>Loading…</div>
          ) : leaderboard.length === 0 ? (
            <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--color-text-muted)' }}>
              No Level 4 completers yet.
            </div>
          ) : leaderboard.map((s) => (
            <div key={s.mobile} className="leaderboard-row">
              <span className={`leaderboard-rank${s.rank <= 3 ? ' top-3' : ''}`}>
                {s.rank <= 3 ? ['🥇','🥈','🥉'][s.rank - 1] : `#${s.rank}`}
              </span>
              <div style={{ flex: 1 }}>
                <div className="leaderboard-name">{s.name}</div>
                <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>
                  {s.branch} · {s.mobile}
                </div>
              </div>
              <div style={{ textAlign: 'right' }}>
                <div className="leaderboard-score">{s.totalScore} pts</div>
                <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)' }}>
                  {formatTime(s.totalTimeTaken)}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* ── Db2 Security Log ── */}
      {(secLogLoading || securityLog.length > 0) && (
        <section className="db2-security-panel">
          <h3 className="section-title">🛡️ Security Log <span className="badge badge-info">Db2</span></h3>
          {secLogLoading && <p className="text-muted">Loading security log…</p>}
          {!secLogLoading && securityLog.length > 0 && (
            <div className="table-wrapper">
              <table className="db2-security-table">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Event</th>
                    <th>Mobile / User</th>
                    <th>IP</th>
                  </tr>
                </thead>
                <tbody>
                  {securityLog.map((row, i) => (
                    <tr key={i}>
                      <td>{new Date(row.CREATED_AT).toLocaleString()}</td>
                      <td>
                        <span className={row.EVENT_TYPE?.includes('LOCK') ? 'db2-badge-lock' : 'db2-badge-fail'}>
                          {row.EVENT_TYPE}
                        </span>
                      </td>
                      <td>{row.MOBILE_OR_USERNAME}</td>
                      <td>{row.IP}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
