import { colors, type ColorToken } from './tokens'

// Class names take their colours from CSS that NativeWind compiles for the phone, and the other
// tests stub that CSS. This one compiles it the same way: a browser shows the right theme even
// when the phone has only one.

const TOKENS = Object.keys(colors.light) as ColorToken[]

interface CompiledCss {
  readonly rootVariables: Readonly<Record<string, Readonly<{ light?: number[]; dark?: number[] }>>>
}

interface Compiler {
  readonly cssToReactNativeRuntime: (css: string) => CompiledCss
}

async function compile(): Promise<CompiledCss> {
  // Without it NativeWind writes the web's CSS.
  jest.replaceProperty(process, 'env', { ...process.env, NATIVEWIND_OS: 'ios' })
  const { default: postcss } = jest.requireActual<typeof import('postcss')>('postcss')
  const tailwind = jest.requireActual<(config: object) => import('postcss').Plugin>('tailwindcss')
  const { default: config } =
    jest.requireActual<typeof import('../../tailwind.config')>('../../tailwind.config')
  const { cssToReactNativeRuntime } = jest.requireActual<Compiler>(
    'react-native-css-interop/dist/css-to-rn',
  )
  // Only the colours that some class uses are kept.
  const content = [{ raw: TOKENS.map((token) => `bg-${token}`).join(' ') }]
  const { css } = await postcss([tailwind({ ...config, content })]).process(
    '@tailwind base; @tailwind utilities;',
    { from: undefined },
  )
  return cssToReactNativeRuntime(css)
}

afterEach(() => jest.restoreAllMocks())

it('gives class names both themes on a phone', async () => {
  const { rootVariables } = await compile()

  for (const token of TOKENS) {
    expect({ token, ...rootVariables[`--color-${token}`] }).toEqual({
      token,
      light: colors.light[token].split(' ').map(Number),
      dark: colors.dark[token].split(' ').map(Number),
    })
  }
})
