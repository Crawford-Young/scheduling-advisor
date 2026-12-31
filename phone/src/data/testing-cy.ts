/** For tests only: stand-ins for the chats with Cy. */
import type { CySource } from './cy-source'

const offline = (): Promise<{ readonly ok: false; readonly error: { kind: 'offline' } }> =>
  Promise.resolve({ ok: false, error: { kind: 'offline' } })

/** For a source whose screens never ask for Cy. */
export const noCy: CySource = {
  getChats: offline,
  createChat: offline,
  getChat: offline,
  sendMessage: offline,
  confirmCard: offline,
  declineCard: offline,
}
