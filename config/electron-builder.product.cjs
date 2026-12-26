// The desktop packages' names, under package.json's "build" (its "extends").
//
// What people read comes from config/product.json and may change. What the system tells the app apart by comes from
// config/identity.json and stays: the app id, productName (the app's folder, its data and its keychain service), the
// executable, the packages' names and the link scheme. So a renamed build installs over the same app and keeps its
// servers, and no build ever lands on an installed Tucano (docs/branding.md).
const identity = require('./identity.json')
const product = require('./product.json')

const name = product.displayName
const summary = `${name}: your team of AI agents, on your company's server`
const homepage = 'https://github.com/hdoria/popos'

module.exports = {
  appId: identity.appId,
  productName: identity.name,
  // package.json's own name stays Tucano's, for the merges from it. Without this the Linux package, the Windows
  // folder and the updates' cache would take that name, and installing PopOS would replace a Tucano.
  extraMetadata: { name: identity.executable, productName: identity.name, desktopName: `${identity.executable}.desktop`, description: summary, homepage },
  // No update channel yet. The app looks for updates only at TUCANO_UPDATE_URL (src/main/updates.ts), and this
  // address, which can't exist, only gives the updater the file it reads its cache's name from.
  publish: [{ provider: 'generic', url: 'https://updates.invalid' }],
  protocols: [{ name, schemes: [identity.scheme] }],
  mac: {
    extendInfo: {
      CFBundleDisplayName: name,
      NSAppleEventsUsageDescription: `${name} opens the Terminal for you when you ask it to.`,
      NSCameraUsageDescription: `${name} shows you to the people in a call, and before it to yourself, only while your camera is on there.`,
      NSMicrophoneUsageDescription: `${name} listens while you dictate, from your click on the microphone until the next one, and while you are in a call.`
    }
  },
  win: { artifactName: `${identity.executable}-win-\${arch}.\${ext}` },
  nsis: { shortcutName: identity.name },
  linux: {
    executableName: identity.executable,
    artifactName: `${identity.executable}-linux-\${arch}.\${ext}`,
    maintainer: `${name} <hdoria@users.noreply.github.com>`,
    synopsis: "Your team of AI agents, on your company's server",
    description: `The desktop app of ${name}. It connects to your company's ${name} server, where you talk to people and AI agents in channels.`,
    desktop: { entry: { Name: name } }
  }
}
