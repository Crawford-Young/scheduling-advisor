import Stripe from 'stripe'
import { env } from '@/env'

/** For each try. The SDK waits 80 s, longer than a person at a button does. */
const REQUEST_TIMEOUT_MS = 10_000

export const stripe = new Stripe(env.STRIPE_SECRET_KEY, {
  apiVersion: '2026-12-16.endive',
  timeout: REQUEST_TIMEOUT_MS,
})
