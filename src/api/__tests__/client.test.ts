/**
 * Tests for the axios client error normalization layer. Covers every
 * `ApiError.kind` branch in `normalizeError`, plus the 401 refresh-retry
 * coalescing.
 */
import MockAdapter from 'axios-mock-adapter'
import client, { ApiError, isApiError } from '../client'
import { useAuthStore } from '../../stores/auth'

// Helper: prime the auth store with a token so the request interceptor
// attaches it without going through the real login flow.
function setTokens(access: string, refresh = 'r-init') {
  useAuthStore.setState({
    user: { id: '1', name: 'T', email: 't@t', role: 'dentist', account_status: 'active' },
    tokens: {
      access_token: access,
      refresh_token: refresh,
      token_type: 'Bearer',
      expires_in: 900,
      refresh_expires_in: 2592000,
    },
    isAuthenticated: true,
    isHydrating: false,
  } as any)
}

function clearAuth() {
  useAuthStore.setState({
    user: null,
    tokens: null,
    isAuthenticated: false,
    isHydrating: false,
  } as any)
}

describe('ApiError + normalizeError', () => {
  let mock: MockAdapter

  beforeEach(() => {
    mock = new MockAdapter(client)
    setTokens('access-1')
  })

  afterEach(() => {
    mock.restore()
    clearAuth()
  })

  it('attaches the Bearer token from the auth store', async () => {
    mock.onGet('/auth/me').reply((config) => {
      expect(config.headers?.Authorization).toBe('Bearer access-1')
      return [200, { data: { id: '1' } }]
    })
    await client.get('/auth/me')
  })

  it('normalizes a network failure to kind=network', async () => {
    mock.onGet('/x').networkError()
    await expect(client.get('/x')).rejects.toMatchObject({
      kind: 'network',
    })
  })

  it('normalizes a timeout to kind=timeout', async () => {
    mock.onGet('/slow').timeout()
    const err: ApiError = await client.get('/slow').catch((e) => e)
    expect(isApiError(err)).toBe(true)
    expect(err.kind).toBe('timeout')
  })

  it('normalizes 403 to forbidden', async () => {
    mock.onGet('/forbidden').reply(403, { message: 'No.' })
    await expect(client.get('/forbidden')).rejects.toMatchObject({
      kind: 'forbidden',
      status: 403,
    })
  })

  it('normalizes 404 to not_found', async () => {
    mock.onGet('/missing').reply(404, {})
    await expect(client.get('/missing')).rejects.toMatchObject({ kind: 'not_found' })
  })

  it('normalizes 422 to validation and surfaces field errors', async () => {
    mock.onPost('/things').reply(422, {
      message: 'invalid',
      errors: { name: ['Required'], email: ['Bad format'] },
    })
    const err: ApiError = await client.post('/things', {}).catch((e) => e)
    expect(err.kind).toBe('validation')
    expect(err.fieldErrors).toEqual({ name: ['Required'], email: ['Bad format'] })
  })

  it('normalizes 5xx to server', async () => {
    mock.onGet('/down').reply(503, { message: 'try later' })
    await expect(client.get('/down')).rejects.toMatchObject({
      kind: 'server',
      status: 503,
    })
  })

  it('normalizes unmapped status to unknown', async () => {
    mock.onGet('/teapot').reply(418, { message: 'no coffee' })
    await expect(client.get('/teapot')).rejects.toMatchObject({ kind: 'unknown' })
  })
})

describe('401 → refresh → retry', () => {
  let mock: MockAdapter

  beforeEach(() => {
    mock = new MockAdapter(client)
    setTokens('expired-access', 'good-refresh')
  })

  afterEach(() => {
    mock.restore()
    clearAuth()
  })

  it('refreshes the token on 401 and retries the original request once', async () => {
    // First call: 401. Refresh: success. Retry: 200.
    let firstCall = true
    mock.onGet('/secret').reply((config) => {
      const auth = config.headers?.Authorization
      if (firstCall) {
        firstCall = false
        return [401, { message: 'expired' }]
      }
      // Retry should carry the NEW token from the refresh response.
      expect(auth).toBe('Bearer new-access')
      return [200, { data: 'ok' }]
    })

    // Refresh endpoint is hit directly on the axios singleton via baseURL
    // (the interceptor uses axios.post, not the client instance, so we
    // intercept against the singleton via passThrough).
    // axios-mock-adapter on `client` doesn't intercept the refresh call
    // — we need to mock the singleton too. Reach in via require:
    const axios = require('axios')
    const singletonMock = new MockAdapter(axios)
    singletonMock.onPost(/auth\/refresh$/).reply(200, {
      data: {
        tokens: {
          access_token: 'new-access',
          refresh_token: 'new-refresh',
          token_type: 'Bearer',
          expires_in: 900,
          refresh_expires_in: 2592000,
        },
      },
    })

    const res = await client.get('/secret')
    expect(res.data).toEqual({ data: 'ok' })
    expect(useAuthStore.getState().tokens?.access_token).toBe('new-access')
    singletonMock.restore()
  })

  it('logs out when refresh fails (no refresh token)', async () => {
    setTokens('expired-access', '') // no refresh token
    mock.onGet('/secret').reply(401, { message: 'expired' })

    await expect(client.get('/secret')).rejects.toMatchObject({ kind: 'unauthorized' })
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
  })
})

