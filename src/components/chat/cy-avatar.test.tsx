import { render } from '@testing-library/react'
import { axe } from 'jest-axe'
import { describe, expect, it } from 'vitest'
import { CyAvatar } from '@/components/chat/cy-avatar'

const AVATAR_SRC = '/cy-avatar.png'

function renderAvatar(props: React.ComponentProps<typeof CyAvatar>): {
  frame: HTMLElement
  image: HTMLImageElement
} {
  const { container } = render(<CyAvatar {...props} />)
  const frame = container.firstElementChild as HTMLElement
  return { frame, image: frame.querySelector('img') as HTMLImageElement }
}

function classes(element: Element): string[] {
  return (element.getAttribute('class') ?? '').split(/\s+/)
}

describe('CyAvatar', () => {
  it('is decorative: hidden from assistive tech, with an empty alt', () => {
    const { frame, image } = renderAvatar({ size: 'sm' })
    expect(frame).toHaveAttribute('aria-hidden', 'true')
    expect(image).toHaveAttribute('alt', '')
  })

  it('shows the Cy companion image', () => {
    const { image } = renderAvatar({ size: 'md' })
    expect(decodeURIComponent(image.getAttribute('src') ?? '')).toContain(AVATAR_SRC)
  })

  it('never takes a pointer event or a text selection, so a parent button gets every press', () => {
    const { frame, image } = renderAvatar({ size: 'fab' })
    // The frame too: elementFromPoint over the fab must be the button itself.
    expect(classes(frame)).toEqual(expect.arrayContaining(['pointer-events-none', 'select-none']))
    expect(classes(image)).toEqual(
      expect.arrayContaining([
        'object-contain',
        'translate-y-0.5',
        'pointer-events-none',
        'select-none',
      ]),
    )
  })

  it.each([
    ['sm', 'size-6'],
    ['md', 'size-12'],
  ] as const)('frames the %s size in a %s emerald-ringed circle on the surface', (size, box) => {
    const { frame } = renderAvatar({ size })
    expect(classes(frame)).toEqual(
      expect.arrayContaining([
        box,
        'shrink-0',
        'rounded-full',
        'border',
        'border-accent',
        'bg-surface',
      ]),
    )
  })

  it('fills the fab, whose own button is the ringed frame', () => {
    const { frame } = renderAvatar({ size: 'fab' })
    expect(classes(frame)).toEqual(expect.arrayContaining(['size-full', 'rounded-full']))
    expect(classes(frame)).not.toContain('border')
    expect(classes(frame)).not.toContain('bg-surface')
  })

  it('lets the caller resize and place it', () => {
    const { frame } = renderAvatar({ size: 'sm', className: 'size-7 mt-0.5' })
    expect(classes(frame)).toEqual(expect.arrayContaining(['size-7', 'mt-0.5']))
    expect(classes(frame)).not.toContain('size-6')
  })

  it('has no axe violations', async () => {
    const { container } = render(<CyAvatar size="md" />)
    expect(await axe(container)).toHaveNoViolations()
  })
})
