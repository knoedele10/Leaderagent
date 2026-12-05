import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState,
  type ReactElement, type ReactNode,
} from 'react'

/* ---------------- Toast ---------------- */

type Tone = 'info' | 'success' | 'error'

interface ToastItem {
  id: number
  message: string
  tone: Tone
}

interface ToastApi {
  push: (message: string, tone?: Tone) => void
}

const ToastContext = createContext<ToastApi>({ push: () => undefined })

export function ToastProvider({ children }: { children: ReactNode }): ReactElement {
  const [items, setItems] = useState<ToastItem[]>([])
  const nextId = useRef(1)

  const push = useCallback((message: string, tone: Tone = 'info') => {
    const id = nextId.current++
    setItems((current) => [...current, { id, message, tone }])
    window.setTimeout(() => {
      setItems((current) => current.filter((item) => item.id !== id))
    }, 3200)
  }, [])

  const api = useMemo<ToastApi>(() => ({ push }), [push])

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div className="toast-host" role="status" aria-live="polite">
        {items.map((item) => (
          <div key={item.id} className="toast" data-tone={item.tone}>{item.message}</div>
        ))}
      </div>
    </ToastContext.Provider>
  )
}

export function useToast(): ToastApi {
  return useContext(ToastContext)
}

/* ---------------- Modal ---------------- */

interface ModalProps {
  open: boolean
  title: string
  hint?: string
  wide?: boolean
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
}

export function Modal({ open, title, hint, wide, onClose, children, footer }: ModalProps): ReactElement {
  const ref = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    if (open && !dialog.open) dialog.showModal()
    if (!open && dialog.open) dialog.close()
  }, [open])

  return (
    <dialog ref={ref} className={wide ? 'modal wide' : 'modal'} onCancel={(event) => { event.preventDefault(); onClose() }}>
      <div className="modal-head">
        <h2>{title}</h2>
        <button type="button" className="icon-btn" aria-label="关闭" onClick={onClose}>✕</button>
      </div>
      {hint ? <p className="modal-hint">{hint}</p> : null}
      {children}
      {footer ? <div className="modal-actions">{footer}</div> : null}
    </dialog>
  )
}

/* ---------------- 四态面板 ---------------- */

interface AsyncSectionProps {
  phase: 'loading' | 'empty' | 'error' | 'normal'
  empty?: { title: string; detail?: string; action?: ReactNode }
  error?: { message: string; retry?: () => void }
  children: ReactNode
}

export function AsyncSection({ phase, empty, error, children }: AsyncSectionProps): ReactElement {
  if (phase === 'loading') {
    return (
      <div className="skel-stack" aria-busy="true" aria-live="polite">
        <div className="skel" style={{ width: '38%' }} />
        <div className="skel" style={{ width: '92%' }} />
        <div className="skel" style={{ width: '74%' }} />
      </div>
    )
  }
  if (phase === 'error') {
    return (
      <div className="empty-state">
        <span className="ic" aria-hidden="true">!</span>
        <b>暂时加载不了</b>
        <p>{error?.message ?? '请稍后重试。'}</p>
        {error?.retry ? <button type="button" className="btn sec" onClick={error.retry}>重试</button> : null}
      </div>
    )
  }
  if (phase === 'empty') {
    return (
      <div className="empty-state">
        <span className="ic" aria-hidden="true">◌</span>
        <b>{empty?.title ?? '暂无内容'}</b>
        {empty?.detail ? <p>{empty.detail}</p> : null}
        {empty?.action}
      </div>
    )
  }
  return <>{children}</>
}
