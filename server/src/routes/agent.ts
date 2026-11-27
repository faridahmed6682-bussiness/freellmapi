// Agent HTTP surface.
//
// Two routers sharing handler functions:
//   agentRouter      — mounted at /v1/agent, authenticated with the unified
//                      API key (same gate as the /v1 proxy: extractApiToken +
//                      resolveAuth, mirroring proxy.ts's requireInferenceAuth
//                      which is module-private there).
//   agentAdminRouter — mounted at /api/agent behind the dashboard session
//                      (requireAuth, applied at the mount in app.ts). This is
//                      the ONLY surface that executes a single tool directly;
//                      direct tool execution is never exposed on the
//                      unified-key surface.
import { Router, type Request, type Response } from 'express';
import { extractApiToken } from './proxy.js';
import { resolveAuth, invalidApiKeyMessage } from '../lib/system-prompt.js';
import { CODING_SKILLS_REGISTRY } from '../agent/skillsRegistry.js';
import { serverTools, executeServerTool } from '../agent/geminiService.js';
import { nexusTools, executeNexusTool, NEXUS_TOOL_NAMES } from '../agent/nexusTools.js';
import {
  toOpenAITools,
  convertSchemaToJsonSchema,
} from '../agent/tools-openai.js';
import {
  runAgentChatSse,
  resolvePendingQuestion,
} from '../agent/orchestrator.js';

/** Same gate as the /v1 proxy's requireInferenceAuth (private in proxy.ts). */
function requireInferenceAuth(req: Request, res: Response): boolean {
  const token = extractApiToken(req);
  const auth = resolveAuth(token);
  if (!auth) {
    res.status(401).json({ error: { message: invalidApiKeyMessage(token), type: 'authentication_error' } });
    return false;
  }
  return true;
}

function listSkillsHandler(_req: Request, res: Response): void {
  res.json({ skills: CODING_SKILLS_REGISTRY, count: CODING_SKILLS_REGISTRY.length });
}

function listToolsHandler(req: Request, res: Response): void {
  const full = req.query.full === '1' || req.query.full === 'true';
  if (full) {
    const all = [...serverTools, ...nexusTools].map((fn: any) => ({
      type: 'function',
      function: {
        name: fn.name,
        description: fn.description || '',
        parameters: convertSchemaToJsonSchema(fn.parameters),
      },
    }));
    res.json({ tools: all, count: all.length, modelFacing: toOpenAITools(serverTools).length });
    return;
  }
  const tools = toOpenAITools(serverTools);
  res.json({ tools, count: tools.length });
}

export const agentRouter = Router();

agentRouter.post('/chat', (req: Request, res: Response) => {
  if (!requireInferenceAuth(req, res)) return;
  const body = req.body ?? {};
  runAgentChatSse(
    {
      messages: body.messages,
      model: body.model,
      sessionId: body.sessionId,
      allowTools: body.allowTools,
    },
    res,
  ).catch((err: any) => {
    if (!res.headersSent) {
      res.status(500).json({ error: { message: String(err?.message || err), type: 'agent_error' } });
    } else {
      try {
        res.write(`data: ${JSON.stringify({ type: 'error', error: String(err?.message || err).slice(0, 1000) })}\n\n`);
        res.end();
      } catch {
        /* client gone */
      }
    }
  });
});

agentRouter.post('/answer-question', (req: Request, res: Response) => {
  if (!requireInferenceAuth(req, res)) return;
  const body = req.body ?? {};
  const ok = resolvePendingQuestion(String(body.questionId || ''), {
    answers: body.answers,
    skipped: body.skipped,
    notes: body.notes,
  });
  if (!ok) {
    res.status(404).json({ error: { message: 'No pending question with that id (it may have timed out).', type: 'not_found' } });
    return;
  }
  res.json({ ok: true });
});

agentRouter.get('/skills', (req: Request, res: Response) => {
  if (!requireInferenceAuth(req, res)) return;
  listSkillsHandler(req, res);
});

agentRouter.get('/tools', (req: Request, res: Response) => {
  if (!requireInferenceAuth(req, res)) return;
  listToolsHandler(req, res);
});

export const agentAdminRouter = Router();

agentAdminRouter.get('/skills', listSkillsHandler);
agentAdminRouter.get('/tools', listToolsHandler);

// Dashboard chat — same SSE turn as POST /v1/agent/chat, authenticated by the
// dashboard session (requireAuth is applied at the mount in app.ts), so the
// dashboard can run the agent without the unified key. No requireInferenceAuth
// here: the session gate is the auth.
agentAdminRouter.post('/chat', (req: Request, res: Response) => {
  const body = req.body ?? {};
  runAgentChatSse(
    {
      messages: body.messages,
      model: body.model,
      sessionId: body.sessionId,
      allowTools: body.allowTools,
    },
    res,
  ).catch((err: any) => {
    if (!res.headersSent) {
      res.status(500).json({ error: { message: String(err?.message || err), type: 'agent_error' } });
    } else {
      try {
        res.write(`data: ${JSON.stringify({ type: 'error', error: String(err?.message || err).slice(0, 1000) })}\n\n`);
        res.end();
      } catch {
        /* client gone */
      }
    }
  });
});

// Dashboard companion to POST /v1/agent/answer-question: lets a dashboard
// user answer an ask_question turn instead of waiting out the 5-minute
// auto-skip.
agentAdminRouter.post('/answer-question', (req: Request, res: Response) => {
  const body = req.body ?? {};
  const ok = resolvePendingQuestion(String(body.questionId || ''), {
    answers: body.answers,
    skipped: body.skipped,
    notes: body.notes,
  });
  if (!ok) {
    res.status(404).json({ error: { message: 'No pending question with that id (it may have timed out).', type: 'not_found' } });
    return;
  }
  res.json({ ok: true });
});

// Direct single-tool execution — dashboard session only (requireAuth is
// applied at the mount in app.ts). Never exposed on the unified-key surface.
agentAdminRouter.post('/tools/:name', async (req: Request, res: Response) => {
  const name = String(req.params.name || '');
  const body = req.body ?? {};
  const args = (body.args ?? {}) as Record<string, unknown>;
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined;
  const allNames = new Set([...serverTools.map((t: any) => t.name), ...nexusTools.map((t: any) => t.name)]);
  if (!allNames.has(name)) {
    res.status(404).json({ error: { message: `Unknown tool: ${name}`, type: 'not_found' } });
    return;
  }
  try {
    const result = NEXUS_TOOL_NAMES.has(name)
      ? await executeNexusTool(name, args, { sessionId })
      : await executeServerTool(name, args, undefined, {
          sessionId,
          onAskQuestion: async () => {
            throw new Error('ask_question needs an interactive chat turn — use POST /v1/agent/chat instead.');
          },
        });
    res.json({ tool: name, result });
  } catch (err: any) {
    res.status(500).json({ error: { message: String(err?.message || err).slice(0, 1000), type: 'tool_error' } });
  }
});
