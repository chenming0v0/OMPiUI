import { layoutStore } from '../../store/layoutStore'
import { paneLayoutStore } from '../../store/paneLayoutStore'

export function openSubagentPanel(sessionId: string) {
  const pane = paneLayoutStore.allLeaves().find(leaf => leaf.sessionId === sessionId)
  if (pane) paneLayoutStore.focusPane(pane.id)
  layoutStore.addSubagentsTab('right')
}
