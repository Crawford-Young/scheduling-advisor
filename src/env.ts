import { createEnv } from '@t3-oss/env-nextjs'
import { z } from 'zod'
import { tokenEncKeySchema } from '@/lib/token-key'
import { vapidEmailSchema } from '@/lib/vapid-email'

export const env = createEnv({
  server: {
    DATABASE_URL: z.url(),
    // The sign-in's own connection (src/server/auth/pool.ts). Unset, it is DATABASE_URL.
    AUTH_DATABASE_URL: z.url().optional(),
    AUTH_SECRET: z.string().min(32),
    AUTH_GOOGLE_ID: z.string().min(1),
    AUTH_GOOGLE_SECRET: z.string().min(1),
    // Base64 of 32 bytes, checked at boot and by `next build` (#190), so a bad key fails the build, not the first token write.
    TOKEN_ENC_KEY: tokenEncKeySchema,
    UPSTASH_REDIS_REST_URL: z.url(),
    UPSTASH_REDIS_REST_TOKEN: z.string().min(1),
    VAPID_PRIVATE_KEY: z.string().min(1),
    VAPID_EMAIL: vapidEmailSchema,
    CALENDAR_SERVICE_IMPL: z.enum(['google-calendar']).default('google-calendar'),
    NOTIFICATION_SERVICE_IMPL: z.enum(['web-push']).default('web-push'),
    ANTHROPIC_API_KEY: z.string().min(1),
    STRIPE_SECRET_KEY: z.string().min(1),
    STRIPE_WEBHOOK_SECRET: z.string().min(1),
    STRIPE_PRICE_ID_STARTER: z.string().min(1),
    STRIPE_PRICE_ID_GROWTH: z.string().min(1),
    STRIPE_PRICE_ID_PRO: z.string().min(1),
    STRIPE_PACK_PRICE_ID_SMALL: z.string().min(1),
    STRIPE_PACK_PRICE_ID_MEDIUM: z.string().min(1),
    STRIPE_PACK_PRICE_ID_LARGE: z.string().min(1),
    COMPED_EMAILS: z.string().optional(),
    // Admin feedback widget (cybond-specs#16). All optional: with any unset the
    // widget is not rendered and /api/feedback answers 404 to everyone else.
    FEEDBACK_GITHUB_APP_ID: z.string().optional(),
    FEEDBACK_GITHUB_APP_PRIVATE_KEY: z.string().optional(),
    FEEDBACK_GITHUB_INSTALLATION_ID: z.string().optional(),
    FEEDBACK_REPO: z.string().optional(),
    FEEDBACK_ADMIN_EMAILS: z.string().optional(),
    // Outlook calendar import (cybond-specs#62). Optional: with either unset it is off.
    OUTLOOK_CLIENT_ID: z.string().optional(),
    OUTLOOK_CLIENT_SECRET: z.string().optional(),
    // Account email (docs/agents/account-email.md). Optional: with either unset
    // nothing is sent, and whatever needs an email is not offered.
    RESEND_API_KEY: z.string().optional(),
    EMAIL_FROM: z.string().optional(),
    // Set by Vercel; attached to feedback reports as the build SHA.
    VERCEL_GIT_COMMIT_SHA: z.string().optional(),
  },
  client: {
    NEXT_PUBLIC_VAPID_PUBLIC_KEY: z.string().min(1),
    NEXT_PUBLIC_APP_URL: z.url(),
    // Ads (#129). Both optional: unset shows the Cybond unit to free members.
    // Empty or digits; empty falls back to the Cybond unit (src/lib/adsense.ts).
    NEXT_PUBLIC_ADSENSE_SLOT_CYBOND: z.string().regex(/^\d*$/).optional(),
    // `1` renders no ad unit and loads no ad script anywhere.
    NEXT_PUBLIC_ADSENSE_DISABLED: z.enum(['', '0', '1']).optional(),
  },
  runtimeEnv: {
    DATABASE_URL: process.env.DATABASE_URL,
    AUTH_DATABASE_URL: process.env.AUTH_DATABASE_URL,
    AUTH_SECRET: process.env.AUTH_SECRET,
    AUTH_GOOGLE_ID: process.env.AUTH_GOOGLE_ID,
    AUTH_GOOGLE_SECRET: process.env.AUTH_GOOGLE_SECRET,
    TOKEN_ENC_KEY: process.env.TOKEN_ENC_KEY,
    UPSTASH_REDIS_REST_URL: process.env.UPSTASH_REDIS_REST_URL,
    UPSTASH_REDIS_REST_TOKEN: process.env.UPSTASH_REDIS_REST_TOKEN,
    VAPID_PRIVATE_KEY: process.env.VAPID_PRIVATE_KEY,
    VAPID_EMAIL: process.env.VAPID_EMAIL,
    CALENDAR_SERVICE_IMPL: process.env.CALENDAR_SERVICE_IMPL,
    NOTIFICATION_SERVICE_IMPL: process.env.NOTIFICATION_SERVICE_IMPL,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY,
    STRIPE_WEBHOOK_SECRET: process.env.STRIPE_WEBHOOK_SECRET,
    STRIPE_PRICE_ID_STARTER: process.env.STRIPE_PRICE_ID_STARTER,
    STRIPE_PRICE_ID_GROWTH: process.env.STRIPE_PRICE_ID_GROWTH,
    STRIPE_PRICE_ID_PRO: process.env.STRIPE_PRICE_ID_PRO,
    STRIPE_PACK_PRICE_ID_SMALL: process.env.STRIPE_PACK_PRICE_ID_SMALL,
    STRIPE_PACK_PRICE_ID_MEDIUM: process.env.STRIPE_PACK_PRICE_ID_MEDIUM,
    STRIPE_PACK_PRICE_ID_LARGE: process.env.STRIPE_PACK_PRICE_ID_LARGE,
    COMPED_EMAILS: process.env.COMPED_EMAILS,
    FEEDBACK_GITHUB_APP_ID: process.env.FEEDBACK_GITHUB_APP_ID,
    FEEDBACK_GITHUB_APP_PRIVATE_KEY: process.env.FEEDBACK_GITHUB_APP_PRIVATE_KEY,
    FEEDBACK_GITHUB_INSTALLATION_ID: process.env.FEEDBACK_GITHUB_INSTALLATION_ID,
    FEEDBACK_REPO: process.env.FEEDBACK_REPO,
    FEEDBACK_ADMIN_EMAILS: process.env.FEEDBACK_ADMIN_EMAILS,
    OUTLOOK_CLIENT_ID: process.env.OUTLOOK_CLIENT_ID,
    OUTLOOK_CLIENT_SECRET: process.env.OUTLOOK_CLIENT_SECRET,
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    EMAIL_FROM: process.env.EMAIL_FROM,
    VERCEL_GIT_COMMIT_SHA: process.env.VERCEL_GIT_COMMIT_SHA,
    NEXT_PUBLIC_VAPID_PUBLIC_KEY: process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY,
    NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
    NEXT_PUBLIC_ADSENSE_SLOT_CYBOND: process.env.NEXT_PUBLIC_ADSENSE_SLOT_CYBOND,
    NEXT_PUBLIC_ADSENSE_DISABLED: process.env.NEXT_PUBLIC_ADSENSE_DISABLED,
  },
})
