import { createRoot } from 'react-dom/client'
import { ControllerApp } from './controller/ControllerApp'
import { LogsApp } from './logs/LogsApp'
import { OutputApp } from './output/OutputApp'
import { ReadmeApp } from './readme/ReadmeApp'
import './styles.css'

const root = document.getElementById('root')
if (!root) throw new Error('Missing root')

const path = window.location.pathname.replace(/\/+$/, '') || '/'
const mapPage = path === '/map' || path.startsWith('/map/')
const outputMatch = mapPage ? null : path.match(/^\/out\/([^/]+)$/)
const outputId = outputMatch ? decodeURIComponent(outputMatch[1]) : null
const outputProject = new URLSearchParams(window.location.search).get('project')
const page = outputId
  ? <OutputApp outputId={outputId} projectId={outputProject} />
  : path === '/logs'
    ? <LogsApp />
    : path === '/readme'
      ? <ReadmeApp />
      : <ControllerApp />

if (!mapPage) createRoot(root).render(page)
