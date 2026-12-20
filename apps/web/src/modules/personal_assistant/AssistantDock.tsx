import { createContext, useContext, useState, useRef, type ReactNode } from 'react'

// The Shell keeps one account composer alive across both presentations, including
// pending request ids, uploads and unsent text. Only its DOM destination moves.
const Dock = createContext({
  requested: { current: null as { userId: string; sessionId: string } | null },
  host: null as HTMLDivElement | null,
  mount: (_host: HTMLDivElement | null) => {},
  unread: false,
  setUnread: (_value: boolean) => {},
})
export const useAssistantDock = () => useContext(Dock)

export function AssistantDock({ children }: { children: ReactNode }) {
  const requested = useRef<{ userId: string; sessionId: string } | null>(null)
  const [host, mount] = useState<HTMLDivElement | null>(null)
  const [unread, setUnread] = useState(false)
  return <Dock.Provider value={{ requested, host, mount, unread, setUnread }}>{children}</Dock.Provider>
}
