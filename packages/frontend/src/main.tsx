import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles/workbench.css'
import './styles/auth.css'
import { App } from './app/App'

const host = document.getElementById('root')
if (!host) throw new Error('缺少 #root 挂载点')

createRoot(host).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
