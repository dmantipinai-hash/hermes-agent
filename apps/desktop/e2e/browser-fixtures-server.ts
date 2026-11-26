/**
 * Static server for the browser e2e-gate fixtures (e2e/fixtures/browser/).
 *
 * Real http origin on 127.0.0.1, not file:// — pages get a true origin, forms
 * can navigate (nav-submit → results.html), and the webview treats them like
 * ordinary sites. One server per test run; random port, closed in cleanup.
 */

import * as http from 'node:http'
import * as fs from 'node:fs'
import * as path from 'node:path'

const FIXTURES_DIR = path.resolve(import.meta.dirname, 'fixtures', 'browser')

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8'
}

export interface BrowserFixturesServer {
  /** Absolute URL for a fixture file (e.g. url('/grid.html')). */
  url(fixturePath: string): string
  close(): Promise<void>
}

export function startBrowserFixtures(): Promise<BrowserFixturesServer> {
  const server = http.createServer((req, res) => {
    // Рывок 5.2, часть 2: медленный API для late-modal — реакция страницы
    // приходит через `ms` после запроса (модалка Ozon: API → дозагрузка → DOM).
    if ((req.url ?? '').startsWith('/api/slow')) {
      const asked = Number(new URL(req.url ?? '', 'http://127.0.0.1').searchParams.get('ms') ?? 500)
      const ms = Math.min(Number.isFinite(asked) && asked > 0 ? asked : 500, 3000)

      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ title: 'Выберите адрес', ms }))
      }, ms)

      return
    }

    const file = (req.url ?? '/').split('?')[0].replace(/^\//, '') || 'grid.html'
    const fsPath = path.join(FIXTURES_DIR, path.normalize(file))

    // The fixtures dir is the only reachable root.
    if (!fsPath.startsWith(FIXTURES_DIR)) {
      res.writeHead(403)
      res.end('forbidden')
      return
    }

    fs.readFile(fsPath, (err, body) => {
      if (err) {
        res.writeHead(404)
        res.end('not found')
        return
      }

      res.writeHead(200, { 'content-type': CONTENT_TYPES[path.extname(fsPath)] ?? 'text/plain; charset=utf-8' })
      res.end(body)
    })
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as { port: number }

      resolve({
        url: (fixturePath: string) => `http://127.0.0.1:${address.port}/${fixturePath.replace(/^\//, '')}`,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done())
          })
      })
    })
  })
}
