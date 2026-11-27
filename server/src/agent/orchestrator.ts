// Lean agent orchestrator for freellmapi.
//
// Deliberately NOT a copy of the agent's 3,435-line apiOrchestrator.ts.
// It reuses the ported pieces (skills, tools, intent gate, memory, lessons,
// jobs, deployer) and drives them through the in-process router transport
// (./llm.ts). Turn order:
//   1. Tier-0 direct commands (zero model calls)
//   2. Intent gate — casual chat gets one short tool-free call
//   3. Skill matching injected into the system prompt
//   4. Tool loop (max 16 rounds) with the plan-first gate + text
//      `<tool_call>` fallback parsing
//   5. Verify-then-fix (verify_live_preview + up to 2 repair rounds) +
//      one reviewer pass, after files are mutated
//   6. autoDeployWebsiteFromText -> preview_ready
//
// SSE events keep the original shapes: text, action, agent_status
// (planner|coder|reviewer|tester), key_active, ask_question, file_modified,
// preview_ready, done, error, usage_summary, plus a 15s `: ping` heartbeat.
import fs from 'fs/promises';
import path from 'path';
import type { Response } from 'express';
import {
  serverTools,
  executeServerTool,
  type ToolExecutionContext,
} from './geminiService.js';
import {
  nexusTools,
  executeNexusTool,
  NEXUS_TOOL_NAMES,
} from './nexusTools.js';
import { matchSkillsForPrompt, CODING_SKILLS_REGISTRY } from './skillsRegistry.js';
import {
  autoDeployWebsiteFromText,
  getNexusSystemInstruction,
  prepareGeminiHistoryAndLastMessage,
} from './websiteDeployer.js';
import { decideIntent, CASUAL_SYSTEM } from './intentGate.js';
import {
  matchDirectCommand,
  getCachedToolResult,
  setCachedToolResult,
} from './directTools.js';
import {
  readUserMemory,
  saveChatTurn,
  loadChat,
  listProjects,
  listChats,
} from './memory.js';
import { readLessons } from './lessons.js';
import {
  newTurnUsage,
  addLlmStep,
  addToolCall,
  usageTotals,
  recordTurnUsage,
  costTierOfModel,
  estimateTokens,
  sessionUsageSummary,
  type TurnUsage,
} from './usage.js';
import { chatCompletion, chatOnce } from './llm.js';
import { toOpenAITools, knownToolNames } from './tools-openai.js';
import { AGENT_PROJECTS_DIR } from './paths.js';
import type { ChatToolDefinition } from '@freellmapi/shared/types.js';

export interface AgentChatInput {
  messages: any[];
  model?: string;
  sessionId?: string;
  allowTools?: boolean;
}

export interface AgentTurnResult {
  text: string;
  previewUrl?: string;
  direct?: boolean;
  apiCalls: number;
  model: string | null;
}

const MAX_TOOL_ROUNDS = 16;
const MAX_REPAIR_ROUNDS = 2;
const TOOL_RESULT_MAX_CHARS = Number(process.env.TOOL_RESULT_MAX_CHARS || 3000);

const FILE_WRITE_TOOL_NAMES = new Set([
  'write_to_file',
  'fileWrite',
  'replace_file_content',
  'fileEdit',
  'multi_replace_file_content',
]);

/** Plan steps that satisfy the plan-first gate (any one before the first write). */
const PLAN_TOOLS = new Set(['omo_coordinate', 'ask_question', 'plan', 'read_skill']);

const CODE_HINT_RE =
  /(build|make|create|fix|website|web\s*site|web\s*app|app|page|landing|shop|store|dashboard|portfolio|game|html|css|javascript|typescript|react|component|deploy|clone|repo|github|preview|button|form|layout|pwa|বানাও|তৈরি|ঠিক করো|সাইট|অ্যাপ|কোড|ওয়েবসাইট|দোকান|গেম|ড্যাশবোর্ড)/i;

// ---------------------------------------------------------------------------
// ask_question resume
// ---------------------------------------------------------------------------