describe('independent mobile sessions', () => {
  let api: MockAdapter
  let auth: MockAdapter

  beforeEach(() => {
    api = new MockAdapter(client)
    auth = new MockAdapter(require('axios'))
    setTokens('old', 'refresh-1')
  })

  afterEach(() => {
    api.restore()
    auth.restore()
    clearAuth()
  })

  const refreshUrl = /\/auth\/refresh$/
  const renewed = { data: { tokens: { access_token: 'new', refresh_token: 'refresh-2' } } }

  it.each(['network', 'timeout', '429', '503', 'malformed'])(
    'keeps credentials after a transient refresh failure (%s) and recovers on the next request',
    async (reason) => {
      api.onGet('/patients').reply((req) => [
        req.headers?.Authorization === 'Bearer new' ? 200 : 401,
        {},
      ])
      const handler = auth.onPost(refreshUrl)
      if (reason === 'network') handler.networkErrorOnce()
      else if (reason === 'timeout') handler.timeoutOnce()
      else if (reason === 'malformed') handler.replyOnce(200, {})
      else handler.replyOnce(Number(reason), {})
      auth.onPost(refreshUrl).reply(200, renewed)

      await expect(client.get('/patients')).rejects.toBeInstanceOf(ApiError)
      expect(useAuthStore.getState().isAuthenticated).toBe(true)
      expect(useAuthStore.getState().tokens?.refresh_token).toBe('refresh-1')
      await expect(client.get('/patients')).resolves.toMatchObject({ status: 200 })
      expect(useAuthStore.getState().tokens?.refresh_token).toBe('refresh-2')
    }
  )

  it('ends the current session when the server rejects its refresh token', async () => {
    api.onGet('/patients').reply(401)
    auth.onPost(refreshUrl).reply(401)
    await expect(client.get('/patients')).rejects.toMatchObject({ kind: 'unauthorized' })
    expect(useAuthStore.getState().tokens).toBeNull()
  })

  it('does not refresh or log out on a failed login attempt', async () => {
    api.onPost('/auth/login').reply(401)
    await expect(client.post('/auth/login')).rejects.toMatchObject({ kind: 'unauthorized' })
    expect(auth.history.post).toHaveLength(0)
    expect(useAuthStore.getState().tokens?.access_token).toBe('old')
  })

  it('renews CSRF once without rotating bearer tokens or logging out on a second 419', async () => {
    auth.onGet(/\/auth\/csrf-token$/).reply(200, { token: 'fresh' })
    api.onPost('/auth/change-password').reply(419)
    await expect(client.post('/auth/change-password', {}, {
      headers: { 'X-CSRF-TOKEN': 'stale', Cookie: 'identa-session=old' },
    })).rejects.toMatchObject({ kind: 'csrf' })
    expect(api.history.post).toHaveLength(2)
    expect(api.history.post[1].headers?.['X-CSRF-TOKEN']).toBe('fresh')
    expect(api.history.post[1].headers?.Cookie).toBeUndefined()
    expect(auth.history.post).toHaveLength(0)
    expect(useAuthStore.getState().isAuthenticated).toBe(true)
  })

  it('still logs out an account disabled by the server', async () => {
    api.onGet('/auth/me').reply(403, { error: { code: 'account_inactive' } })
    await expect(client.get('/auth/me')).rejects.toMatchObject({ kind: 'forbidden' })
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
  })

  it('shares one refresh across parallel 401s and reuses the new token for late 401s', async () => {
    let release!: (response: [number, object]) => void
    const delayed = new Promise<[number, object]>((resolve) => { release = resolve })
    api.onGet('/slow').replyOnce(() => delayed)
    api.onGet('/slow').reply(200)
    api.onGet('/patients').reply((req) => [
      req.headers?.Authorization === 'Bearer new' ? 200 : 401,
      {},
    ])
    auth.onPost(refreshUrl).reply(200, renewed)

    const slow = client.get('/slow')
    await Promise.all([client.get('/patients'), client.get('/patients')])
    release([401, {}])
    await slow
    expect(auth.history.post).toHaveLength(1)
    expect(useAuthStore.getState().tokens?.access_token).toBe('new')
  })

  it.each([200, 401])('ignores a stale refresh response (%i) after another login', async (status) => {
    api.onPost('/patients').reply(401)
    auth.onPost(refreshUrl).reply(() => {
      const { user, tokens, setSession } = useAuthStore.getState()
      setSession(user!, { ...tokens!, access_token: 'other', refresh_token: 'other-refresh' })
      return [status, renewed]
    })

    await expect(client.post('/patients')).rejects.toMatchObject({ kind: 'unauthorized' })
    expect(api.history.post).toHaveLength(1)
    expect(useAuthStore.getState().tokens?.access_token).toBe('other')
  })

  it('does not restore a signed-out session after a successful late refresh', async () => {
    api.onGet('/patients').reply(401)
    auth.onPost(refreshUrl).reply(() => {
      useAuthStore.getState().logout()
      return [200, renewed]
    })
    await expect(client.get('/patients')).rejects.toMatchObject({ kind: 'unauthorized' })
    expect(useAuthStore.getState().tokens).toBeNull()
    expect(api.history.get).toHaveLength(1)
  })
})
