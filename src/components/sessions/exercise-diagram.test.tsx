import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { DiagramShape, ExerciseDiagram } from '@/lib/schemas/exercise-diagram'
import { SAMPLE_DIAGRAMS } from '@/lib/schemas/exercise-diagram.fixtures'
import { ExerciseDiagramView, type DiagramSize } from './exercise-diagram'

const EMPHASIS_CLASS = 'text-accent-subtle-foreground'

function renderDiagram(
  shapes: readonly DiagramShape[],
  extra: { readonly alt?: string; readonly size?: DiagramSize } = {},
): SVGSVGElement {
  const diagram: ExerciseDiagram = {
    shapes: shapes as ExerciseDiagram['shapes'],
    ...(extra.alt === undefined ? {} : { alt: extra.alt }),
  }
  render(<ExerciseDiagramView diagram={diagram} itemName="Pull-up" size={extra.size ?? 'large'} />)
  return screen.getByRole('img') as unknown as SVGSVGElement
}

function only(root: ParentNode, selector: string): Element {
  const found = root.querySelectorAll(selector)
  expect(found).toHaveLength(1)
  return found[0]!
}

describe('ExerciseDiagramView — the svg', () => {
  it('draws on a fixed 100×100 view box, named by its alt', () => {
    const svg = renderDiagram([{ kind: 'line', x1: 0, y1: 0, x2: 10, y2: 10 }], {
      alt: 'A figure hanging from a bar',
    })
    expect(svg.tagName.toLowerCase()).toBe('svg')
    expect(svg).toHaveAttribute('viewBox', '0 0 100 100')
    expect(svg).toHaveAccessibleName('A figure hanging from a bar')
  })

  it('falls back to "<item name> diagram" with no alt', () => {
    expect(renderDiagram([{ kind: 'line', x1: 0, y1: 0, x2: 10, y2: 10 }])).toHaveAccessibleName(
      'Pull-up diagram',
    )
  })

  it.each([
    ['part', 'size-10'],
    ['thumbnail', 'size-16'],
    ['large', 'max-w-40'],
  ] as const)('sizes a %s diagram with %s', (size, cls) => {
    expect(renderDiagram([{ kind: 'circle', cx: 5, cy: 5, r: 2 }], { size })).toHaveClass(cls)
  })

  it('strokes in the current colour with no fill', () => {
    const svg = renderDiagram([{ kind: 'circle', cx: 50, cy: 50, r: 10 }])
    const circle = only(svg, 'circle')
    expect(circle).toHaveAttribute('stroke', 'currentColor')
    expect(circle).toHaveAttribute('fill', 'none')
    expect(circle).toHaveAttribute('stroke-width', '2')
    expect(circle).toHaveAttribute('vector-effect', 'non-scaling-stroke')
  })
})

describe('ExerciseDiagramView — small sizes and decorative copies', () => {
  const labelled: readonly DiagramShape[] = [
    { kind: 'line', x1: 0, y1: 0, x2: 10, y2: 10 },
    { kind: 'label', x: 4, y: 97, text: 'Chest to bar' },
  ]

  it.each(['part', 'thumbnail'] as const)('leaves labels out of a %s diagram', (size) => {
    const svg = renderDiagram(labelled, { size })
    expect(svg.querySelector('text')).toBeNull()
    expect(svg.querySelector('line')).not.toBeNull()
  })

  it('keeps labels on a large diagram', () => {
    expect(renderDiagram(labelled, { size: 'large' }).querySelector('text')).not.toBeNull()
  })

  it('hides a decorative copy from assistive tech', () => {
    const { container } = render(
      <ExerciseDiagramView
        diagram={{ alt: 'A pull-up', shapes: [labelled[0]!] } as ExerciseDiagram}
        itemName="Pull-up"
        size="large"
        decorative
      />,
    )
    const svg = only(container, 'svg')
    expect(svg).toHaveAttribute('aria-hidden', 'true')
    expect(svg).not.toHaveAttribute('role')
    expect(svg).not.toHaveAttribute('aria-label')
    expect(screen.queryByRole('img')).toBeNull()
  })
})

