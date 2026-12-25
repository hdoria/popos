import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import type { ReactNode } from 'react'
import { App } from './App'
import { ServerBar } from './components/Servers'
import { WaitingForServer } from './components/WaitingForServer'
import { start, useStore } from './store'
import { paintOmarchyEarly } from './omarchy'
import { paintBrandEarly } from './brand'
import { tellCaughtError } from './caught-error'
import { askLostStylesAgain } from './lost-styles'
import { closeWithAccess } from './signed-out'
import '@fontsource-variable/inter/opsz.css'
import '@fontsource-variable/nunito/wght.css' // the first run's headings
import '@fontsource-variable/bricolage-grotesque/opsz.css' // the Loja's cover titles
import './styles.css'
import './skins.css'
import './desktop.css'
import './rail.css'
import './docs.css'
import './leve.css'
import './leve-team.css'
import './leve-team-home.css'
import './leve-team-org.css'
import './leve-team-people.css'
import './leve-team-shared.css'
import './store.css'
import './completo.css'

askLostStylesAgain()
paintBrandEarly()
paintOmarchyEarly()
void start()

// Switching the language draws everything again, in the new one.
function Root(): ReactNode {
  const language = useStore((s) => s.settings.language)
  return (
    <>
      <App key={language} />
      <ServerBar key={`bar-${language}`} />
      <WaitingForServer />
    </>
  )
}

const root = createRoot(document.getElementById('root')!, { onCaughtError: tellCaughtError })
closeWithAccess(root)
root.render(
  <StrictMode>
    <Root />
  </StrictMode>
)
