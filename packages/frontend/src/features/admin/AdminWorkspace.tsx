import { useState, type ReactElement } from 'react'
import { CardsPanel } from './CardsPanel'
import { LibraryPanel } from './LibraryPanel'
import { MaterialsPanel } from './MaterialsPanel'
import { ModelsPanel } from './ModelsPanel'
import { UsersPanel } from './UsersPanel'

interface AdminWorkspaceProps {
  onExpire: (message?: string) => void
}

type Tab = 'users' | 'materials' | 'models' | 'cards' | 'library'

const TABS: readonly { id: Tab; label: string }[] = [
  { id: 'users', label: '账号与角色' },
  { id: 'materials', label: '素材投递' },
  { id: 'models', label: '模型与密钥' },
  { id: 'cards', label: '知识卡片' },
  { id: 'library', label: '知识库目录' },
]

const TAB_HINT: Record<Tab, string> = {
  users: '开号、改角色、启停、重置密码与删除账号。',
  materials: '批量投入制度、纪要与脱敏聊天记录，并跟踪处理状态。',
  models: '配置服务商、模型 ID 与 API 密钥，可先测试连接再保存。',
  cards: '查看已确认的制度、案例、判断与方法卡片。',
  library: '查看正式知识库的资料版本与业务场景。',
}

export function AdminWorkspace({ onExpire }: AdminWorkspaceProps): ReactElement {
  const [tab, setTab] = useState<Tab>('users')

  return (
    <div className="canvas" style={{ gridColumn: '1 / -1' }}>
      <div className="page-head">
        <div>
          <p className="eyebrow">管理</p>
          <h2>账号、素材与知识</h2>
          <p className="hint" style={{ marginTop: 6 }}>{TAB_HINT[tab]}</p>
        </div>
        <div className="seg" role="tablist" aria-label="管理分类">
          {TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              onClick={() => setTab(item.id)}
            >{item.label}</button>
          ))}
        </div>
      </div>
      <div className="page-body">
        {tab === 'users' ? <UsersPanel onExpire={onExpire} /> : null}
        {tab === 'materials' ? <MaterialsPanel onExpire={onExpire} /> : null}
        {tab === 'models' ? <ModelsPanel onExpire={onExpire} /> : null}
        {tab === 'cards' ? <CardsPanel onExpire={onExpire} /> : null}
        {tab === 'library' ? <LibraryPanel onExpire={onExpire} /> : null}
      </div>
    </div>
  )
}