interface PendingQuestionEntry {
  resolve: (val: { answers: Record<string, string[]>; skipped?: boolean; notes?: string }) => void;
  timer: NodeJS.Timeout;
}

const pendingQuestionResolvers = new Map<string, PendingQuestionEntry>();

export function resolvePendingQuestion(
  questionId: string,
  payload: { answers?: Record<string, string[]>; skipped?: boolean; notes?: string },
): boolean {
  const entry = pendingQuestionResolvers.get(questionId);
  if (!entry) return false;
  clearTimeout(entry.timer);
  pendingQuestionResolvers.delete(questionId);
  entry.resolve({
    answers: payload?.answers || {},
    skipped: Boolean(payload?.skipped),
    notes: payload?.notes || '',
  });
  return true;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function truncateToolOutput(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? null);
  if (text.length <= TOOL_RESULT_MAX_CHARS) return text;
  return (
    text.slice(0, TOOL_RESULT_MAX_CHARS) +
    `\n…[truncated: ${text.length - TOOL_RESULT_MAX_CHARS} more chars omitted — use grep_search / view_file on a narrow target instead of dumping whole files]`
  );
}

function formatDirectResult(tool: string, result: any): string {
  if (typeof result === 'string') return result.slice(0, 8000);
  if (result && typeof result.content === 'string') return result.content.slice(0, 8000);
  if (result && typeof result.message === 'string' && result.error) return result.message.slice(0, 2000);
  const text = JSON.stringify(result, null, 2) || '';
  return text.slice(0, 8000);
}

async function runLocalDirectCommand(tool: string, sessionId?: string): Promise<string> {
  switch (tool) {
    case 'list_projects': {
      const ps = await listProjects();
      if (!ps.length) return 'No projects yet. Build a site first — it will appear here.';
      return 'Your projects:\n' + ps.map((p) => `- ${p.title} (${p.files} files, ${Math.round(p.sizeBytes / 1024)} KB) — ${p.url}`).join('\n');
    }
    case 'list_chats': {
      const cs = await listChats();
      if (!cs.length) return 'No past chats yet.';
      return 'Past chats:\n' + cs.map((c) => `- ${c.title} (${c.messageCount} messages${c.hasProject ? ', has project' : ''})`).join('\n');
    }
    case 'show_memory':
      return readUserMemory();
    case 'show_usage': {
      const s = sessionUsageSummary(sessionId || 'default');
      if (!s) return 'No usage recorded yet this session.';
      return `Usage this session (${s.turns} turns): ${s.requests} requests, ${s.totalTokens} tokens, ${s.toolCalls} tool calls (${s.toolCacheHits} served from cache), ${s.directTurns} direct (zero-cost) turns.`;
    }
    case 'list_skills':
      return (
        `Skills (${CODING_SKILLS_REGISTRY.length}):\n` +
        CODING_SKILLS_REGISTRY.map((sk) => `- ${sk.name}: ${sk.description}`).join('\n')
      );
    default:
      return `Unknown direct command: ${tool}`;
  }
}

/** Parse text-emitted tool calls (`<tool_call>` / fenced JSON) as a fallback. */
function extractTextToolCalls(rawText: string, known: Set<string>): Array<{ name: string; args: any }> {
  if (!rawText) return [];
  const calls: Array<{ name: string; args: any }> = [];
  const pushParsed = (item: any) => {
    if (!item || typeof item !== 'object') return;
    const fnName = item.name || item.function?.name || item.tool;
    if (!fnName || !known.has(fnName)) return;
    let args = item.arguments ?? item.args ?? item.parameters ?? item.function?.arguments ?? {};
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args);
      } catch {
        args = {};
      }
    }
    calls.push({ name: fnName, args: args && typeof args === 'object' ? args : {} });
  };
  const tagRe = /<tool_call>([\s\S]*?)<\/tool_call>/gi;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(rawText)) !== null) {
    try {
      pushParsed(JSON.parse(m[1]));
    } catch {
      /* not JSON — ignore */
    }
  }
  const fenceRe = /```(?:json)?\s*(\{[\s\S]*?\})\s*```/gi;
  while ((m = fenceRe.exec(rawText)) !== null) {
    try {
      pushParsed(JSON.parse(m[1]));
    } catch {
      /* not a tool call — ignore */
    }
  }
  return calls;
}

