import type { ApiEnvelope } from '@freedms/shared';
import { fetchWithRetry } from './api-client';
import { getToken, localMode, refreshSession, sessionEpoch, tokenExpired, tokenPrincipal } from './auth';
import { belongs, type CaptureOwner } from './capture-queue';

/** Like requestCapture but accepts any 2xx the endpoint defines (the photo
 * protocol stages parts with 202 and probes with 200). Errors still throw
 * with their HTTP status, so the queue's attention/backoff rules apply. */
export async function requestCaptureStatus<T>(base: string, owner: CaptureOwner, path: string, body: object, method = 'POST', active = () => true): Promise<T> {
  return requestCaptureInternal<T>(base, owner, path, body, method, active, true);
}

export async function requestCapture<T>(base: string, owner: CaptureOwner, path: string, body: object, method = 'POST', active = () => true): Promise<T> {
  return requestCaptureInternal<T>(base, owner, path, body, method, active, false);
}

async function requestCaptureInternal<T>(base: string, owner: CaptureOwner, path: string, body: object, method = 'POST', active = () => true, any2xx = false): Promise<T> {
  const epoch = sessionEpoch();
  const expires = (token: string | null) => !token || tokenExpired(token);
  const paused = () => Object.assign(new Error('Sign in to sync work on this phone.'), {status: 401});
  const checkSession = () => {
    const token = getToken(), principal = tokenPrincipal(token);
    if (!active() || epoch !== sessionEpoch() || !principal || !belongs(owner, principal)) throw paused();
    return token;
  };
  if (expires(checkSession()) && !localMode) await refreshSession();
  for (let attempt = 0; attempt < 2; attempt++) {
    let sentToken: string | null = null;
    const signal = AbortSignal.timeout(30000);
    const response = await fetchWithRetry(`${base}${path}`, undefined, {prepareAttempt: () => {
      sentToken = checkSession();
      if (expires(sentToken)) throw paused();
      if (!navigator.onLine) throw new Error('Needs a connection — sync is online-only.');
      return {method, headers: {'content-type': 'application/json', authorization: `Bearer ${sentToken}`},
        ...(method === 'POST' ? {body: JSON.stringify(body)} : {}), signal};
    }});
    if (response.status === 401 && attempt === 0 && !localMode &&
        (checkSession() !== sentToken || await refreshSession())) continue;
    if (response.status === 401) throw paused();
    const result = await response.json() as ApiEnvelope<T>;
    if ('error' in result) throw Object.assign(new Error(result.error.message), {status: response.status, code: result.error.code});
    if (!any2xx && response.status !== (method === 'POST' ? 201 : 200)) throw new Error('The server has not confirmed this request yet.');
    if (any2xx && (response.status < 200 || response.status >= 300)) throw new Error('The server has not confirmed this request yet.');
    return result.data;
  }
  throw paused();
}
