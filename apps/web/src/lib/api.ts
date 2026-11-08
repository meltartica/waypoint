import axios from "axios";
import { store } from "../store";
import { clearAuth, setTokens } from "../store/slices/authSlice";

const api = axios.create({
  baseURL: import.meta.env.VITE_API_URL ?? "/api",
  headers: { "Content-Type": "application/json" },
  timeout: 60000,
});

// Attach JWT token to every request
api.interceptors.request.use((config) => {
  const token = store.getState().auth.accessToken;
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

// Handle 401 → renew the session once, otherwise clear auth
/*
 * A 401 means "this credential is no longer good", and there are two very different causes:
 * the access token simply aged out (24h) while the refresh token is still valid, or the
 * session is genuinely over. The first used to be indistinguishable from the second, so a
 * long-lived tab turned into a zombie: the dashboard kept rendering, every authenticated
 * call failed, and nothing offered a way back.
 *
 * `refreshInFlight` makes the renewal SINGLE-FLIGHT. Several requests commonly 401 at the
 * same moment (a page fires its queries in parallel), and without this each one would post
 * its own refresh, so N renewals race and all but one are wasted.
 */
let refreshInFlight: Promise<boolean> | null = null;

/*
 * Paths where a 401 means "these credentials are wrong", not "this session aged out".
 *
 * Renewing makes no sense for either: there is no session to renew, and retrying the call
 * re-submits the same rejected credentials. That retry was invisible until the login form
 * gained a captcha - a wrong password answered 401, the interceptor renewed and replayed
 * the POST, and the second attempt carried a Cap token the first attempt had already spent.
 * The user was then told "That verification did not pass" for a wrong password, which sends
 * them to solve the widget again instead of fixing the password.
 */
const CREDENTIAL_PATHS = ["/auth/login", "/auth/register"];

export function isCredentialCheck(url: string | undefined): boolean {
  if (!url) return false;
  return CREDENTIAL_PATHS.some((path) => url === path || url.endsWith(path));
}

async function renewSession(): Promise<boolean> {
  const refreshToken = store.getState().auth.refreshToken;
  if (!refreshToken) return false;
  try {
    /*
     * `api.defaults.baseURL`, NOT `axios.defaults.baseURL`. The prefix (`/api`) is set on
     * this instance only, so reading it off the global axios object yields `undefined` and
     * the POST goes to `/auth/refresh` - which nginx does not proxy, so the SPA fallback
     * answers with `index.html`, the response has no token in it, and every renewal fails
     * silently with the user logged out. The global `axios` is used to POST so the request
     * does not pass back through this interceptor and recurse.
     */
    const { data } = await axios.post(`${api.defaults.baseURL ?? ""}/auth/refresh`, { refreshToken });
    const tokens = data?.data;
    if (!tokens?.accessToken) return false;
    store.dispatch(setTokens(tokens));
    return true;
  } catch {
    return false;
  }
}

api.interceptors.response.use(
  (response) => response,
  async (error) => {
    const status = error.response?.status;
    const original = error.config as (typeof error.config & { _retried?: boolean }) | undefined;

    if (status === 401 && original && !original._retried && !isCredentialCheck(original.url)) {
      original._retried = true;
      refreshInFlight ??= renewSession().finally(() => {
        refreshInFlight = null;
      });
      if (await refreshInFlight) {
        // The request interceptor will attach the new token on this retry.
        return api(original);
      }
    }

    if (status === 401) {
      store.dispatch(clearAuth());
    }
    return Promise.reject(error);
  },
);

export default api;