async function buildReviewBrief(sessionId: string | undefined, rawUserPrompt: string): Promise<string> {
  const dirName = sessionId ? sessionId.replace(/[^a-zA-Z0-9_-]/g, '_') : '';
  try {
    const dir = dirName ? path.join(AGENT_PROJECTS_DIR, dirName) : AGENT_PROJECTS_DIR;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    const lines: string[] = [`User request: ${rawUserPrompt.slice(0, 500)}`, `Built files in ${dirName || 'projects'}:`];
    for (const f of entries.filter((e) => e.isFile()).slice(0, 12)) {
      try {
        const st = await fs.stat(path.join(dir, f.name));
        lines.push(`- ${f.name} (${st.size} bytes)`);
      } catch {
        /* ignore */
      }
    }
    const html = await fs.readFile(path.join(dir, 'index.html'), 'utf-8').catch(() => '');
    if (html) lines.push(`\nMain index.html (first 1500 chars):\n${html.slice(0, 1500)}`);
    return lines.join('\n');
  } catch {
    return `User request: ${rawUserPrompt.slice(0, 500)}\n(Built files could not be listed.)`;
  }
}

// ---------------------------------------------------------------------------
// Core turn
// ---------------------------------------------------------------------------

interface TurnState {
  sendEvent: (data: any) => void;
  sessionId: string;
  usage: TurnUsage;
  apiCalls: number;
  modelUsed: string | null;
  didMutateFiles: boolean;
  mutatedFiles: Set<string>;
  planCompleted: boolean;
}

async function executeTool(
  state: TurnState,
  name: string,
  args: any,
  execCtx: ToolExecutionContext,
): Promise<any> {
  // Plan-first gate: no file writes until a plan tool ran.
  if (FILE_WRITE_TOOL_NAMES.has(name) && !state.planCompleted) {
    return {
      error:
        'Plan first: call plan, omo_coordinate, read_skill or ask_question before writing files, so the build has a plan. (No file was written.)',
    };
  }
  if (PLAN_TOOLS.has(name)) state.planCompleted = true;
  state.sendEvent({ type: 'action', action: `Calling ${name}…` });
  const result = NEXUS_TOOL_NAMES.has(name)
    ? await executeNexusTool(name, args, { sessionId: execCtx.sessionId })
    : await executeServerTool(name, args, (a) => state.sendEvent({ type: 'action', action: a }), execCtx);
  addToolCall(state.usage, false);
  if (FILE_WRITE_TOOL_NAMES.has(name)) {
    state.didMutateFiles = true;
    const fp = result?.cleanPath || args?.TargetFile || args?.filePath || args?.file || args?.path || '';
    if (fp) state.mutatedFiles.add(String(fp));
    state.sendEvent({
      type: 'file_modified',
      filePath: String(fp || name),
      action: name === 'write_to_file' ? 'created' : 'edited',
    });
  }
  return result;
}

/**
 * One tool-loop: repeated routed calls until the model answers in text.
 * Returns the accumulated assistant text.
 */
