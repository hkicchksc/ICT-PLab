import { createRoot } from 'react-dom/client'
import { ControllerApp } from './controller/ControllerApp'
import { LogsApp } from './logs/LogsApp'
import { OutputApp } from './output/OutputApp'
import './styles.css'

const root = document.getElementById('root')
if (!root) throw new Error('Missing root')

const path = window.location.pathname.replace(/\/+$/, '') || '/'
const outputMatch = path.match(/^\/out\/([^/]+)$/)
const outputId = outputMatch ? decodeURIComponent(outputMatch[1]) : null
const page = outputId ? <OutputApp outputId={outputId} /> : path === '/logs' ? <LogsApp /> : <ControllerApp />

createRoot(root).render(page)
