import { expect, type Page } from '@playwright/test'

const ADDED_TIMEOUT_MS = 15_000

/** Gives this page a device that makes passkeys and checks the person's face, finger or PIN. */
export async function plugInDevice(page: Page): Promise<void> {
  const device = await page.context().newCDPSession(page)
  await device.send('WebAuthn.enable')
  await device.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })
}

/** Adds a passkey on Settings → Security, which the page must already show. */
export async function addPasskey(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Add a passkey' }).click()
  await expect(page.getByText('Passkey added.')).toBeVisible({ timeout: ADDED_TIMEOUT_MS })
}
