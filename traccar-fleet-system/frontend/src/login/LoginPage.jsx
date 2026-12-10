import { useEffect, useState } from 'react';
import {
  Button, TextField, Link, Snackbar, IconButton, Tooltip, InputAdornment, Alert, Divider, Typography,
} from '@mui/material';
import { makeStyles } from 'tss-react/mui';
import CloseIcon from '@mui/icons-material/Close';
import VpnLockIcon from '@mui/icons-material/VpnLock';
import VisibilityIcon from '@mui/icons-material/Visibility';
import VisibilityOffIcon from '@mui/icons-material/VisibilityOff';
import { useDispatch, useSelector } from 'react-redux';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { sessionActions } from '../store';
import { useTranslation } from '../common/components/LocalizationProvider';
import LoginLayout from './LoginLayout';
import GoogleMark from './GoogleMark';
import usePersistedState from '../common/util/usePersistedState';
import {
  generateLoginToken, handleLoginTokenListeners, nativeEnvironment, nativePostMessage,
} from '../common/components/NativeInterface';
import { useCatch } from '../reactHelper';
import fetchOrThrow from '../common/util/fetchOrThrow';
import { traccarPath, traccarFetch } from '../config/traccarApi.js';
import { fetchMyProfile } from '../settings/center/profileApi.js';

const useStyles = makeStyles()((theme) => ({
  container: {
    display: 'flex',
    flexDirection: 'column',
    gap: theme.spacing(2),
  },
  extraContainer: {
    display: 'flex',
    flexDirection: 'row',
    justifyContent: 'center',
    gap: theme.spacing(4),
  },
  link: {
    cursor: 'pointer',
    color: theme.palette.mode === 'dark' ? theme.palette.primary.light : theme.palette.primary.main,
  },
}));

