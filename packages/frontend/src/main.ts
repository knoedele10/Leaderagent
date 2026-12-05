import { mountEmployeeWorkbench } from './features/auth/employee-entry.js'
import { bindPanelResize } from './features/chat/panel-resize.js'

export * from './api/client.js'
export * from './components/index.js'
export * from './features/auth/index.js'
export * from './features/chat/index.js'
export * from './features/interview/index.js'
export * from './features/review/index.js'
export * from './features/admin/index.js'

if (typeof document !== 'undefined') {
  const workbench = document.querySelector<HTMLElement>('[data-screen="员工对话工作台"]')
  if (workbench) {
    bindPanelResize(workbench)
    mountEmployeeWorkbench(workbench)
  }
}
