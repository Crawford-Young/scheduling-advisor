import { redirectSystemPath } from './app/+native-intent'

const at = (path: string): string => redirectSystemPath({ path, initial: true })

it.each([
  'dev.crawfordyoung.cybond:/oauth/callback?code=made-up&state=made-up',
  'dev.crawfordyoung.cybond:/oauth/callback#made-up',
  'dev.crawfordyoung.cybond:///oauth/callback?code=made-up',
  '/oauth/callback?code=made-up',
])('keeps what a sign-in link carries out of the router (%#)', (path) => {
  expect(at(path)).toBe('/oauth/callback')
})

it.each([
  'dev.crawfordyoung.cybond:/session/e1?step=2',
  '/session/e1',
  '/',
  '',
  'dev.crawfordyoung.cybond:/session/e1?from=/oauth/callback',
])('leaves any other link alone (%#)', (path) => {
  expect(at(path)).toBe(path)
})
