import { createContext, useContext, useState, type ReactNode } from 'react'

type Panel = 'chat' | 'assistant' | null | { path: string; id: string; host: string }
const Dock = createContext<{ panel: Panel; show: (panel: Panel) => void } | null>(null)

export function NoteDock({ children }: { children: ReactNode }) {
  const [panel, show] = useState<Panel>(null)
  return <Dock.Provider value={{ panel, show }}>{children}</Dock.Provider>
}

export function useNoteDock() {
  return useContext(Dock)
}
