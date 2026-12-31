import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios'
import { API_URL } from '../constants'
import { useAuthStore } from '../stores/auth'
import { acquireCsrf, clearCsrf, csrfHeaders } from './csrf'
import { captureError } from '../lib/sentry'

// Normalized error surface so React Query / call sites can branch on
// `kind` instead of inspecting raw axios shapes. `kind` is the only field
// callers need; the rest carry context for debug / Sentry breadcrumbs.
export type ApiErrorKind =
  | 'network'      // request never reached the server (no internet, DNS, TLS)
  | 'timeout'      // server didn't respond within axios timeout
  | 'unauthorized' // 401
  | 'csrf'         // 419 — renew the cookie handshake separately
  | 'forbidden'    // 403 — user can't do this action
  | 'not_found'    // 404
  | 'validation'   // 422 — backend rejected with field errors
  | 'server'       // 5xx
  | 'unknown'      // anything else

export class ApiError extends Error {
  kind: ApiErrorKind
  status?: number
  // Field-level validation errors (Laravel-style { email: ['Invalid'], ... })
  // surfaced as a flat map for easy form binding.
  fieldErrors?: Record<string, string[]>
  // Original axios error for the rare consumer that needs raw access
  // (Sentry context, retry policy, etc.).
  cause?: AxiosError

  constructor(message: string, kind: ApiErrorKind, opts?: {
    status?: number
    fieldErrors?: Record<string, string[]>
    cause?: AxiosError
  }) {
    super(message)
    this.name = 'ApiError'
    this.kind = kind
    this.status = opts?.status
    this.fieldErrors = opts?.fieldErrors
    this.cause = opts?.cause
  }
}

const client = axios.create({
  baseURL: API_URL,
  headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
  // We primarily authenticate via Bearer tokens (Sanctum personal access
  // tokens). Cookies are still needed for one narrow case: the CSRF
  // bootstrap flow used by `web` middleware auth routes (login, register,
  // forgot-password, reset-password, logout, change-password). Setting
  // `withCredentials: true` lets the native cookie jar retain the
  // `identa-session` cookie set by GET /auth/csrf-token and replay it on
  // the follow-up POST, even on platforms where Set-Cookie is filtered
  // from JS-visible response headers. See src/api/csrf.ts for the wider
  // story.
  withCredentials: true,
  // 20s is generous enough for typical mobile networks and short enough
  // that a hung request becomes a `timeout` error before the user gives up.
  timeout: 20_000,
})

interface RetryableConfig extends InternalAxiosRequestConfig {
  _sessionVersion?: number
  _retriedAfterRefresh?: boolean
  _retriedCsrf?: boolean
  _skipAuthHeader?: boolean
}

const publicAuth = /^\/auth\/(login|register|google|forgot-password|reset-password)$/

client.interceptors.request.use((config) => {
  const cfg = config as RetryableConfig
  const session = useAuthStore.getState()
  if (cfg._sessionVersion !== undefined && cfg._sessionVersion !== session.sessionVersion) {
    // Never replay an earlier user's request under a new login.
    throw new ApiError('Session changed', 'unauthorized')
  }
  cfg._sessionVersion = session.sessionVersion
  if (!cfg._skipAuthHeader && !publicAuth.test(cfg.url ?? '') && session.tokens?.access_token) {
    cfg.headers.Authorization = `Bearer ${session.tokens.access_token}`
  }
  return cfg
})

let refreshInFlight: { version: number; promise: Promise<void> } | null = null

async function performRefresh(version: number, refreshToken: string): Promise<void> {
  try {
    const response = await axios.post(
      `${API_URL}/auth/refresh`,
      { refresh_token: refreshToken },
      {
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        timeout: 20_000,
      }
    )
    const tokens = response.data?.data?.tokens
    if (!tokens?.access_token || !tokens?.refresh_token) {
      throw new ApiError('Invalid refresh response', 'server')
    }

    const session = useAuthStore.getState()
    if (session.sessionVersion === version && session.tokens?.refresh_token === refreshToken) {
      session.setTokens(tokens)
    }
  } catch (error) {
    if (!axios.isAxiosError(error)) throw error
    const session = useAuthStore.getState()
    // Only a rejected refresh credential ends this login. Keep it on
    // network errors, rate limits and server outages for the next request.
    if (
      error.response?.status === 401 &&
      session.sessionVersion === version &&
      session.tokens?.refresh_token === refreshToken
    ) {
      session.logout()
    }
    throw normalizeError(error)
  }
}

