import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface SeenRequest {
  method: string
  url: string
  bytes: number
}

export interface FakeSentry {
  /* `http://127.0.0.1:порт` — значение SENTRY_URL. */
  url: string
  host: string
  requests: SeenRequest[]
  /* Пустой список репозиториев организации (интеграция не настроена): `release set-commits --auto` на этом падает. */
  setNoRepos: (value: boolean) => void
  close: () => Promise<void>
}

/*
 * Поддельный Sentry: ровно столько API, сколько нужно release → set-commits → finalize → deploy и загрузке артефакт-бандла
 * с debug-id. Список репозиториев отвечает репозиторием с запрошенным именем: `release set-commits --auto` берёт имя из
 * git remote того каталога, где тест запущен, и заранее его не угадать.
 */
export async function startFakeSentry(): Promise<FakeSentry> {
  const requests: SeenRequest[] = []
  let noRepos = false
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
    })
    request.on('end', () => {
      const { port } = server.address() as AddressInfo
      const url = request.url ?? ''
      requests.push({ method: request.method ?? '', url, bytes: Buffer.concat(chunks).length })
      response.setHeader('content-type', 'application/json')
      if (url.includes('chunk-upload') && request.method === 'GET') {
        response.end(
          JSON.stringify({
            url: `http://127.0.0.1:${String(port)}/api/0/organizations/pushka-biz/chunk-upload/`,
            chunkSize: 8_388_608,
            chunksPerRequest: 64,
            maxFileSize: 2_147_483_648,
            maxRequestSize: 33_554_432,
            concurrency: 1,
            hashAlgorithm: 'sha1',
            compression: ['gzip'],
            accept: ['debug_files', 'release_files', 'sources', 'artifact_bundles', 'artifact_bundles_v2'],
          }),
        )
        return
      }
      if (url.includes('/repos/')) {
        const name = noRepos ? null : new URL(url, 'http://fake.invalid').searchParams.get('query')
        const repos = name
          ? [
              {
                id: '1',
                name,
                provider: { id: 'integrations:github', name: 'GitHub' },
                status: 'active',
                url: `https://github.com/${name}`,
                dateCreated: '2020-01-01T00:00:00Z',
                integrationId: '1',
                externalSlug: name,
                externalId: '1',
              },
            ]
          : []
        response.end(JSON.stringify(repos))
        return
      }
      if (url.includes('assemble')) {
        response.end(JSON.stringify({ state: 'ok', missingChunks: [] }))
        return
      }
      response.end('{}')
    })
  })
  const listening = Promise.withResolvers<number>()
  server.listen(0, '127.0.0.1', () => {
    listening.resolve((server.address() as AddressInfo).port)
  })
  const port = await listening.promise
  return {
    url: `http://127.0.0.1:${String(port)}`,
    host: `127.0.0.1:${String(port)}`,
    requests,
    setNoRepos: (value) => {
      noRepos = value
    },
    close: async () => {
      server.closeAllConnections()
      const closed = Promise.withResolvers<void>()
      server.close(() => {
        closed.resolve()
      })
      await closed.promise
    },
  }
}
