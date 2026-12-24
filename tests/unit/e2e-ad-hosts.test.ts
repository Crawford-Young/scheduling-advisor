// @vitest-environment node
// Importing Playwright under happy-dom makes it request localhost:3000.
import { describe, it, expect } from 'vitest'
import { isAdHost } from '../e2e/support/test'

describe('isAdHost', () => {
  it.each([
    'googlesyndication.com',
    'pagead2.googlesyndication.com',
    'tpc.googlesyndication.com',
    'googleads.g.doubleclick.net',
    'www.googletagservices.com',
    'partner.googleadservices.com',
    'ep2.adtrafficquality.google',
    'fundingchoicesmessages.google.com',
    'adservice.google.com',
  ])('blocks %s', (hostname) => {
    expect(isAdHost(hostname)).toBe(true)
  })

  it.each([
    'localhost',
    'www.google.com',
    'accounts.google.com',
    'google.com',
    'sub.adservice.google.com',
    'notdoubleclick.net',
    'doubleclick.net.example.com',
    'googlesyndication.com.example.com',
  ])('lets %s through', (hostname) => {
    expect(isAdHost(hostname)).toBe(false)
  })
})