function refreshSession(version: number, refreshToken: string): Promise<void> {
  if (refreshInFlight?.version === version) return refreshInFlight.promise
  const promise = performRefresh(version, refreshToken).finally(() => {
    if (refreshInFlight?.version === version) refreshInFlight = null
  })
  refreshInFlight = { version, promise }
  return promise
}

client.interceptors.response.use(
  (res) => res,
  async (error: AxiosError) => {
    if (isApiError(error)) throw error
    const normalized = normalizeError(error)
    const original = error.config as RetryableConfig | undefined
    const session = useAuthStore.getState()
    if (!original || original._sessionVersion !== session.sessionVersion) throw normalized

    if (normalized.kind === 'csrf' && !original._retriedCsrf && original.url?.startsWith('/auth/')) {
      original._retriedCsrf = true
      clearCsrf()
      try {
        const handshake = await acquireCsrf(true)
        // Let the native cookie jar supply the session if Set-Cookie was hidden.
        original.headers.delete('Cookie')
        original.headers.set(csrfHeaders(handshake))
      } catch (cause) {
        throw axios.isAxiosError(cause) ? normalizeError(cause) : normalized
      }
      return client(original)
    }

    if (
      normalized.kind === 'unauthorized' &&
      !original._retriedAfterRefresh &&
      original.headers.Authorization &&
      session.tokens
    ) {
      original._retriedAfterRefresh = true
      // A delayed 401 for a token already rotated by another request only
      // needs a retry. The request interceptor attaches the current token.
      if (original.headers.Authorization === `Bearer ${session.tokens.access_token}`) {
        if (!session.tokens.refresh_token) {
          session.logout()
          throw normalized
        }
        await refreshSession(session.sessionVersion, session.tokens.refresh_token)
      }
      return client(original)
    }

    const body = error.response?.data as { code?: string; error?: { code?: string } } | undefined
    if (normalized.kind === 'forbidden' && (body?.error?.code ?? body?.code) === 'account_inactive') {
      session.logout()
    }

    // Report classes of error that deserve operator attention. We skip
    // network/timeout/offline (expected on bad mobile networks),
    // unauthorized (a session boundary, not a bug), validation (the user
    // typed something wrong), and not_found (often legitimate). Server
    // errors and the catch-all `unknown` get reported — those usually
    // mean a backend regression or unexpected response shape.
    if (normalized.kind === 'server' || normalized.kind === 'unknown') {
      captureError(normalized, {
        api_url: original.url,
        api_method: original.method?.toUpperCase(),
        api_status: normalized.status,
        api_kind: normalized.kind,
      })
    }

    return Promise.reject(normalized)
  }
)

function normalizeError(error: AxiosError): ApiError {
  // No response means the request died on the wire — timeout or network.
  if (!error.response) {
    if (error.code === 'ECONNABORTED' || error.message?.includes('timeout')) {
      return new ApiError('Request timed out', 'timeout', { cause: error })
    }
    return new ApiError('Network error', 'network', { cause: error })
  }

  const status = error.response.status
  const data = error.response.data as any

  if (status === 419) {
    return new ApiError('CSRF token expired', 'csrf', { status, cause: error })
  }
  if (status === 401) {
    return new ApiError('Session expired', 'unauthorized', { status, cause: error })
  }
  if (status === 403) {
    return new ApiError('Forbidden', 'forbidden', { status, cause: error })
  }
  if (status === 404) {
    return new ApiError('Not found', 'not_found', { status, cause: error })
  }
  if (status === 422) {
    return new ApiError(data?.message ?? 'Validation failed', 'validation', {
      status,
      fieldErrors: data?.errors,
      cause: error,
    })
  }
  if (status >= 500) {
    return new ApiError(data?.message ?? 'Server error', 'server', { status, cause: error })
  }
  return new ApiError(data?.message ?? 'Request failed', 'unknown', { status, cause: error })
}

export function isApiError(err: unknown): err is ApiError {
  return err instanceof ApiError
}

export default client
