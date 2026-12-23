import { Geist, Geist_Mono } from 'next/font/google'

const geistSans = Geist({
  variable: '--font-geist-sans',
  subsets: ['latin'],
})

const geistMono = Geist_Mono({
  variable: '--font-geist-mono',
  subsets: ['latin'],
})

/** Goes on `<html>`: globals.css points `--font-sans` and `--font-mono` at the two variables. */
export const FONT_VARIABLES_CLASS = `${geistSans.variable} ${geistMono.variable}`