async function runToolLoop(
  state: TurnState,
  openAiMessages: any[],
  openAiTools: ChatToolDefinition[],
  model: string,
  execCtx: ToolExecutionContext,
  maxRounds: number,
  agentLabel: 'planner' | 'coder' | 'reviewer' | 'tester',
): Promise<string> {
  const known = knownToolNames(serverTools);
  let committedText = '';
  let continuationNudges = 0;
  for (let round = 0; round < maxRounds; round++) {
    state.sendEvent({ type: 'agent_status', agent: agentLabel, status: 'working', round: round + 1 });
    let res;
    try {
      res = await chatCompletion({
        model,
        messages: openAiMessages as any,
        tools: openAiTools.length > 0 ? openAiTools : undefined,
        task: 'code',
      });
    } catch (err: any) {
      throw err;
    }
    state.apiCalls++;
    state.modelUsed = res.model;
    addLlmStep(state.usage, {
      kind: 'llm',
      model: res.model,
      tier: costTierOfModel(res.model),
      promptTokens: res.usage?.prompt_tokens ?? estimateTokens(JSON.stringify(openAiMessages)),
      completionTokens: res.usage?.completion_tokens ?? estimateTokens(res.text),
      estimated: !res.usage,
    });
    state.sendEvent({ type: 'key_active', model: res.model });

    const toolCalls = (res.toolCalls ?? []).map((tc) => {
      let args: any = {};
      try {
        args = JSON.parse(tc.function?.arguments || '{}');
      } catch {
        args = {};
      }
      return { name: tc.function?.name || '', args, id: tc.id || `call_${round}_${Math.random().toString(36).slice(2, 8)}` };
    });

    // Record the assistant turn (with tool calls) for the next round.
    openAiMessages.push({
      role: 'assistant',
      content: res.text || null,
      ...(toolCalls.length > 0
        ? { tool_calls: toolCalls.map((tc) => ({ id: tc.id, type: 'function', function: { name: tc.name, arguments: JSON.stringify(tc.args) } })) }
        : {}),
    });

    let executedAny = false;
    for (const tc of toolCalls) {
      if (!tc.name) continue;
      executedAny = true;
      let result: any;
      try {
        result = await executeTool(state, tc.name, tc.args, execCtx);
      } catch (err: any) {
        result = { error: String(err?.message || err).slice(0, 1000) };
      }
      openAiMessages.push({ role: 'tool', tool_call_id: tc.id, content: truncateToolOutput(result) });
    }

    if (!executedAny) {
      // Text fallback: the model may have emitted <tool_call> / fenced JSON.
      const textCalls = extractTextToolCalls(res.text || '', known);
      if (textCalls.length > 0) {
        for (const tc of textCalls) {
          let result: any;
          try {
            result = await executeTool(state, tc.name, tc.args, execCtx);
          } catch (err: any) {
            result = { error: String(err?.message || err).slice(0, 1000) };
          }
          openAiMessages.push({ role: 'user', content: `[tool result ${tc.name}: ${truncateToolOutput(result)}]` });
        }
        continue;
      }
      if (res.text) {
        committedText += (committedText ? '\n\n' : '') + res.text;
        state.sendEvent({ type: 'text', text: res.text });
      }
      // Unfinished narration ("I will now…") gets one continuation nudge.
      if (/(I will now|Let me |Next,? I will|Starting tool|শুরু করব|তৈরি করব|করছি|করব\.?$)/i.test((res.text || '').slice(-220)) && continuationNudges < 2) {
        continuationNudges++;
        openAiMessages.push({ role: 'user', content: 'Continue — finish the work with tools or a final answer, do not narrate what you will do next.' });
        continue;
      }
      break;
    }
  }
  return committedText;
}

async function verifyBuiltSite(
  state: TurnState,
  targetUrl: string,
  execCtx: ToolExecutionContext,
): Promise<{ ok: boolean; brief: string }> {
  try {
    const result: any = await executeTool(state, 'verify_live_preview', { targetUrl, checkAssets: true }, execCtx);
    if (result?.ok) {
      return { ok: true, brief: `Preview OK (HTTP ${result.status}, ${result.htmlBytes} bytes, ${result.scriptsChecked} inline scripts, ${result.assetsCheckedCount} assets).` };
    }
    const problems: string[] = [];
    if (result?.error) problems.push(`fetch error: ${result.error}`);
    if (result && result.hasDocStructure === false) problems.push('missing HTML document structure (no <!doctype>/<html>/<body>)');
    for (const e of result?.syntaxErrors || []) problems.push(`inline script #${e.scriptIndex} JS syntax error: ${e.error}`);
    for (const b of result?.brokenAssets || []) problems.push(`broken asset: ${b.url} (HTTP ${b.status})`);
    if (result?.status && result.status !== 200) problems.push(`preview HTTP ${result.status}`);
    return { ok: false, brief: problems.length > 0 ? problems.join('\n- ') : 'Live preview verification failed for an unknown reason.' };
  } catch (err: any) {
    return { ok: false, brief: `verification crashed: ${err?.message || err}` };
  }
}

