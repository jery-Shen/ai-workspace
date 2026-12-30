// Both the Runner proxy and one-shot summaries use the account's resolved Messages endpoint.
export function requestRunnerModel({ baseUrl, apiKey, authType, model }, body, { signal, path = '/messages', beta } = {}) {
  const headers = { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' }
  if (authType === 'x-api-key') headers['x-api-key'] = apiKey
  else headers.Authorization = `Bearer ${apiKey}`
  if (beta) headers['anthropic-beta'] = beta
  const base = authType ? `${baseUrl.replace(/\/v1\/?$/, '')}/v1` : baseUrl.replace(/\/$/, '')
  return fetch(`${base}${path}`, {
    method: 'POST', redirect: 'error', signal, headers,
    body: JSON.stringify({ ...body, model }),
  })
}
