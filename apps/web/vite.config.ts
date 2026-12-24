import { defineConfig, type Plugin } from 'vite'
import preact from '@preact/preset-vite'
import { execSync } from 'node:child_process'
import { renderStaticPage, renderUpdatesFeed, STATIC_PAGE_SLUGS } from './scripts/static-pages.ts'
import { renderSitemap } from './scripts/sitemap.ts'
import { withDevLoopbackSources } from './scripts/dev-csp.ts'

function runGit(command: string): string | undefined {
  try {
    return execSync(command, { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim()
  } catch {
    return undefined
  }
}

function buildId(): string {
  const envSha = process.env.GITHUB_SHA
  if (envSha) return envSha.slice(0, 12)

  const gitSha = runGit('git rev-parse --short=12 HEAD')
  if (!gitSha) return process.env.npm_package_version ? `v${process.env.npm_package_version}` : 'dev'

  const dirty = runGit('git status --porcelain')
  return dirty ? `${gitSha}-dirty` : gitSha
}

function versionManifestPlugin(webVersion: string): Plugin {
  const source = `${JSON.stringify({ webVersion })}\n`
  return {
    name: 'elixir-drop-version-manifest',
    configureServer(server) {
      server.middlewares.use('/version.json', (request, response, next) => {
        if (request.method !== 'GET' && request.method !== 'HEAD') return next()
        response.statusCode = 200
        response.setHeader('Content-Type', 'application/json; charset=utf-8')
        response.setHeader('Cache-Control', 'no-store')
        response.end(request.method === 'HEAD' ? undefined : source)
      })
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'version.json', source })
    }
  }
}

function staticPagesPlugin(): Plugin {
  const paths = new Map(STATIC_PAGE_SLUGS.map((slug) => [`/${slug}/`, slug]))
  return {
    name: 'elixir-drop-static-pages',
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.method !== 'GET' && request.method !== 'HEAD') return next()
        const pathname = new URL(request.url ?? '/', 'http://localhost').pathname
        if (pathname === '/sitemap.xml') {
          const source = renderSitemap()
          response.statusCode = 200
          response.setHeader('Content-Type', 'application/xml; charset=utf-8')
          response.end(request.method === 'HEAD' ? undefined : source)
          return
        }
        if (pathname === '/feed.xml') {
          const source = renderUpdatesFeed()
          response.statusCode = 200
          response.setHeader('Content-Type', 'application/rss+xml; charset=utf-8')
          response.end(request.method === 'HEAD' ? undefined : source)
          return
        }
        const slug = paths.get(pathname.endsWith('/') ? pathname : `${pathname}/`)
        if (!slug) return next()
        const source = renderStaticPage(slug)
        response.statusCode = 200
        response.setHeader('Content-Type', 'text/html; charset=utf-8')
        response.end(request.method === 'HEAD' ? undefined : source)
      })
    },
    generateBundle() {
      for (const slug of STATIC_PAGE_SLUGS) {
        this.emitFile({ type: 'asset', fileName: `${slug}/index.html`, source: renderStaticPage(slug) })
      }
      this.emitFile({ type: 'asset', fileName: 'feed.xml', source: renderUpdatesFeed() })
      this.emitFile({ type: 'asset', fileName: 'sitemap.xml', source: renderSitemap() })
    }
  }
}

// Dev server only (`apply: 'serve'`): the built index.html keeps the policy
// exactly as written in the source file.
function devLoopbackCspPlugin(): Plugin {
  return {
    name: 'elixir-drop-dev-loopback-csp',
    apply: 'serve',
    transformIndexHtml: (html) => withDevLoopbackSources(html)
  }
}

const currentBuildId = buildId()

export default defineConfig({
  plugins: [preact(), versionManifestPlugin(currentBuildId), staticPagesPlugin(), devLoopbackCspPlugin()],
  base: '/',
  define: {
    __ELIXIR_DROP_BUILD_ID__: JSON.stringify(currentBuildId),
    __ELIXIR_DROP_BUILD_DATE__: JSON.stringify(process.env.BUILD_DATE ?? new Date().toISOString())
  }
})
