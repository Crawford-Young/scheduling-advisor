const { getDefaultConfig } = require('expo/metro-config')
const { withNativeWind } = require('nativewind/metro')

module.exports = withNativeWind(getDefaultConfig(__dirname), {
  input: './global.css',
  // NativeWind's own rem is 14 on a phone; 16 gives the web's sizes and keeps spacing on 4 pt.
  inlineRem: 16,
})
