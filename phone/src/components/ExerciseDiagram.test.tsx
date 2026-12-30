import { render, screen } from '@testing-library/react-native'
import * as ReactNative from 'react-native'
import type { Diagram, DiagramShape } from '@/pure/types'
import { colors, rgb } from '@/theme/tokens'
import { ExerciseDiagram } from './ExerciseDiagram'

const LARGE = 160
const THUMBNAIL = 64

type Host = ReturnType<typeof screen.container.queryAll>[number]

function drawn(type: string): Host[] {
  return screen.container.queryAll((element) => element.type === type)
}

function widths(): readonly unknown[] {
  return drawn('RNSVGCircle').map(({ props }) => props.strokeWidth as unknown)
}

async function show(shapes: readonly DiagramShape[], size = LARGE): Promise<void> {
  await render(<ExerciseDiagram diagram={{ shapes }} size={size} />)
}

/** How the drawing library hands a colour to the phone. */
function paint(token: 'muted-foreground' | 'accent-subtle-foreground', scheme: 'light' | 'dark') {
  return { type: 0, payload: ReactNative.processColor(rgb(colors[scheme][token])) }
}

afterEach(() => jest.restoreAllMocks())

describe('ExerciseDiagram', () => {
  it('draws each kind of shape where the plan puts it', async () => {
    await show([
      { kind: 'line', x1: 1, y1: 2, x2: 3, y2: 4 },
      { kind: 'circle', cx: 50, cy: 20, r: 8 },
      { kind: 'ellipse', cx: 40, cy: 30, rx: 9, ry: 5 },
      { kind: 'rect', x: 10, y: 90, width: 60, height: 3 },
      {
        kind: 'polyline',
        points: [
          [1, 2],
          [30, 40],
        ],
      },
    ])

    expect(drawn('RNSVGLine')[0]?.props).toMatchObject({ x1: 1, y1: 2, x2: 3, y2: 4 })
    expect(drawn('RNSVGCircle')[0]?.props).toMatchObject({ cx: 50, cy: 20, r: 8 })
    expect(drawn('RNSVGEllipse')[0]?.props).toMatchObject({ cx: 40, cy: 30, rx: 9, ry: 5 })
    expect(drawn('RNSVGRect')[0]?.props).toMatchObject({ x: 10, y: 90, width: 60, height: 3 })
    expect(drawn('RNSVGPath')[0]?.props).toMatchObject({ d: 'M1 2 30 40' })
  })

  it('gives an arrow a head at its far end, turned the way it points', async () => {
    await show([{ kind: 'arrow', x1: 50, y1: 50, x2: 50, y2: 20 }])

    expect(drawn('RNSVGLine')[0]?.props).toMatchObject({ x1: 50, y1: 50, x2: 50, y2: 20 })
    // Pointing up: the tip a little past the end, the base below it.
    expect(drawn('RNSVGPath')[0]?.props).toMatchObject({ d: 'M50 18.4 54 26.4 46 26.4z' })
  })

  it.each(['light', 'dark'] as const)(
    'uses the %s theme, with its own colour for the moving part',
    async (scheme) => {
      jest.spyOn(ReactNative, 'useColorScheme').mockReturnValue(scheme)

      await show([
        { kind: 'line', x1: 1, y1: 2, x2: 3, y2: 4 },
        { kind: 'line', x1: 5, y1: 6, x2: 7, y2: 8, emphasis: true },
      ])

      const [still, moving] = drawn('RNSVGLine')
      expect(still?.props.stroke).toEqual(paint('muted-foreground', scheme))
      expect(moving?.props.stroke).toEqual(paint('accent-subtle-foreground', scheme))
    },
  )

  it('keeps lines as thick on the screen at any size', async () => {
    const shapes: DiagramShape[] = [
      { kind: 'circle', cx: 5, cy: 5, r: 5 },
      { kind: 'circle', cx: 5, cy: 5, r: 5, emphasis: true },
    ]
    await show(shapes, 50)
    expect(widths()).toEqual([4, 6])

    await show(shapes, 200)
    expect(widths()).toEqual([1, 1.5])
  })

  it('writes labels as plain text, and only where they can be read', async () => {
    const label: DiagramShape = { kind: 'label', x: 8, y: 16, text: '<b>Hips</b>' }
    await show([label])
    expect(drawn('RNSVGTSpan')[0]?.props).toMatchObject({ content: '<b>Hips</b>' })

    await show([label], THUMBNAIL)
    expect(drawn('RNSVGTSpan')).toHaveLength(0)
  })

  it('is hidden from the screen reader', async () => {
    await render(
      <ExerciseDiagram
        diagram={{ alt: 'A squat', shapes: [{ kind: 'circle', cx: 5, cy: 5, r: 5 }] }}
        size={LARGE}
      />,
    )

    expect(screen.queryByTestId('exercise-diagram')).toBeNull()
    expect(screen.getByTestId('exercise-diagram', { includeHiddenElements: true })).toBeTruthy()
    expect(screen.queryByLabelText('A squat')).toBeNull()
  })

  const unreadable: readonly (readonly [string, Diagram | null])[] = [
    ['no diagram', null],
    ['no shapes', { shapes: [] }],
    ['a number that is not one', { shapes: [{ kind: 'circle', cx: NaN, cy: 5, r: 5 }] }],
    ['a point outside the drawing', { shapes: [{ kind: 'line', x1: 0, y1: 0, x2: 101, y2: 0 }] }],
    ['a size below nothing', { shapes: [{ kind: 'rect', x: 0, y: 0, width: -1, height: 2 }] }],
    [
      'a number written as text',
      { shapes: [{ kind: 'label', x: '5', y: 5, text: 'Up' } as unknown as DiagramShape] },
    ],
    [
      'a shape it does not know',
      { shapes: [{ kind: 'path', d: 'M0,0' } as unknown as DiagramShape] },
    ],
  ]

  it.each(unreadable)('shows a plain picture for %s', async (_, diagram) => {
    await render(<ExerciseDiagram diagram={diagram} size={THUMBNAIL} />)

    expect(
      screen.getByTestId('exercise-diagram-placeholder', { includeHiddenElements: true }),
    ).toHaveStyle({ width: THUMBNAIL, height: THUMBNAIL })
    expect(screen.queryByTestId('exercise-diagram-placeholder')).toBeNull()
  })
})