async function runTurnCore(input: AgentChatInput, sendEvent: (data: any) => void): Promise<AgentTurnResult> {
  const sessionId = input.sessionId || 'default';
  const allowTools = input.allowTools !== false;
  const messages = Array.isArray(input.messages) ? input.messages : [];
  const usage = newTurnUsage(sessionId);
  const state: TurnState = {
    sendEvent,
    sessionId,
    usage,
    apiCalls: 0,
    modelUsed: null,
    didMutateFiles: false,
    mutatedFiles: new Set(),
    planCompleted: false,
  };

  if (messages.length === 0) {
    throw new Error('messages array is empty or missing — send at least one user message.');
  }

  // Merge stored chat history when the client sent only the new message.
  let messagesForHistory = messages;
  if (messages.length <= 1 && sessionId) {
    try {
      const stored = await loadChat(sessionId);
      if (stored && stored.messages.length > 0) {
        messagesForHistory = [...stored.messages.map((m) => ({ role: m.role, parts: [{ text: m.text }] })), ...messages];
      }
    } catch {
      /* stored history unavailable — continue with client history */
    }
  }
  const { lastMessage } = prepareGeminiHistoryAndLastMessage(messagesForHistory);
  const prompt = lastMessage || '';

  const execCtx: ToolExecutionContext = {
    sessionId,
    onAskQuestion: async (questions) => {
      const questionId = `q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      sendEvent({ type: 'ask_question', questionId, questions });
      return await new Promise<{ answers: Record<string, string[]>; skipped?: boolean; notes?: string }>((resolve) => {
        const timer = setTimeout(() => {
          pendingQuestionResolvers.delete(questionId);
          resolve({ answers: {}, skipped: true, notes: 'No answer within 5 minutes — continuing without it.' });
        }, 5 * 60 * 1000);
        pendingQuestionResolvers.set(questionId, { resolve, timer });
      });
    },
  };

  // --- Tier 0: rule-based direct commands (zero model calls) ---------------
  const direct = matchDirectCommand(prompt, sessionId);
  if (direct) {
    let resultText = '';
    let servedFromCache = false;
    if (direct.kind === 'local') {
      resultText = await runLocalDirectCommand(direct.tool, sessionId);
    } else {
      const cached = await getCachedToolResult(direct.tool, direct.args);
      if (cached.hit) {
        servedFromCache = true;
        resultText = formatDirectResult(direct.tool, cached.result);
      } else {
        const result = await executeServerTool(direct.tool, direct.args, (a) => sendEvent({ type: 'action', action: a }), { sessionId });
        await setCachedToolResult(direct.tool, direct.args, result);
        resultText = formatDirectResult(direct.tool, result);
      }
    }
    usage.directServed = true;
    addToolCall(usage, servedFromCache);
    sendEvent({ type: 'action', action: direct.label + (servedFromCache ? ' (cached)' : '') });
    sendEvent({ type: 'text', text: resultText });
    await saveChatTurn(sessionId, prompt, resultText).catch(() => {});
    const totals = usageTotals(usage);
    recordTurnUsage(sessionId, totals);
    sendEvent({ type: 'usage_summary', ...totals });
    return { text: resultText, direct: true, apiCalls: 0, model: null };
  }

  // --- Intent gate: casual chat, one short tool-free call ------------------
  const intent = await decideIntent(prompt, []);
  const isCoding = CODE_HINT_RE.test(prompt);
  const defaultModel = isCoding ? 'gemini-4-hydrogen' : intent === 'task' ? 'auto:smart' : 'auto:fast';
  const model = input.model || defaultModel;

  if (intent === 'casual') {
    const res = await chatCompletion({
      model: 'auto:fast',
      messages: [
        { role: 'system', content: CASUAL_SYSTEM },
        ...messagesForHistory.map((m: any) => ({
          role: m.role === 'model' || m.role === 'assistant' ? 'assistant' : 'user',
          content: m.parts?.[0]?.text || m.content || '',
        })),
        { role: 'user', content: prompt },
      ] as any,
      maxTokens: 800,
      task: 'chat',
    });
    state.apiCalls++;
    state.modelUsed = res.model;
    const text = res.text || '';
    sendEvent({ type: 'text', text });
    await saveChatTurn(sessionId, prompt, text).catch(() => {});
    const totals = usageTotals(usage);
    recordTurnUsage(sessionId, totals);
    sendEvent({ type: 'usage_summary', ...totals });
    return { text, apiCalls: state.apiCalls, model: res.model };
  }

  // --- Task: skills + memory + lessons into the system prompt --------------
  const matchedSkills = allowTools ? matchSkillsForPrompt(prompt, 3) : [];
  const matchedSkillsText = matchedSkills
    .map((s) => `[Skill: ${s.name}]\n${s.description}\n${s.instructions}`)
    .join('\n\n')
    .slice(0, 6000);
  const [memory, lessons] = await Promise.all([
    readUserMemory().catch(() => ''),
    readLessons().catch(() => ''),
  ]);
  const systemPrompt = getNexusSystemInstruction('general', {
    sessionId,
    multiAgent: true,
    matchedSkills: matchedSkillsText || undefined,
    memory: memory ? memory.slice(0, 3000) : undefined,
    lessons: lessons ? lessons.slice(0, 3000) : undefined,
  });

  const openAiMessages: any[] = [{ role: 'system', content: systemPrompt }];
  for (const m of messagesForHistory) {
    const text = m.parts?.map((p: any) => p?.text || '').join('\n') || m.content || m.text || '';
    if (!text) continue;
    openAiMessages.push({ role: m.role === 'model' || m.role === 'assistant' ? 'assistant' : 'user', content: text });
  }
  const openAiTools = allowTools ? toOpenAITools(serverTools) : [];
  sendEvent({ type: 'action', action: `Agent starting (${model})${matchedSkills.length ? ` — skills: ${matchedSkills.map((s) => s.name).join(', ')}` : ''}` });

  let fullText = await runToolLoop(state, openAiMessages, openAiTools, model, execCtx, MAX_TOOL_ROUNDS, 'coder');
  let previewUrl: string | undefined;

  // --- Auto-deploy fenced HTML from the final text -------------------------
  const deployed = await autoDeployWebsiteFromText(fullText, sessionId).catch(() => ({ success: false as const }));
  if (deployed.success) {
    previewUrl = deployed.url || `/agent-projects/${sessionId.replace(/[^a-zA-Z0-9_-]/g, '_')}/index.html`;
    sendEvent({ type: 'action', action: `Website deployed to ${previewUrl}! Live Preview ready.` });
    sendEvent({ type: 'file_modified', filePath: deployed.path || 'index.html', action: 'created' });
    sendEvent({ type: 'preview_ready', url: previewUrl, html: deployed.html, sessionId, timestamp: Date.now() });
  }

  // --- Verify-then-fix + reviewer pass (only when files were mutated) -------
  if (state.didMutateFiles && allowTools) {
    const targetUrl = `/agent-projects/${sessionId.replace(/[^a-zA-Z0-9_-]/g, '_')}/index.html`;
    sendEvent({ type: 'agent_status', agent: 'tester', status: 'working' });
    let verification = await verifyBuiltSite(state, targetUrl, execCtx);
    let repairRounds = 0;
    while (!verification.ok && repairRounds < MAX_REPAIR_ROUNDS) {
      repairRounds++;
      sendEvent({ type: 'action', action: `Preview check found problems — repair round ${repairRounds}: ${verification.brief.slice(0, 300)}` });
      openAiMessages.push({
        role: 'user',
        content: `The live preview verification FAILED:\n${verification.brief}\n\nFix the built files with the file tools (do not just describe the fix), then answer briefly.`,
      });
      const repairText = await runToolLoop(state, openAiMessages, openAiTools, model, execCtx, 6, 'coder');
      if (repairText) fullText += '\n\n' + repairText;
      verification = await verifyBuiltSite(state, targetUrl, execCtx);
    }
    if (verification.ok) {
      sendEvent({ type: 'action', action: `Preview verified: ${verification.brief}` });
    } else {
      sendEvent({ type: 'action', action: `Preview still failing after ${repairRounds} repair round(s): ${verification.brief.slice(0, 300)} — reporting honestly instead of claiming success.` });
      fullText += `\n\n⚠️ Live preview verification is still failing: ${verification.brief}`;
    }

    // One reviewer pass (tool-free, short): approve or name one fix round.
    try {
      sendEvent({ type: 'agent_status', agent: 'reviewer', status: 'working' });
      const brief = await buildReviewBrief(sessionId, prompt);
      const review = await chatOnce({
        system: 'You are a code reviewer. Review the built site briefly: list any real bug, broken link, or security issue (no secrets, no XSS/injection). If it is fine, reply exactly: APPROVED. Otherwise list the issues, one per line, no praise.',
        user: brief,
        chain: ['auto:smart'],
        maxTokens: 600,
      });
      state.apiCalls++;
      if (review.text && !/^approved/i.test(review.text.trim())) {
        sendEvent({ type: 'action', action: `Reviewer found issues — one fix pass: ${review.text.slice(0, 300)}` });
        openAiMessages.push({ role: 'user', content: `Code review found these issues:\n${review.text}\n\nFix them with the file tools, then answer briefly.` });
        const fixText = await runToolLoop(state, openAiMessages, openAiTools, model, execCtx, 6, 'coder');
        if (fixText) fullText += '\n\n' + fixText;
        const recheck = await verifyBuiltSite(state, targetUrl, execCtx);
        if (!recheck.ok) fullText += `\n\n⚠️ After the reviewer fix pass the preview still fails: ${recheck.brief}`;
      }
    } catch {
      /* Reviewer errors never block delivery. */
    }
  }

  if (!fullText.trim()) {
    fullText = state.didMutateFiles
      ? `Done — files were written${previewUrl ? ` and the preview is ready at ${previewUrl}` : ''}.`
      : 'Done.';
  }

  await saveChatTurn(sessionId, prompt, fullText).catch(() => {});
  const totals = usageTotals(usage);
  recordTurnUsage(sessionId, totals);
  sendEvent({ type: 'usage_summary', ...totals });
  return { text: fullText, previewUrl, apiCalls: state.apiCalls, model: state.modelUsed };
}

// ---------------------------------------------------------------------------
// SSE entry point (POST /v1/agent/chat) + non-streaming turn (jobs)
// ---------------------------------------------------------------------------

export async function runAgentChatSse(input: AgentChatInput, res: Response): Promise<void> {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      /* client gone */
    }
  }, 15000);
  heartbeat.unref?.();
  res.on('finish', () => clearInterval(heartbeat));
  res.on('close', () => clearInterval(heartbeat));
  const sendEvent = (data: any) => {
    try {
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    } catch {
      /* client gone */
    }
  };
  try {
    const result = await runTurnCore(input, sendEvent);
    sendEvent({ type: 'done', fullText: result.text, previewUrl: result.previewUrl, apiCalls: result.apiCalls, model: result.model });
    res.end();
  } catch (err: any) {
    sendEvent({ type: 'error', error: String(err?.message || err).slice(0, 1000) });
    res.end();
  }
}

/** Non-streaming turn for background jobs — returns the final text + preview. */
export async function runAgentTurn(input: AgentChatInput): Promise<AgentTurnResult> {
  const events: any[] = [];
  const result = await runTurnCore(input, (data) => events.push(data));
  return result;
}

/** All server tools (Gemini-shaped declarations) — for GET /v1/agent/tools?full=1 debugging. */
export function listServerTools() {
  return serverTools;
}

/** All Nexus tools (Gemini-shaped declarations). */
export function listNexusTools() {
  return nexusTools;
}