describe('ExerciseDiagramView — each shape kind', () => {
  it('draws a line', () => {
    const svg = renderDiagram([{ kind: 'line', x1: 1, y1: 2, x2: 3, y2: 4 }])
    const el = only(svg, 'line')
    expect(el).toHaveAttribute('x1', '1')
    expect(el).toHaveAttribute('y1', '2')
    expect(el).toHaveAttribute('x2', '3')
    expect(el).toHaveAttribute('y2', '4')
    expect(el).not.toHaveAttribute('marker-end')
  })

  it('draws a circle', () => {
    const el = only(renderDiagram([{ kind: 'circle', cx: 40, cy: 30, r: 6 }]), 'circle')
    expect(el).toHaveAttribute('cx', '40')
    expect(el).toHaveAttribute('cy', '30')
    expect(el).toHaveAttribute('r', '6')
  })

  it('draws an ellipse', () => {
    const el = only(renderDiagram([{ kind: 'ellipse', cx: 50, cy: 60, rx: 20, ry: 8 }]), 'ellipse')
    expect(el).toHaveAttribute('cx', '50')
    expect(el).toHaveAttribute('cy', '60')
    expect(el).toHaveAttribute('rx', '20')
    expect(el).toHaveAttribute('ry', '8')
  })

  it('draws a rect', () => {
    const el = only(renderDiagram([{ kind: 'rect', x: 10, y: 20, width: 30, height: 5 }]), 'rect')
    expect(el).toHaveAttribute('x', '10')
    expect(el).toHaveAttribute('y', '20')
    expect(el).toHaveAttribute('width', '30')
    expect(el).toHaveAttribute('height', '5')
  })

  it('draws a polyline through its points in order', () => {
    const el = only(
      renderDiagram([
        {
          kind: 'polyline',
          points: [
            [38, 12],
            [36, 24.5],
            [44, 30],
          ],
        },
      ]),
      'polyline',
    )
    expect(el).toHaveAttribute('points', '38,12 36,24.5 44,30')
    expect(el).toHaveAttribute('fill', 'none')
  })

  it('draws an arrow as a line ending in an arrowhead marker', () => {
    const svg = renderDiagram([{ kind: 'arrow', x1: 80, y1: 70, x2: 80, y2: 40 }])
    const el = only(svg, 'line')
    expect(el).toHaveAttribute('x2', '80')
    expect(el).toHaveAttribute('y2', '40')
    const marker = only(svg, 'defs marker')
    const markerId = marker.getAttribute('id')!
    expect(el).toHaveAttribute('marker-end', `url(#${markerId})`)
    expect(only(marker, 'path')).toHaveAttribute('fill', 'currentColor')
  })

  it('draws a label as small text at its baseline start', () => {
    const svg = renderDiagram([{ kind: 'label', x: 4, y: 97, text: 'Chest to bar' }])
    const el = only(svg, 'text')
    expect(el).toHaveTextContent('Chest to bar')
    expect(el).toHaveAttribute('x', '4')
    expect(el).toHaveAttribute('y', '97')
    expect(el).toHaveAttribute('font-size', '7')
    expect(el).toHaveAttribute('fill', 'currentColor')
  })

  it('adds no marker when the diagram has no arrow', () => {
    const svg = renderDiagram([{ kind: 'line', x1: 0, y1: 0, x2: 10, y2: 10 }])
    expect(svg.querySelector('marker')).toBeNull()
    expect(svg.querySelector('defs')).toBeNull()
  })
})

describe('ExerciseDiagramView — emphasis', () => {
  it('draws an emphasised shape in the accent colour, slightly heavier', () => {
    const svg = renderDiagram([
      { kind: 'line', x1: 0, y1: 0, x2: 10, y2: 10, emphasis: true },
      { kind: 'circle', cx: 50, cy: 50, r: 5 },
    ])
    const lineEl = only(svg, 'line')
    expect(lineEl).toHaveClass(EMPHASIS_CLASS)
    expect(lineEl).toHaveAttribute('stroke-width', '3')
    expect(only(svg, 'circle')).not.toHaveAttribute('class')
  })

  it('gives an emphasised arrow an accent arrowhead of its own', () => {
    const svg = renderDiagram([
      { kind: 'arrow', x1: 0, y1: 50, x2: 40, y2: 50 },
      { kind: 'arrow', x1: 50, y1: 50, x2: 90, y2: 50, emphasis: true },
    ])
    const markers = svg.querySelectorAll('marker')
    expect(markers).toHaveLength(2)
    const [plain, accent] = svg.querySelectorAll('line')
    const plainMarker = svg.querySelector(
      plain!.getAttribute('marker-end')!.slice('url('.length, -1),
    )
    const accentMarker = svg.querySelector(
      accent!.getAttribute('marker-end')!.slice('url('.length, -1),
    )
    expect(plainMarker).not.toHaveClass(EMPHASIS_CLASS)
    expect(accentMarker).toHaveClass(EMPHASIS_CLASS)
  })
})

