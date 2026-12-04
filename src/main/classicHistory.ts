import { app } from 'electron'
import { createDeskHistory, type DeskHistory } from './classicHistoryStore'

export { createDeskHistory, DeskHistoryError, redactDeskHistoryText } from './classicHistoryStore'
export type { DeskHistory, DeskSessionInfo, RegisterDeskSessionInput } from './classicHistoryStore'
let history: DeskHistory | undefined
/** Call after setting the classic-preview app identity/userData; never migrate the original profile. */
export function initDeskHistory(profileDirectory: string): void { history = createDeskHistory(profileDirectory) }
const current = () => history ??= createDeskHistory(app.getPath('userData'))
export const registerDeskSession: DeskHistory['registerDeskSession'] = (...args) => current().registerDeskSession(...args)
export const listDeskSessions: DeskHistory['listDeskSessions'] = (...args) => current().listDeskSessions(...args)
export const getDeskSessionInfo: DeskHistory['getDeskSessionInfo'] = (...args) => current().getDeskSessionInfo(...args)
export const getDeskSessionMessages: DeskHistory['getDeskSessionMessages'] = (...args) => current().getDeskSessionMessages(...args)
export const appendDeskSessionMessage: DeskHistory['appendDeskSessionMessage'] = (...args) => current().appendDeskSessionMessage(...args)
export const renameDeskSession: DeskHistory['renameDeskSession'] = (...args) => current().renameDeskSession(...args)
export const deleteDeskSession: DeskHistory['deleteDeskSession'] = (...args) => current().deleteDeskSession(...args)
export const setDeskSessionResumeId: DeskHistory['setDeskSessionResumeId'] = (...args) => current().setDeskSessionResumeId(...args)
export const relocateDeskSession: DeskHistory['relocateDeskSession'] = (...args) => current().relocateDeskSession(...args)
export const getDeskHistoryWarnings: DeskHistory['getDeskHistoryWarnings'] = () => current().getDeskHistoryWarnings()
