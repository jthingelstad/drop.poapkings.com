import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEV_LOOPBACK_SOURCES, withDevLoopbackSources } from '../../scripts/dev-csp'

const indexHtml = readFileSync(join(process.cwd(), 'index.html'), 'utf8')

function policy(html: string): string {
  const content = /http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(html)?.[1]
  if (!content) throw new Error('index.html carries no Content-Security-Policy')
  return content
}

function directive(html: string, name: string): string[] {
  const found = policy(html)
    .split(';')
    .map((part) => part.trim().split(/\s+/))
    .find(([first]) => first === name)
  return found?.slice(1) ?? []
}

describe('page Content-Security-Policy', () => {
  it('names no loopback address in the page that ships', () => {
    expect(policy(indexHtml)).not.toMatch(/localhost|127\.0\.0\.1|\[::1\]|ws:/)
    expect(directive(indexHtml, 'connect-src')).toEqual([
      "'self'",
      'https://tinylytics.app',
      'https://*.tinylytics.app',
      'https://drop.poapkings.com'
    ])
  })

  it('adds the loopback sources to connect-src alone for the dev server', () => {
    const served = withDevLoopbackSources(indexHtml)
    expect(directive(served, 'connect-src')).toEqual([...directive(indexHtml, 'connect-src'), ...DEV_LOOPBACK_SOURCES])
    for (const name of ['default-src', 'script-src', 'img-src', 'worker-src'])
      expect(directive(served, name)).toEqual(directive(indexHtml, name))
    expect(served.replace(` ${DEV_LOOPBACK_SOURCES.join(' ')}`, '')).toBe(indexHtml)
  })

  it('fails loudly when the page has no connect-src to extend', () => {
    expect(() => withDevLoopbackSources('<meta content="default-src \'self\'" />')).toThrow(/connect-src/)
  })
})
