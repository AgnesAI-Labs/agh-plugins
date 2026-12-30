/**
 * A durable projection of the card board derived from the tool events this
 * plugin emits. It replaces the source's browser card badges with a state AGH
 * can read back without a browser half.
 */
export const PROJECTION_NAME = 'taskboard.ssh.cards'

const TOOL_NAMES = ['task_board_ssh', 'task_board_ssh_target', 'task_board_ssh_status', 'task_board_ssh_follow_up']

export function createBoardProjection(name = PROJECTION_NAME) {
  return {
    name,
    stateVersion: 1,
    maxStateBytes: 120_000,
    inputEventTypes: ['tool/result'],
    stateSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['cards'],
      properties: {
        cards: {
          type: 'object',
          additionalProperties: {
            type: 'object',
            additionalProperties: false,
            required: ['phase', 'updatedAt'],
            properties: {
              phase: { type: 'string' },
              taskId: { type: 'string' },
              host: { type: 'string' },
              runId: { type: 'string' },
              updatedAt: { type: 'string' },
            },
          },
        },
      },
    },
    init: () => ({ cards: {} }),
    apply(state, event) {
      const data = event?.data
      if (data === null || typeof data !== 'object') return state
      if (!TOOL_NAMES.includes(data.name)) return state
      const text = typeof data.text === 'string' ? data.text : ''
      const marker = /^board: (\{.*\})$/m.exec(text)
      let entry = null
      if (marker !== null) {
        try {
          const parsed = JSON.parse(marker[1])
          if (typeof parsed.taskId === 'string' && typeof parsed.phase === 'string') entry = parsed
        } catch {}
      }
      if (entry === null) return state
      const cards = { ...state.cards }
      cards[entry.taskId] = {
        phase: entry.phase,
        taskId: entry.taskId,
        host: typeof entry.host === 'string' ? entry.host : '',
        runId: typeof entry.runId === 'string' ? entry.runId : '',
        updatedAt: new Date().toISOString(),
      }
      return { cards }
    },
  }
}
