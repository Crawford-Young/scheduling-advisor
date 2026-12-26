import { render, screen } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { INTRO_STORAGE_KEY } from '@/lib/intro-preference'
import { ProfileSection } from './profile-section'

const DRAFT = {
  name: 'Crawford Young',
  bio: 'Hello',
  username: 'cy',
  birthYear: '',
  massUnit: 'kg',
  distanceUnit: 'km',
} as const

type Props = React.ComponentProps<typeof ProfileSection>

function renderSection(props: Partial<Props> = {}): ReturnType<typeof render> & {
  onChange: ReturnType<typeof vi.fn>
} {
  const onChange = vi.fn()
  const utils = render(
    <main>
      <ProfileSection draft={DRAFT} onChange={onChange} savedUsername="cy" {...props} />
    </main>,
  )
  return { ...utils, onChange }
}

describe('ProfileSection', () => {
  it('is a flat section titled Profile, anchored at #profile', () => {
    renderSection()
    const section = document.getElementById('profile')
    expect(section?.tagName).toBe('SECTION')
    expect(screen.getByRole('region', { name: 'Profile' })).toBe(section)
  })

  it('reports each field edit as a new draft', async () => {
    const { onChange } = renderSection()
    await userEvent.type(screen.getByLabelText('Name'), '!')
    expect(onChange).toHaveBeenLastCalledWith({ ...DRAFT, name: 'Crawford Young!' })
    await userEvent.type(screen.getByLabelText('Bio'), '!')
    expect(onChange).toHaveBeenLastCalledWith({ ...DRAFT, bio: 'Hello!' })
    await userEvent.type(screen.getByLabelText('Username'), 'X')
    expect(onChange).toHaveBeenLastCalledWith({ ...DRAFT, username: 'cyx' })
  })

  it('describes the username field by its help line', () => {
    renderSection()
    expect(screen.getByLabelText('Username')).toHaveAccessibleDescription(
      'Friends find you by username. 3–20 characters, lowercase letters, numbers, underscores.',
    )
  })

  it('adds the save error to the username description and marks it invalid', () => {
    render(
      <>
        <ProfileSection
          draft={DRAFT}
          onChange={vi.fn()}
          savedUsername="cy"
          usernameErrorId="username-error"
        />
        <p id="username-error">Taken.</p>
      </>,
    )
    const input = screen.getByLabelText('Username')
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(input).toHaveAccessibleDescription(expect.stringMatching(/underscores\. Taken\.$/))
  })

  // Phone height budget: the count and the link ride their field's label line
  // instead of taking lines of their own.
  it('shows the bio count on the Bio label line', () => {
    renderSection()
    const label = screen.getByText('Bio', { selector: 'label' })
    expect(label.parentElement).toHaveTextContent(/^Bio5\/280$/)
  })

  it('puts the public profile link on the Username label line', () => {
    renderSection()
    const label = screen.getByText('Username', { selector: 'label' })
    expect(label.parentElement).toContainElement(
      screen.getByRole('link', { name: 'View public profile' }),
    )
  })

  describe('public profile link', () => {
    it('links /u/<saved username>, even while the draft differs', () => {
      renderSection({ draft: { ...DRAFT, username: 'cy_new' } })
      expect(screen.getByRole('link', { name: 'View public profile' })).toHaveAttribute(
        'href',
        '/u/cy',
      )
    })

    it('uses the accessible text-link treatment and a 44px-tall target', () => {
      renderSection()
      expect(screen.getByRole('link', { name: 'View public profile' })).toHaveClass(
        'text-foreground',
        'underline',
        'min-h-11',
      )
    })

    it('says how to get a profile page when no username is saved', () => {
      renderSection({ savedUsername: '' })
      expect(screen.queryByRole('link')).toBeNull()
      expect(screen.getByText('Set a username to get your profile page.')).toBeInTheDocument()
    })
  })

  // cybond-specs#39: display units for goal measures; storage stays canonical.
  describe('Units', () => {
    beforeAll(() => {
      Element.prototype.hasPointerCapture = vi.fn(() => false)
      Element.prototype.setPointerCapture = vi.fn()
      Element.prototype.releasePointerCapture = vi.fn()
      Element.prototype.scrollIntoView = vi.fn()
    })

    it('shows the saved weight and distance units', () => {
      renderSection({ draft: { ...DRAFT, massUnit: 'lb', distanceUnit: 'mi' } })
      expect(screen.getByRole('combobox', { name: 'Weight unit' })).toHaveTextContent('Pounds (lb)')
      expect(screen.getByRole('combobox', { name: 'Distance unit' })).toHaveTextContent(
        'Miles (mi)',
      )
    })

    it('reports a picked unit as a new draft', async () => {
      const user = userEvent.setup()
      const { onChange } = renderSection()
      await user.click(screen.getByRole('combobox', { name: 'Weight unit' }))
      await user.click(await screen.findByRole('option', { name: 'Pounds (lb)' }))
      expect(onChange).toHaveBeenLastCalledWith({ ...DRAFT, massUnit: 'lb' })
      await user.click(screen.getByRole('combobox', { name: 'Distance unit' }))
      await user.click(await screen.findByRole('option', { name: 'Miles (mi)' }))
      expect(onChange).toHaveBeenLastCalledWith({ ...DRAFT, distanceUnit: 'mi' })
    })
  })

  // cybond-specs#34: optional, private, and only for the life-in-weeks view.
  describe('Birth year', () => {
    const EXPLANATION =
      'Used only to draw your life-in-weeks view. Private; never shared with friends or Cy.'

    it('is an optional numeric field explained by its one line', () => {
      renderSection()
      const input = screen.getByLabelText('Birth year')
      expect(input).toHaveValue('')
      expect(input).toHaveAttribute('inputmode', 'numeric')
      expect(input).not.toBeRequired()
      expect(input).toHaveAccessibleDescription(EXPLANATION)
    })

    it('reports typed digits as a new draft and drops anything else', async () => {
      const { onChange } = renderSection()
      await userEvent.type(screen.getByLabelText('Birth year'), '1')
      expect(onChange).toHaveBeenLastCalledWith({ ...DRAFT, birthYear: '1' })
      onChange.mockClear()
      await userEvent.type(screen.getByLabelText('Birth year'), 'x')
      expect(onChange).toHaveBeenLastCalledWith({ ...DRAFT, birthYear: '' })
    })

    it('keeps at most four digits', async () => {
      const { onChange } = renderSection({ draft: { ...DRAFT, birthYear: '1990' } })
      await userEvent.type(screen.getByLabelText('Birth year'), '5')
      expect(onChange).toHaveBeenLastCalledWith({ ...DRAFT, birthYear: '1990' })
    })

    it('offers no Clear while empty', () => {
      renderSection()
      expect(screen.queryByRole('button', { name: /clear/i })).toBeNull()
    })

    it('Clear empties the draft and hands focus to the field', async () => {
      const onChange = vi.fn()
      const { rerender } = render(
        <ProfileSection
          draft={{ ...DRAFT, birthYear: '1990' }}
          onChange={onChange}
          savedUsername="cy"
        />,
      )
      await userEvent.click(screen.getByRole('button', { name: 'Clear birth year' }))
      expect(onChange).toHaveBeenLastCalledWith({ ...DRAFT, birthYear: '' })
      rerender(<ProfileSection draft={DRAFT} onChange={onChange} savedUsername="cy" />)
      expect(screen.queryByRole('button', { name: 'Clear birth year' })).toBeNull()
      expect(screen.getByLabelText('Birth year')).toHaveFocus()
    })

    it('gives Clear a 44px-tall target', () => {
      renderSection({ draft: { ...DRAFT, birthYear: '1990' } })
      expect(screen.getByRole('button', { name: 'Clear birth year' })).toHaveClass('min-h-11')
    })

    it('adds the save error to its description and marks it invalid', () => {
      render(
        <>
          <ProfileSection
            draft={{ ...DRAFT, birthYear: '1800' }}
            onChange={vi.fn()}
            savedUsername="cy"
            birthYearErrorId="birth-year-error"
          />
          <p id="birth-year-error">Enter a year from 1906 to 2013.</p>
        </>,
      )
      const input = screen.getByLabelText('Birth year')
      expect(input).toHaveAttribute('aria-invalid', 'true')
      expect(input).toHaveAccessibleDescription(`${EXPLANATION} Enter a year from 1906 to 2013.`)
    })

    it('comes after the username and before the intro row', () => {
      renderSection()
      const input = screen.getByLabelText('Birth year')
      const follows = (a: Node, b: Node): boolean =>
        (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
      expect(follows(screen.getByLabelText('Username'), input)).toBe(true)
      expect(follows(input, screen.getByRole('switch', { name: 'Show intro animation' }))).toBe(
        true,
      )
    })
  })

  // #128: a browser-local choice, one Row at the end of Profile.
  // localStorage, so it applies at once with no Save.
  describe('Show intro animation', () => {
    const SWITCH_NAME = 'Show intro animation'

    function introSwitch(): HTMLElement {
      return screen.getByRole('switch', { name: SWITCH_NAME })
    }

    beforeEach(() => localStorage.clear())
    afterEach(() => {
      vi.restoreAllMocks()
      localStorage.clear()
    })

    it('is off once the intro has played', () => {
      localStorage.setItem(INTRO_STORAGE_KEY, 'off')
      renderSection()
      expect(introSwitch()).toHaveAttribute('aria-checked', 'false')
    })

    it('is on while the intro is still due to play', () => {
      renderSection()
      expect(introSwitch()).toHaveAttribute('aria-checked', 'true')
    })

    it('turning it on saves the choice at once, with no draft change', async () => {
      localStorage.setItem(INTRO_STORAGE_KEY, 'off')
      const { onChange } = renderSection()
      await userEvent.click(introSwitch())
      expect(localStorage.getItem(INTRO_STORAGE_KEY)).toBe('on')
      expect(introSwitch()).toHaveAttribute('aria-checked', 'true')
      expect(onChange).not.toHaveBeenCalled()
    })

    it('turning it off saves that too', async () => {
      localStorage.setItem(INTRO_STORAGE_KEY, 'on')
      renderSection()
      await userEvent.click(introSwitch())
      expect(localStorage.getItem(INTRO_STORAGE_KEY)).toBe('off')
    })

    it('explains in one short line that it plays once', () => {
      renderSection()
      expect(introSwitch()).toHaveAccessibleDescription('Plays once on your next visit.')
    })

    it('is the last row of Profile, with no heading of its own', () => {
      renderSection()
      expect(screen.getAllByRole('heading')).toHaveLength(1)
      const link = screen.getByRole('link', { name: 'View public profile' })
      expect(link.compareDocumentPosition(introSwitch()) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      )
    })

    it('is disabled, with the reason, when the browser blocks storage', () => {
      vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
        throw new Error('SecurityError')
      })
      renderSection()
      expect(introSwitch()).toBeDisabled()
      expect(introSwitch()).toHaveAccessibleDescription(/browser is blocking site storage/i)
    })

    it('says so, and keeps the old state, when the browser refuses the write', async () => {
      vi.spyOn(window, 'localStorage', 'get').mockReturnValue({
        getItem: () => 'off',
        setItem: () => {
          throw new Error('QuotaExceededError')
        },
      } as unknown as Storage)
      renderSection()
      await userEvent.click(introSwitch())
      expect(screen.getByRole('alert')).toHaveTextContent(/could not save/i)
      expect(introSwitch()).toHaveAttribute('aria-checked', 'false')
    })
  })

  it('has no axe violations', async () => {
    const { container } = renderSection()
    expect(await axe(container)).toHaveNoViolations()
  })

  it('has no axe violations with a birth year and its Clear', async () => {
    const { container } = renderSection({ draft: { ...DRAFT, birthYear: '1990' } })
    expect(await axe(container)).toHaveNoViolations()
  })
})

describe('ProfileSection before the page is running', () => {
  const filled = { ...DRAFT, birthYear: '1990' }

  it('holds Clear birth year', () => {
    const container = document.createElement('div')
    container.innerHTML = renderToString(
      <ProfileSection draft={filled} onChange={vi.fn()} savedUsername="cy" />,
    )

    expect(container.querySelector('button[aria-label="Clear birth year"]')).toHaveAttribute(
      'aria-disabled',
      'true',
    )
  })

  it('releases it once running', () => {
    renderSection({ draft: filled })

    expect(screen.getByRole('button', { name: 'Clear birth year' })).not.toHaveAttribute(
      'aria-disabled',
    )
  })
})
