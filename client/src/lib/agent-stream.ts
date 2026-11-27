// SSE reader for the agent chat stream (POST /api/agent/chat, same shape as
// POST /v1/agent/chat).
//
// The agent vocabulary differs from the Playground's OpenAI-shaped frames, so
// this reader dispatches on the event `type` instead of `choices[0].delta`.
// Frame splitting mirrors lib/playground-stream.ts: `data: {...}` blocks
// separated by a blank line, `: ping` heartbeats ignored, tolerant of frames
// split across reads and of a stream ending without a trailing blank line.
//
// Kept as a pure function over a ReadableStream so it is unit-testable
// without a component or a live model.

/** One skill from GET /api/agent/skills (mirrors server SkillDefinition). */
export interface SkillDefinition {
  name: string
  category: string
  description: string
  triggers: string[]
  instructions: string
}

/** One tool from GET /api/agent/tools (OpenAI function shape). */
export interface AgentTool {
  type: 'function'
  function: {
    name: string
    description: string
    parameters?: Record<string, unknown>
  }
}

/** One clarifying question from an ask_question event. */
export interface AgentQuestion {
  question: string
  options: string[]
  is_multi_select?: boolean
}

export interface AgentStreamUsage {
  requests?: number
  totalTokens?: number
  toolCalls?: number
  [key: string]: unknown
}

export interface AgentStreamDone {
  fullText: string
  previewUrl?: string
  apiCalls?: number
  model?: string | null
}

export interface AgentStreamHandlers {
  /** An answer text delta. Called once per frame that carries text. */
  onText?: (text: string) => void
  /** A progress narration line ("Calling write_to_file…"). */
  onAction?: (action: string) => void
  /** Planner/coder/reviewer/tester working status. */
  onStatus?: (agent: string, status: string, round?: number) => void
  /** The model actually serving this turn. */
  onKeyActive?: (model: string) => void
  /** A file the agent created or edited. */
  onFile?: (filePath: string, action: string) => void
  /** A built site is live at `url` (same-origin /agent-projects/...). */
  onPreview?: (url: string, sessionId?: string) => void
  /** The agent paused for clarifying answers (up to 5 min, then auto-skips). */
  onQuestion?: (questionId: string, questions: AgentQuestion[]) => void
  /** Token/request accounting for the turn. */
  onUsage?: (usage: AgentStreamUsage) => void
  /** An in-band stream error. The stream ends after it. */
  onError?: (message: string) => void
  /** Called once, after the stream ends, with the terminal done event. */
  onDone?: (done: AgentStreamDone) => void
}

export interface AgentStreamResult {
  /** Everything accumulated from `text` events. */
  text: string
  /** The terminal done event, when one arrived. */
  done?: AgentStreamDone
  /** Message from an in-band `{ type: 'error' }` event, if one arrived. */
  error?: string
}

/**
 * Pull the payload out of one SSE event block. Same rules as
 * playground-stream.ts's frameData: several `data:` lines concatenate with
 * newlines, comment lines (`: ping`) and other fields are ignored. Returns
 * null when the block has no data at all.
 */
export function frameData(frame: string): string | null {
  const parts: string[] = []
  for (const rawLine of frame.split(/\r\n|\r|\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith(':')) continue
    if (!line.startsWith('data:')) continue
    parts.push(line.slice(5).trim())
  }
  return parts.length > 0 ? parts.join('\n') : null
}

/**
 * Read an agent chat SSE stream to the end, reporting events as they land.
 *
 * Tolerant by design: unparseable frames are skipped rather than thrown, and
 * a stream that simply ends still resolves with whatever it produced. Only a
 * reader failure — an aborted fetch, a dropped socket — rejects.
 */
export async function readAgentStream(
  stream: ReadableStream<Uint8Array>,
  handlers: AgentStreamHandlers = {},
): Promise<AgentStreamResult> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  const result: AgentStreamResult = { text: '' }
  let buffer = ''
  let finished = false

  const handleFrame = (frame: string): boolean => {
    const data = frameData(frame)
    if (data === null) return false

    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(data) as Record<string, unknown>
    } catch {
      // Garbage or a partial frame the server flushed: skip it, keep reading.
      return false
    }
    if (!obj || typeof obj !== 'object') return false

    switch (obj.type) {
      case 'text': {
        if (typeof obj.text === 'string' && obj.text.length > 0) {
          result.text += obj.text
          handlers.onText?.(obj.text)
        }
        return false
      }
      case 'action': {
        if (typeof obj.action === 'string') handlers.onAction?.(obj.action)
        return false
      }
      case 'agent_status': {
        if (typeof obj.agent === 'string') {
          handlers.onStatus?.(
            obj.agent,
            typeof obj.status === 'string' ? obj.status : '',
            typeof obj.round === 'number' ? obj.round : undefined,
          )
        }
        return false
      }
      case 'key_active': {
        if (typeof obj.model === 'string') handlers.onKeyActive?.(obj.model)
        return false
      }
      case 'file_modified': {
        if (typeof obj.filePath === 'string') {
          handlers.onFile?.(obj.filePath, typeof obj.action === 'string' ? obj.action : '')
        }
        return false
      }
      case 'preview_ready': {
        if (typeof obj.url === 'string') {
          handlers.onPreview?.(obj.url, typeof obj.sessionId === 'string' ? obj.sessionId : undefined)
        }
        return false
      }
      case 'ask_question': {
        if (typeof obj.questionId === 'string' && Array.isArray(obj.questions)) {
          handlers.onQuestion?.(obj.questionId, obj.questions as AgentQuestion[])
        }
        return false
      }
      case 'usage_summary': {
        handlers.onUsage?.(obj as AgentStreamUsage)
        return false
      }
      case 'done': {
        const done: AgentStreamDone = {
          fullText: typeof obj.fullText === 'string' ? obj.fullText : result.text,
          previewUrl: typeof obj.previewUrl === 'string' ? obj.previewUrl : undefined,
          apiCalls: typeof obj.apiCalls === 'number' ? obj.apiCalls : undefined,
          model: typeof obj.model === 'string' ? obj.model : null,
        }
        result.done = done
        handlers.onDone?.(done)
        return true
      }
      case 'error': {
        const message = typeof obj.error === 'string' ? obj.error : 'Agent error'
        result.error = message
        handlers.onError?.(message)
        return true
      }
      default:
        return false
    }
  }

  try {
    reading: for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      // Normalising the whole buffer (not just the new bytes) keeps a CRLF
      // that straddles two reads from looking like a blank-line boundary.
      buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n')
      for (;;) {
        const boundary = buffer.indexOf('\n\n')
        if (boundary === -1) break
        const frame = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        if (handleFrame(frame)) {
          finished = true
          break reading
        }
      }
    }

    if (!finished) {
      // Streams that end without a trailing blank line still leave a usable
      // frame in the buffer.
      buffer = (buffer + decoder.decode()).replace(/\r\n/g, '\n')
      for (const frame of buffer.split('\n\n')) {
        if (handleFrame(frame)) {
          finished = true
          break
        }
      }
    }
  } finally {
    // Releases the socket when we stopped early; a no-op once the stream is
    // already exhausted or the fetch was aborted.
    try {
      await reader.cancel()
    } catch {
      // The stream is already errored or closed — nothing to clean up.
    }
  }

  return result
}