// Everything an element may carry. Model values only ever reach numeric
// geometry attributes and label text nodes.
const ALLOWED_ATTRIBUTES = new Set([
  'viewBox',
  'role',
  'aria-label',
  'class',
  'focusable',
  'x1',
  'y1',
  'x2',
  'y2',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'x',
  'y',
  'width',
  'height',
  'points',
  'stroke',
  'fill',
  'stroke-width',
  'stroke-linecap',
  'stroke-linejoin',
  'vector-effect',
  'marker-end',
  'font-size',
  'id',
  'markerWidth',
  'markerHeight',
  'markerUnits',
  'refX',
  'refY',
  'orient',
  'd',
])

describe('ExerciseDiagramView — safety', () => {
  it('renders a label holding markup as text, never as elements', () => {
    const svg = renderDiagram([{ kind: 'label', x: 1, y: 9, text: '<script>alert(1)</script>' }])
    expect(svg.querySelector('script')).toBeNull()
    expect(only(svg, 'text').textContent).toBe('<script>alert(1)</script>')
    expect(only(svg, 'text').children).toHaveLength(0)
  })

  it('carries only whitelisted attributes, even when a shape smuggles extra keys', () => {
    const smuggled = {
      style: 'fill:red',
      href: 'javascript:alert(1)',
      onClick: 'alert(1)',
      onclick: 'alert(1)',
      id: 'evil',
      className: 'evil',
      dangerouslySetInnerHTML: { __html: '<script>alert(1)</script>' },
    }
    const shapes = [
      { kind: 'line', x1: 1, y1: 1, x2: 2, y2: 2 },
      { kind: 'circle', cx: 5, cy: 5, r: 2, emphasis: true },
      { kind: 'ellipse', cx: 5, cy: 5, rx: 2, ry: 3 },
      { kind: 'rect', x: 5, y: 5, width: 2, height: 3 },
      {
        kind: 'polyline',
        points: [
          [1, 1],
          [2, 2],
        ],
      },
      { kind: 'arrow', x1: 1, y1: 1, x2: 9, y2: 9, emphasis: true },
      { kind: 'label', x: 1, y: 9, text: 'Hips up' },
    ].map((shape) => ({ ...shape, ...smuggled })) as unknown as DiagramShape[]
    const svg = renderDiagram(shapes)

    const elements = [svg, ...svg.querySelectorAll('*')]
    for (const el of elements) {
      for (const name of el.getAttributeNames()) {
        expect(ALLOWED_ATTRIBUTES, `<${el.tagName}> carries "${name}"`).toContain(name)
      }
    }
    expect(svg.querySelector('script')).toBeNull()
    expect(svg.querySelector('#evil')).toBeNull()
    expect(svg.querySelector('.evil')).toBeNull()
    expect(svg.innerHTML).not.toContain('javascript:')
  })

  it('gives two diagrams on one page distinct, selector-safe marker ids', () => {
    const diagram: ExerciseDiagram = {
      shapes: [{ kind: 'arrow', x1: 0, y1: 0, x2: 9, y2: 9 }],
    }
    const { container } = render(
      <>
        <ExerciseDiagramView diagram={diagram} itemName="A" size="thumbnail" />
        <ExerciseDiagramView diagram={diagram} itemName="B" size="thumbnail" />
      </>,
    )
    const ids = [...container.querySelectorAll('marker')].map((m) => m.id)
    expect(ids).toHaveLength(2)
    expect(new Set(ids).size).toBe(2)
    for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9_-]+$/)
  })
})

describe('ExerciseDiagramView — samples', () => {
  it.each(Object.entries(SAMPLE_DIAGRAMS))('renders the %s sample in full', (name, diagram) => {
    render(<ExerciseDiagramView diagram={diagram} itemName={name} size="large" />)
    const svg = screen.getByRole('img', { name: diagram.alt })
    const drawn = svg.querySelectorAll('line, circle, ellipse, rect, polyline, text')
    expect(drawn).toHaveLength(diagram.shapes.length)
  })
})
