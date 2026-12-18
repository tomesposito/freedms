// Shared controls needed on every signed-in screen, including offline capture.
export { mountCommandBar, commandBarHtml } from './command-bar';
export { mountAssistant, resetAssistant } from './assistant';
export { clearDrafts, paintQuickEntryConnection } from './quick-entry';
// New leads must work even if the lead board has never been visited.
export { newLeadRoute } from './lead-entry';
