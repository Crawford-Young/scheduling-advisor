/** A phone that never asked for its permission, with nothing set. */
const nothing = () => Promise.resolve()
const none = () => Promise.resolve([])
const unasked = () => Promise.resolve({ granted: false, canAskAgain: true })

module.exports = {
  AndroidImportance: { HIGH: 6 },
  IosAuthorizationStatus: { PROVISIONAL: 3 },
  SchedulableTriggerInputTypes: { DATE: 'date' },
  setNotificationHandler: () => undefined,
  getPermissionsAsync: unasked,
  requestPermissionsAsync: unasked,
  setNotificationChannelAsync: nothing,
  getAllScheduledNotificationsAsync: none,
  scheduleNotificationAsync: nothing,
  cancelScheduledNotificationAsync: nothing,
  getPresentedNotificationsAsync: none,
  dismissNotificationAsync: nothing,
  getLastNotificationResponse: () => null,
  clearLastNotificationResponse: () => undefined,
  addNotificationResponseReceivedListener: () => ({ remove: () => undefined }),
}