const LoginPage = () => {
  const { classes } = useStyles();
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const t = useTranslation();

  const [failed, setFailed] = useState(false);

  const [email, setEmail] = usePersistedState('loginEmail', '');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showServerTooltip, setShowServerTooltip] = useState(false);

  const registrationEnabled = useSelector((state) => state.session.server.registration);
  const changeEnabled = useSelector((state) => !state.session.server.attributes.disableChange);
  const emailEnabled = useSelector((state) => state.session.server.emailEnabled);
  const openIdEnabled = useSelector((state) => state.session.server.openIdEnabled);
  const openIdForced = useSelector((state) => state.session.server.openIdEnabled && state.session.server.openIdForce);
  const [codeEnabled, setCodeEnabled] = useState(false);
  const [searchParams] = useSearchParams();
  const googleFailed = searchParams.get('google') === 'failed';

  const [announcementShown, setAnnouncementShown] = useState(false);
  const announcement = useSelector((state) => state.session.server.announcement);

  const handlePasswordLogin = async (event) => {
    event.preventDefault();
    setFailed(false);
    try {
      let response = await fetch('/api/auth/login', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, code: code || undefined }),
      });
      if (response.status === 404 || response.status === 502 || response.status === 500 || response.status === 503) {
        const query = `email=${encodeURIComponent(email)}&password=${encodeURIComponent(password)}`;
        response = await traccarFetch('/api/session', {
          method: 'POST',
          body: new URLSearchParams(code.length ? `${query}&code=${code}` : query),
        });
      }
      if (response.ok) {
        const payload = await response.json();
        const user = payload.user || payload;
        generateLoginToken();
        dispatch(sessionActions.updateUser(user));
        fetchMyProfile(user)
          .then((profile) => dispatch(sessionActions.updatePermissions(profile.permissions || [])))
          .catch(() => {});
        const target = window.sessionStorage.getItem('postLogin') || payload.tenant?.defaultDashboard || '/';
        window.sessionStorage.removeItem('postLogin');
        navigate(target, { replace: true });
      } else if (response.status === 401 && response.headers.get('WWW-Authenticate') === 'TOTP') {
        setCodeEnabled(true);
      } else {
        throw Error(await response.text());
      }
    } catch {
      setFailed(true);
      setPassword('');
    }
  };

  const handleTokenLogin = useCatch(async (token) => {
    const response = await fetchOrThrow(`${traccarPath('/api/session')}?token=${encodeURIComponent(token)}`);
    const user = await response.json();
    dispatch(sessionActions.updateUser(user));
    fetchMyProfile(user)
      .then((profile) => dispatch(sessionActions.updatePermissions(profile.permissions || [])))
      .catch(() => {});
    navigate('/');
  });

  const handleOpenIdLogin = () => {
    document.location = traccarPath('/api/session/openid/auth');
  };

  useEffect(() => nativePostMessage('authentication'), []);

  useEffect(() => {
    const listener = (token) => handleTokenLogin(token);
    handleLoginTokenListeners.add(listener);
    return () => handleLoginTokenListeners.delete(listener);
  }, []);

  useEffect(() => {
    if (window.localStorage.getItem('hostname') !== window.location.hostname) {
      window.localStorage.setItem('hostname', window.location.hostname);
      setShowServerTooltip(true);
    }
  }, []);

  const topBar = nativeEnvironment && changeEnabled ? (
    <IconButton size="small" onClick={() => navigate('/change-server')}>
      <Tooltip
        title={`${t('settingsServer')}: ${window.location.hostname}`}
        open={showServerTooltip}
        arrow
      >
        <VpnLockIcon fontSize="small" />
      </Tooltip>
    </IconButton>
  ) : null;

  return (
    <>
    <LoginLayout topBar={topBar}>
      <div className={classes.container}>
        {googleFailed && (
          <Alert severity="warning">
            Google sign-in didn&apos;t work. Use the email on your account, or sign in with your
            password. New here? Ask your administrator to add you.
          </Alert>
        )}
        {openIdEnabled && (
          <Button
            onClick={() => handleOpenIdLogin()}
            variant="outlined"
            color="inherit"
            size="large"
            fullWidth
            startIcon={<GoogleMark />}
            sx={{ py: 1.1, borderColor: 'divider' }}
          >
            {t('loginOpenId')}
          </Button>
        )}
        {openIdEnabled && !openIdForced && (
          <Divider>
            <Typography variant="caption" color="text.secondary">or</Typography>
          </Divider>
        )}
        {!openIdForced && (
          <>
            <TextField
              fullWidth
              error={failed}
              label={t('userEmail')}
              name="email"
              value={email}
              autoComplete="email"
              autoFocus={!email}
              onChange={(e) => setEmail(e.target.value)}
              helperText={failed && 'Invalid username or password'}
            />
            <TextField
              fullWidth
              error={failed}
              label={t('userPassword')}
              name="password"
              value={password}
              type={showPassword ? 'text' : 'password'}
              autoComplete="current-password"
              autoFocus={!!email}
              onChange={(e) => setPassword(e.target.value)}
              slotProps={{
                input: {
                  endAdornment: (
                    <InputAdornment position="end">
                      <IconButton
                        onClick={() => setShowPassword(!showPassword)}
                        edge="end"
                        size="small"
                      >
                        {showPassword ? <VisibilityOffIcon /> : <VisibilityIcon />}
                      </IconButton>
                    </InputAdornment>
                  ),
                },
              }}
            />
            {codeEnabled && (
              <TextField
                required
                fullWidth
                error={failed}
                label={t('loginTotpCode')}
                name="code"
                value={code}
                type="number"
                onChange={(e) => setCode(e.target.value)}
              />
            )}
            <Button
              onClick={handlePasswordLogin}
              type="submit"
              variant="contained"
              color="primary"
              size="large"
              fullWidth
              disableElevation
              disabled={!email || !password || (codeEnabled && !code)}
              sx={{ py: 1.1 }}
            >
              {t('loginLogin')}
            </Button>
          </>
        )}
        {!openIdForced && (
          <div className={classes.extraContainer}>
            {registrationEnabled && (
              <Link
                onClick={() => navigate('/register')}
                className={classes.link}
                underline="none"
                variant="body2"
              >
                {t('loginRegister')}
              </Link>
            )}
            {emailEnabled && (
              <Link
                onClick={() => navigate('/reset-password')}
                className={classes.link}
                underline="none"
                variant="body2"
              >
                {t('loginReset')}
              </Link>
            )}
          </div>
        )}
      </div>
    </LoginLayout>
    <Snackbar
      open={!!announcement && !announcementShown}
      message={announcement}
      action={(
        <IconButton size="small" color="inherit" onClick={() => setAnnouncementShown(true)}>
          <CloseIcon fontSize="small" />
        </IconButton>
      )}
    />
    </>
  );
};

export default LoginPage;
