import { getTraccarApiBase } from '../services/traccarServiceClient.js';
import { resolveCompanyContextForTraccarUser } from '../services/tenantResolverService.js';
import { recordLoginAttempt } from '../services/loginAuditService.js';

const FAILED_URL = '/login?google=failed';
const TIMEOUT_MS = 15000;

/**
 * Return leg of Google sign-in. Traccar does the OpenID exchange; it is called from
 * here (not straight from nginx) so the sign-in lands in the login history, which
 * the browser cannot skip or fake.
 *
 * The state check repeats the one in the frontend nginx.conf because this route is
 * also reachable directly under /api/. Traccar itself never checks state.
 */
export function createGoogleCallback({
  fetchFn = fetch,
  getBaseUrl = getTraccarApiBase,
  resolveTenant = resolveCompanyContextForTraccarUser,
  recordLogin = recordLoginAttempt,
} = {}) {
  async function recordSuccess(req, cookies) {
    const response = await fetchFn(`${getBaseUrl()}/api/session`, {
      headers: { Cookie: cookies.map((cookie) => cookie.split(';')[0]).join('; ') },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`session lookup returned ${response.status}`);

    const user = await response.json();
    const companyId = await resolveTenant(user).then((tenant) => tenant.companyId).catch(() => null);
    await recordLogin({
      ip: req.ip,
      userAgent: req.headers['user-agent'],
      email: user.email,
      traccarUserId: user.id,
      companyId,
      outcome: 'success',
      method: 'google',
    });
  }

  return async function completeGoogleSignIn(req, res) {
    const state = typeof req.query?.state === 'string' ? req.query.state : '';
    if (!state || req.cookies?.oidc_state !== state) {
      return res.redirect(302, FAILED_URL);
    }

    try {
      // The browser's cookies are deliberately not forwarded: Traccar then always
      // opens a fresh session instead of reusing one the browser already had.
      const query = req.originalUrl.slice(req.originalUrl.indexOf('?'));
      const upstream = await fetchFn(`${getBaseUrl()}/api/session/openid/callback${query}`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const location = upstream.headers.get('location') || '';
      const cookies = upstream.headers.getSetCookie();

      if (upstream.status < 300 || upstream.status >= 400
        || !location.includes('openid=success') || !cookies.length) {
        console.warn('[auth/google] Traccar did not complete the sign-in:', upstream.status);
        return res.redirect(302, FAILED_URL);
      }

      try {
        await recordSuccess(req, cookies);
      } catch (error) {
        console.warn('[auth/google] signed in, but not recorded:', error?.message || error);
      }

      res.setHeader('Set-Cookie', cookies);
      return res.redirect(302, location);
    } catch (error) {
      console.error('[auth/google] failed:', error?.message || error);
      return res.redirect(302, FAILED_URL);
    }
  };
}

export default { createGoogleCallback };
