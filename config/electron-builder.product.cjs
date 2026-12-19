// The names a packaged app shows, from config/product.json, under package.json's "build" (its
// "extends"). Only what people read comes from here. The package's identity stays in package.json:
// productName (the app's folder, its data and keychain service), appId, the executable, the
// artifacts' names, the link scheme and the update channel, so a renamed build installs over the
// same app and keeps its data, sessions and paired devices.
const product = require('./product.json')

const name = product.displayName

module.exports = {
  mac: {
    extendInfo: {
      CFBundleDisplayName: name,
      NSAppleEventsUsageDescription: `${name} opens the Terminal for you when you ask it to.`,
      NSMicrophoneUsageDescription: `${name} listens only while you dictate, from your click on the microphone until the next one, to turn what you say into text on this computer.`
    }
  },
  linux: {
    desktop: { entry: { Name: name } }
  }
}
