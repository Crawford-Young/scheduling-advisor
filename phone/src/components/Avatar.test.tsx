import { fireEvent, render, screen } from '@testing-library/react-native'

import { Avatar } from './Avatar'

const HIDDEN = { includeHiddenElements: true }
const person = (image: string | null, name: string | null = 'Bo Lake') => ({
  name,
  username: null,
  image,
})
const picture = () => screen.queryByTestId('avatar-picture', HIDDEN)

it('shows the picture, and the initials when it does not load', async () => {
  await render(<Avatar person={person('https://pictures.example/bo.png')} />)
  expect(picture()).toHaveProp('source', { uri: 'https://pictures.example/bo.png' })
  await fireEvent(picture()!, 'error')
  expect(picture()).toBeNull()
  expect(screen.getByText('BL', HIDDEN)).toBeOnTheScreen()
  // Another picture is another try.
  await screen.rerender(<Avatar person={person('https://pictures.example/bo-2.png')} />)
  expect(picture()).not.toBeNull()
})

it.each([null, '', 'http://pictures.example/bo.png', 'file:///bo.png', 'data:image/png;base64,AA'])(
  'loads nothing from %j',
  async (image) => {
    await render(<Avatar person={person(image)} />)
    expect(picture()).toBeNull()
    expect(screen.getByText('BL', HIDDEN)).toBeOnTheScreen()
  },
)

it('has a shape for someone without a name, and says nothing aloud', async () => {
  await render(<Avatar person={person(null, null)} />)
  expect(screen.getByTestId('avatar-nobody', HIDDEN)).toBeOnTheScreen()
  expect(screen.queryByTestId('avatar-nobody')).toBeNull()
})
