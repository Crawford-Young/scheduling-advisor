import { Linking } from 'react-native'
import { WEBSITE_URL } from '@/config'

/** Outside the app. A phone that can't open it stays where it is. */
export const openOutside = (url: string): void => void Linking.openURL(url).catch(() => undefined)

/** Only the site's own address: nothing a card says leads anywhere. */
export const openWebsite = (): void => openOutside(WEBSITE_URL)
