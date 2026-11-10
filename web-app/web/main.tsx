import { createRoot } from 'react-dom/client'
import { ControllerApp } from './controller/ControllerApp'
import { OutputApp } from './output/OutputApp'
import './styles.css'

const root = document.getElementById('root')
if (!root) throw new Error('Missing root')

const outputMatch = window.location.pathname.match(/^\/out\/([^/]+)\/?$/)
const outputId = outputMatch ? decodeURIComponent(outputMatch[1]) : null

createRoot(root).render(outputId ? <OutputApp outputId={outputId} /> : <ControllerApp />)
