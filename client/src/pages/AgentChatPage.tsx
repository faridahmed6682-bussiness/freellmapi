import { useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ExternalLink, Send, Square } from 'lucide-react'
import { apiFetch, API_BASE, clearToken, getToken, UNAUTHORIZED_EVENT } from '@/lib/api'
import { readAgentStream, type AgentQuestion, type AgentStreamUsage, type AgentTool, type SkillDefinition } from '@/lib/agent-stream'
import { useI18n } from '@/i18n'
import { PageHeader } from '@/components/page-header'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { Badge } from '@/components/ui/badge'
import { Skeleton } from '@/components/ui/skeleton'

interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
}

interface PendingQuestion {
  questionId: string
  questions: AgentQuestion[]
}

// The agent chat runs on the dashboard session only — the unified key is
// never read, rendered, or sent here. POST /api/agent/chat streams SSE, so
// it uses a raw fetch (apiFetch buffers the whole body) with the same
// 401/session-expiry handling apiFetch applies.
export default function AgentChatPage() {
  const { t } = useI18n()
  const [sessionId, setSessionId] = useState(() => crypto.randomUUID())
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [activity, setActivity] = useState<string[]>([])
  const [input, setInput] = useState('')
  const [streaming, setStreaming] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [usage, setUsage] = useState<AgentStreamUsage | null>(null)
  const [model, setModel] = useState<string | null>(null)
  const [pendingQuestion, setPendingQuestion] = useState<PendingQuestion | null>(null)
  const [answers, setAnswers] = useState<Record<string, string[]>>({})
  const [skillsOpen, setSkillsOpen] = useState(false)
  const [toolsOpen, setToolsOpen] = useState(false)
  const abortRef = useRef<AbortController | null>(null)

  const { data: skillsData, isLoading: skillsLoading } = useQuery<{ skills: SkillDefinition[]; count: number }>({
    queryKey: ['agent-skills'],
    queryFn: () => apiFetch('/api/agent/skills'),
  })
  const { data: toolsData, isLoading: toolsLoading } = useQuery<{ tools: AgentTool[]; count: number }>({
    queryKey: ['agent-tools'],
    queryFn: () => apiFetch('/api/agent/tools'),
  })

  function pushActivity(line: string) {
    setActivity((prev) => [...prev.slice(-49), line])
  }

  function appendAssistantText(text: string) {
    setMessages((prev) => {
      const next = [...prev]
      const last = next[next.length - 1]
      if (last && last.role === 'assistant') {
        next[next.length - 1] = { ...last, content: last.content + text }
      } else {
        next.push({ role: 'assistant', content: text })
      }
      return next
    })
  }

  async function send(prompt: string) {
    const text = prompt.trim()
    if (!text || streaming) return
    setInput('')
    setError(null)
    setStreaming(true)
    const history: ChatMessage[] = [...messages, { role: 'user', content: text }]
    setMessages([...history, { role: 'assistant', content: '' }])
    const controller = new AbortController()
    abortRef.current = controller
    try {
      const token = getToken()
      const res = await fetch(`${API_BASE}/api/agent/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          messages: history.map((m) => ({ role: m.role, content: m.content })),
          sessionId,
          allowTools: true,
        }),
        signal: controller.signal,
      })
      if (!res.ok) {
        const body = await res.json().catch(() => ({ error: { message: res.statusText } }))
        if (res.status === 401 && body.error?.type === 'authentication_error') {
          clearToken()
          window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT))
        }
        throw new Error(typeof body.error === 'string' ? body.error : body.error?.message || `HTTP ${res.status}`)
      }
      if (!res.body) throw new Error(t('agentChat.noStream'))
      const result = await readAgentStream(res.body, {
        onText: appendAssistantText,
        onAction: pushActivity,
        onStatus: (agent, status, round) => pushActivity(`${agent}: ${status}${round ? ` (round ${round})` : ''}`),
        onKeyActive: (m) => setModel(m),
        onFile: (filePath, action) => {
          pushActivity(`${action === 'created' ? t('agentChat.fileCreated') : t('agentChat.fileEdited')}: ${filePath}`)
          // The agent does not always emit preview_ready (e.g. when it writes
          // files with the file tools instead of fenced HTML): a write to this
          // conversation's index.html means the canonical session preview is
          // live, so surface it the same way.
          if (filePath.includes(`agent-projects/${sessionId}/index.html`)) {
            setPreviewUrl(`/agent-projects/${sessionId}/index.html`)
          }
        },
        onPreview: (url) => setPreviewUrl(url),
        onQuestion: (questionId, questions) => {
          setPendingQuestion({ questionId, questions })
          setAnswers({})
        },
        onUsage: (u) => setUsage(u),
        onError: (message) => setError(message),
        onDone: (done) => {
          if (done.previewUrl) setPreviewUrl(done.previewUrl)
          if (done.model) setModel(done.model)
        },
      })
      if (result.error) setError(result.error)
      // Drop a trailing empty assistant bubble when the turn produced no text.
      setMessages((prev) => {
        const next = [...prev]
        const last = next[next.length - 1]
        if (last && last.role === 'assistant' && !last.content.trim()) next.pop()
        return next
      })
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        pushActivity(t('agentChat.stopped'))
      } else {
        const message = err instanceof Error ? err.message : String(err)
        setError(message)
        setMessages((prev) => {
          const next = [...prev]
          const last = next[next.length - 1]
          if (last && last.role === 'assistant' && !last.content.trim()) next.pop()
          return next
        })
      }
    } finally {
      abortRef.current = null
      setStreaming(false)
    }
  }

  function stop() {
    abortRef.current?.abort()
  }

  function newChat() {
    abortRef.current?.abort()
    setSessionId(crypto.randomUUID())
    setMessages([])
    setActivity([])
    setPreviewUrl(null)
    setUsage(null)
    setModel(null)
    setPendingQuestion(null)
    setError(null)
  }

  function toggleAnswer(question: string, option: string, multi: boolean) {
    setAnswers((prev) => {
      const current = prev[question] ?? []
      if (multi) {
        return { ...prev, [question]: current.includes(option) ? current.filter((o) => o !== option) : [...current, option] }
      }
      return { ...prev, [question]: [option] }
    })
  }

  async function submitAnswers(skipped: boolean) {
    if (!pendingQuestion) return
    try {
      await apiFetch('/api/agent/answer-question', {
        method: 'POST',
        body: JSON.stringify({
          questionId: pendingQuestion.questionId,
          answers: skipped ? {} : answers,
          skipped,
        }),
      })
      pushActivity(skipped ? t('agentChat.questionsSkipped') : t('agentChat.questionsAnswered'))
      setPendingQuestion(null)
      setAnswers({})
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <div>
      <PageHeader
        title={t('agentChat.title')}
        description={t('agentChat.description')}
        actions={
          <Button variant="outline" size="sm" onClick={newChat} disabled={streaming}>
            {t('agentChat.newChat')}
          </Button>
        }
      />

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="min-w-0">
          <section className="rounded-3xl border bg-card p-5">
            {messages.length === 0 && !streaming && (
              <p className="text-sm text-muted-foreground">{t('agentChat.empty')}</p>
            )}
            <div className="flex flex-col gap-4">
              {messages.map((m, i) => (
                <div key={i} className={m.role === 'user' ? 'flex justify-end' : 'flex justify-start'}>
                  <div
                    className={`max-w-[85%] whitespace-pre-wrap rounded-2xl px-3.5 py-2.5 text-sm ${
                      m.role === 'user' ? 'bg-primary text-primary-foreground' : 'bg-muted/60'
                    }`}
                  >
                    {m.content}
                  </div>
                </div>
              ))}
              {streaming && <p className="text-xs text-muted-foreground">{t('agentChat.streaming')}</p>}
            </div>

            {activity.length > 0 && (
              <div className="mt-5 border-t pt-4">
                <h2 className="text-sm font-medium">{t('agentChat.activity')}</h2>
                <ul className="mt-2 max-h-40 space-y-1 overflow-y-auto font-mono text-xs text-muted-foreground">
                  {activity.map((line, i) => (
                    <li key={i}>{line}</li>
                  ))}
                </ul>
              </div>
            )}

            {error && (
              <p role="alert" className="mt-4 rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                {error}
              </p>
            )}

            {pendingQuestion && (
              <div className="mt-5 rounded-2xl border p-4">
                <h2 className="text-sm font-medium">{t('agentChat.askQuestionTitle')}</h2>
                <div className="mt-3 flex flex-col gap-4">
                  {pendingQuestion.questions.map((q) => (
                    <div key={q.question}>
                      <p className="text-sm">{q.question}</p>
                      <div className="mt-2 flex flex-wrap gap-2">
                        {q.options.map((option) => {
                          const selected = (answers[q.question] ?? []).includes(option)
                          return (
                            <Button
                              key={option}
                              type="button"
                              size="sm"
                              variant={selected ? 'default' : 'outline'}
                              onClick={() => toggleAnswer(q.question, option, Boolean(q.is_multi_select))}
                            >
                              {option}
                            </Button>
                          )
                        })}
                      </div>
                    </div>
                  ))}
                </div>
                <div className="mt-4 flex gap-2">
                  <Button size="sm" onClick={() => void submitAnswers(false)}>
                    {t('agentChat.submitAnswers')}
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => void submitAnswers(true)}>
                    {t('agentChat.skip')}
                  </Button>
                </div>
              </div>
            )}

            {(usage || model) && (
              <p className="mt-4 text-xs text-muted-foreground">
                {model ? `${t('agentChat.model')}: ${model}` : ''}
                {usage?.totalTokens ? ` · ${t('agentChat.tokens')}: ${usage.totalTokens}` : ''}
                {typeof usage?.toolCalls === 'number' ? ` · ${t('agentChat.toolCalls')}: ${usage.toolCalls}` : ''}
              </p>
            )}

            <div className="mt-5 flex gap-2">
              <Textarea
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    void send(input)
                  }
                }}
                placeholder={t('agentChat.placeholder')}
                rows={3}
                className="min-h-12 resize-y"
                aria-label={t('agentChat.placeholder')}
              />
              <div className="flex shrink-0 flex-col gap-2">
                <Button onClick={() => void send(input)} disabled={streaming || !input.trim()}>
                  <Send className="size-4" />
                  {t('agentChat.send')}
                </Button>
                {streaming && (
                  <Button variant="outline" onClick={stop}>
                    <Square className="size-4" />
                    {t('agentChat.stop')}
                  </Button>
                )}
              </div>
            </div>
          </section>

          {previewUrl && (
            <section className="mt-4 rounded-3xl border bg-card p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-medium">{t('agentChat.previewReady')}</h2>
                <Button variant="outline" size="sm" onClick={() => window.open(previewUrl, '_blank', 'noreferrer')}>
                  <ExternalLink className="size-4" />
                  {t('agentChat.openPreview')}
                </Button>
              </div>
              <iframe
                title={t('agentChat.previewReady')}
                src={previewUrl}
                className="mt-3 h-[480px] w-full rounded-xl border bg-white"
                sandbox="allow-scripts allow-same-origin"
              />
            </section>
          )}
        </div>

        <div className="flex min-w-0 flex-col gap-4">
          <section className="rounded-3xl border bg-card p-5">
            <button type="button" className="flex w-full items-center justify-between text-left" onClick={() => setSkillsOpen((v) => !v)}>
              <h2 className="text-sm font-medium">
                {t('agentChat.skills')} {skillsData ? `(${skillsData.count})` : ''}
              </h2>
              <span className="text-xs text-muted-foreground">{skillsOpen ? t('common.hide') : t('common.show')}</span>
            </button>
            {skillsOpen && (
              <div className="mt-3">
                {skillsLoading && <Skeleton className="h-20 w-full" />}
                <ul className="flex max-h-96 flex-col gap-3 overflow-y-auto pr-1">
                  {skillsData?.skills.map((skill) => (
                    <li key={skill.name}>
                      <div className="flex flex-wrap items-center gap-2">
                        <code className="font-mono text-xs font-medium">{skill.name}</code>
                        <Badge variant="outline">{skill.category}</Badge>
                      </div>
                      <p className="mt-0.5 text-xs text-muted-foreground">{skill.description}</p>
                      <details className="mt-1">
                        <summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">
                          {t('agentChat.viewInstructions')}
                        </summary>
                        <pre className="mt-1 max-h-48 overflow-y-auto whitespace-pre-wrap rounded-lg bg-muted/50 p-2 font-mono text-[11px]">
                          {skill.instructions}
                        </pre>
                      </details>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>

          <section className="rounded-3xl border bg-card p-5">
            <button type="button" className="flex w-full items-center justify-between text-left" onClick={() => setToolsOpen((v) => !v)}>
              <h2 className="text-sm font-medium">
                {t('agentChat.tools')} {toolsData ? `(${toolsData.count})` : ''}
              </h2>
              <span className="text-xs text-muted-foreground">{toolsOpen ? t('common.hide') : t('common.show')}</span>
            </button>
            {toolsOpen && (
              <div className="mt-3">
                {toolsLoading && <Skeleton className="h-20 w-full" />}
                <ul className="flex max-h-96 flex-col gap-2 overflow-y-auto pr-1">
                  {toolsData?.tools.map((tool) => (
                    <li key={tool.function.name}>
                      <code className="font-mono text-xs font-medium">{tool.function.name}</code>
                      <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{tool.function.description}</p>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  )
}
