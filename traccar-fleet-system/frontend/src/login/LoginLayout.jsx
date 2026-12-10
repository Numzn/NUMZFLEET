import { makeStyles } from 'tss-react/mui';
import { useTheme } from '@mui/material/styles';
import LogoImage from './LogoImage';
import LoginInsights from './LoginInsights';

const useStyles = makeStyles()((theme) => ({
  root: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    minHeight: '100svh',
    overflow: 'auto',
    padding: theme.spacing(3),
    paddingTop: 'calc(env(safe-area-inset-top, 0px) + 24px)',
    paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 24px)',
    backgroundColor: theme.palette.mode === 'dark' ? theme.palette.background.default : theme.palette.background.paper,
  },
  topBar: {
    position: 'fixed',
    top: 'calc(env(safe-area-inset-top, 0px) + 12px)',
    right: theme.spacing(2),
    zIndex: theme.zIndex.snackbar,
  },
  column: {
    width: '100%',
    maxWidth: theme.spacing(42),
    // auto margins centre the column and still let a short screen scroll
    margin: 'auto 0',
  },
  logo: {
    display: 'flex',
    justifyContent: 'center',
    marginBottom: theme.spacing(2),
  },
  form: {
    display: 'flex',
    flexDirection: 'column',
    gap: theme.spacing(2),
  },
}));

const LoginLayout = ({ topBar = null, children }) => {
  const { classes } = useStyles();
  const theme = useTheme();

  return (
    <main className={classes.root}>
      {topBar ? <div className={classes.topBar}>{topBar}</div> : null}
      <div className={classes.column}>
        <div className={classes.logo}>
          <LogoImage
            color={theme.palette.primary.main}
            style={{ maxWidth: 150, maxHeight: 124, width: 'auto', height: 'auto' }}
          />
        </div>
        <LoginInsights />
        <form className={classes.form} noValidate>
          {children}
        </form>
      </div>
    </main>
  );
};

export default LoginLayout;
