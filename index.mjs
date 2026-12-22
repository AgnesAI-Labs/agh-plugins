// Agnes community plugin — Next AI Draw.io live canvas.
//
// The upstream browser plugin tracks one live draw.io canvas per conversation.
// This package ports the parts that map onto AGH's native surfaces:
//   * a session projection records the loopback canvas URL from Draw.io MCP
//     start_session results, with a public view for other consumers;
//   * a read-only tool reports the canvas recorded for the current session.
//
// The drawing tools themselves are supplied by @next-ai-drawio/mcp-server.
// mcp.json declares the stdio server (with the settings the upstream patch
// mounts: DRAWIO_ALLOW_EMBED, BROWSER=none and a 120 s tool-call timeout).

const projectionName = 'nextaidrawio.canvas'
const startTool = 'mcp__drawio__start_session'
const sessionId = 'mcp-[a-z0-9-]{1,64}'
const localPreview = new RegExp(
    `^http://(?:localhost|127\\.0\\.0\\.1|\\[::1\\]):[1-9]\\d{0,4}(?:/shell/|/)?\\?mcp=(${sessionId})$`,
)
const activeHeader = new RegExp(
    `^Session (${sessionId}) is already active:[^\\r\\n]*\\r?\\n\\r?\\nBrowser URL: (\\S+)`,
)
const newHeader = new RegExp(
    `^(?:Session started successfully!|No saved diagram for ${sessionId}; starting blank\\.)\\r?\\n\\r?\\nSession ID: (${sessionId})\\r?\\nBrowser URL: (\\S+)`,
)
const resumedHeader = new RegExp(`^Resumed session (${sessionId})\\.`)
const resumedDetails = new RegExp(
    `\\r?\\nCall get_diagram before edit_diagram\\.\\r?\\n\\r?\\nSession ID: (${sessionId})\\r?\\nBrowser URL: (\\S+)`,
)

const MAX_PENDING = 64

function isSequence(value) {
    return Number.isSafeInteger(value) && value >= 0
}

function isLocalPreview(value) {
    if (typeof value !== 'string' || !localPreview.test(value)) return false
    try {
        new URL(value)
        return true
    } catch {
        return false
    }
}

function previewUrl(content) {
    if (!Array.isArray(content)) return null
    for (const block of content) {
        if (!block || block.type !== 'text' || typeof block.text !== 'string') continue
        const header = block.text.slice(0, 16_384)
        const match = activeHeader.exec(header) ?? newHeader.exec(header)
        if (match) {
            const [, id, url] = match
            if (isLocalPreview(url) && localPreview.exec(url)?.[1] === id) return url
            continue
        }
        const resumedId = resumedHeader.exec(header)?.[1]
        if (!resumedId) continue
        // A diagram name can contain a fake header. Count every Browser URL
        // line over the whole result so an ambiguous response is rejected.
        const urls = block.text.match(/^Browser URL: /gm)
        if (!urls || urls.length !== 1) continue
        const resumed = resumedDetails.exec(block.text)
        if (resumed?.[1] !== resumedId) continue
        const url = resumed[2]
        if (isLocalPreview(url) && localPreview.exec(url)?.[1] === resumedId) return url
    }
    return null
}

function acceptPreview(state, event, content) {
    const url = previewUrl(content)
    if (url === null) return state
    return {
        ...state,
        canvas: { url, seq: isSequence(event.seq) ? event.seq : 0, reveal: true },
    }
}

function toolResultData(data) {
    // AGH tool/result events carry the result fields at the top level. Keep a
    // nested-message fallback so imported or older ledgers still parse.
    if (data && typeof data === 'object' && Array.isArray(data.content)) return data
    const message = data?.message
    return message && typeof message === 'object' ? message : data
}

function fold(state, event) {
    if (!event || typeof event.type !== 'string') return state
    if (isSequence(event.seq)) {
        // A fork replays its inherited transcript, whose start_session results
        // must not repaint the canvas of this session.
        if (event.seq < state.firstOwnSeq) return state
        // The same ledger row is never folded twice.
        if (isSequence(state.lastSeq) && event.seq <= state.lastSeq) return state
    }
    const { data } = event
    if (!data || typeof data !== 'object') return state
    const next = () => (isSequence(event.seq) ? { ...state, lastSeq: event.seq } : state)
    switch (event.type) {
        case 'tool/call': {
            const name = data.name
            const callId = data.toolUseId ?? data.callId
            if (name !== startTool || typeof callId !== 'string') return next()
            const pending = state.pending.includes(callId)
                ? state.pending
                : [...state.pending.slice(-(MAX_PENDING - 1)), callId]
            return { ...next(), pending }
        }
        case 'tool/result': {
            const result = toolResultData(data)
            const callId = result?.toolUseId ?? data.toolUseId
            if (typeof callId !== 'string' || !state.pending.includes(callId)) return next()
            const cleared = {
                ...next(),
                pending: state.pending.filter((id) => id !== callId),
            }
            if (data.isError === true || result?.isError === true) return cleared
            return acceptPreview(cleared, event, result?.content)
        }
        case 'tool/ptc-dispatch': {
            if (data.name !== startTool || data.isError === true || data.error) return next()
            return acceptPreview(next(), event, data.content)
        }
        case 'turn/end': {
            if (!state.pending.length && !state.canvas?.reveal) return next()
            return {
                ...next(),
                pending: [],
                canvas: state.canvas && { ...state.canvas, reveal: false },
            }
        }
        default:
            return next()
    }
}

const canvasSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['url', 'seq', 'reveal'],
    properties: {
        url: { type: 'string', maxLength: 2048 },
        seq: { type: 'integer', minimum: 0 },
        reveal: { type: 'boolean' },
    },
}

const stateSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['firstOwnSeq', 'lastSeq', 'pending', 'canvas'],
    properties: {
        firstOwnSeq: { type: 'integer', minimum: 0 },
        lastSeq: { anyOf: [{ type: 'integer', minimum: 0 }, { type: 'null' }] },
        pending: {
            type: 'array',
            maxItems: MAX_PENDING,
            items: { type: 'string', maxLength: 128 },
        },
        canvas: {
            anyOf: [canvasSchema, { type: 'null' }],
        },
    },
}

const Kind = Symbol.for('TypeBox.Kind')
const canvasToolParameters = {
    [Kind]: 'Object',
    type: 'object',
    properties: {},
    required: [],
    additionalProperties: false,
}

const canvasToolMeta = {
    isReadOnly: true,
    isDestructive: false,
    isConcurrencySafe: true,
    isOpenWorld: false,
    replay: 'safe',
    deferLoading: false,
    requiresApproval: 'never',
}

function text(value, isError = false) {
    return isError
        ? { content: [{ type: 'text', text: value }], isError: true }
        : { content: [{ type: 'text', text: value }] }
}

async function readCanvas(toolCtx) {
    const result = await toolCtx.projections.readOwn(projectionName)
    if (result?.status === 'available') {
        const value = result.value
        if (value && typeof value.url === 'string' && typeof value.seq === 'number')
            return { value }
        return { value: null }
    }
    const reason = result?.error?.safeMessage || result?.error?.code || result?.status
    return { error: `The ${projectionName} projection is unavailable in this host (${reason || 'no result'}).` }
}

export const inject = ['projections', 'tools']

export const main = {
    inject,
    apply(ctx) {
        ctx.tools.register({
            name: 'nextaidrawio_canvas',
            description:
                'Return the validated live draw.io canvas URL recorded for this session, if any.',
            parameters: canvasToolParameters,
            meta: canvasToolMeta,
            async execute(_args, toolCtx = {}) {
                toolCtx.signal?.throwIfAborted?.()
                if (!toolCtx.projections || typeof toolCtx.projections.readOwn !== 'function')
                    return text(
                        'This host does not expose projections to tools, so the live Draw.io canvas URL cannot be read.',
                        true,
                    )
                const read = await readCanvas(toolCtx)
                if (read.error) return text(read.error, true)
                if (!read.value)
                    return text(
                        'No live Draw.io canvas has been started in this session yet. Ask the agent to draw a diagram with the mcp__drawio__start_session tool first.',
                    )
                return {
                    content: [
                        {
                            type: 'text',
                            text: `Live Draw.io canvas: ${read.value.url} (event seq ${read.value.seq}).`,
                        },
                    ],
                    structured: read.value,
                }
            },
        })
        ctx.projections.register({
            name: projectionName,
            stateVersion: 1,
            inputEventTypes: ['tool/call', 'tool/result', 'tool/ptc-dispatch', 'turn/end'],
            maxStateBytes: 65536,
            stateSchema,
            // The host passes the number of inherited events for a forked
            // session; anything before it belongs to the transcript this
            // session inherited and must not repaint its canvas.
            init: (_header, inheritedEventCount) => ({
                firstOwnSeq: isSequence(inheritedEventCount) ? inheritedEventCount : 0,
                lastSeq: null,
                pending: [],
                canvas: null,
            }),
            apply: fold,
            // Expose the canvas alone so other AGH consumers can read the
            // projection view without knowing the checkpoint layout.
            view: (state) => state.canvas,
        })
    },
}
