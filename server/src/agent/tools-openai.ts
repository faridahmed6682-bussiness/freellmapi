// OpenAI-shaped tool conversion for the agent layer.
//
// The agent's tool declarations are Gemini-shaped (FunctionDeclaration with
// @google/genai `Type` enums). freellmapi's providers speak OpenAI function
// calling, so this converts the 98 declarations into OpenAI
// `{ type: 'function', function: { name, description, parameters } }` tools.
// Ported from the agent's apiOrchestrator.ts (toOpenAITools +
// convertSchemaToJsonSchema + OPENAI_CORE_TOOL_NAMES).
import { Type, type FunctionDeclaration } from '@google/genai';
import type { ChatToolDefinition } from '@freellmapi/shared/types.js';

/** The model-facing tool allow-list (81 names). The full 98 stay available
 *  for the direct-call path; only these are sent to the model.
 *  NOTE: 'schedule' is deliberately NOT here — its implementation only
 *  returns a message and sets no timer (nothing ever fires). Real
 *  scheduling is queue_job + remind (Nexus scheduler). */
export const OPENAI_CORE_TOOL_NAMES = new Set([
  'read_skill',
  'analyze_project',
  'view_file',
  'list_dir',
  'grep_search',
  'find_by_name',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'install_applet_package',
  'compile_applet',
  'lint_applet',
  'run_command',
  'omo_coordinate',
  'debug_error_analysis',
  'code_execution_sandbox',
  'set_up_firebase',
  'deploy_firebase',
  'search_web',
  'webFetch',
  'generate_image',
  'restart_dev_server',
  'ask_question',
  'verify_live_preview',
  'cloudsql_execute_sql',
  'plan',
  'manage_task',
  'git_status',
  'git_diff',
  'read_multiple_files',
  'compute_file_diff',
  'detect_secrets',
  'move',
  'delete_file',
  'delete_dir',
  'install_applet_dependencies',
  'save_memory',
  'read_memory',
  'save_lesson',
  'queue_job',
  'github_push',
  'github_create_repo',
  'github_repos',
  'github_file',
  'github_issues',
  'github_prs',
  'github_create_issue',
  'github_create_pr',
  'github_pull_request',
  'github_actions',
  'github_release',
  'github_code_search',
  'github_import',
  'build_page',
  'build_site',
  'deploy_site',
  'web_search',
  'read_page',
  'generate_image_pollinations',
  'file_grep',
  'local_rag',
  'vector_store',
  'public_api_discovery',
  'free_tier_directory',
  'desh_api',
  'browse_task',
  'browse_job',
  'browse_vision',
  'browse_resume',
  'gmail_list',
  'gmail_search',
  'gmail_send',
  'gmail_draft',
  'calendar_list',
  'calendar_create',
  'drive_list',
  'docs_create',
  'docs_read',
  'remind',
  'goals',
  'scheduled_browse',
]);

/** All Gemini-shaped server tool names (used for the `<tool_call>` text fallback). */
export function knownToolNames(declarations: FunctionDeclaration[]): Set<string> {
  return new Set(declarations.map((t) => t.name).filter((n): n is string => Boolean(n)));
}

export function convertSchemaToJsonSchema(schema: any): any {
  if (!schema || typeof schema !== 'object') return { type: 'object', properties: {} };
  const mapType = (t: any): string => {
    if (!t) return 'string';
    const s = String(t).toUpperCase();
    if (s === 'OBJECT' || t === Type.OBJECT) return 'object';
    if (s === 'ARRAY' || t === Type.ARRAY) return 'array';
    if (s === 'INTEGER' || t === Type.INTEGER) return 'integer';
    if (s === 'NUMBER' || t === Type.NUMBER) return 'number';
    if (s === 'BOOLEAN' || t === Type.BOOLEAN) return 'boolean';
    return 'string';
  };
  const out: any = { type: mapType(schema.type) };
  if (schema.description) out.description = schema.description;
  if (Array.isArray(schema.enum)) out.enum = schema.enum;
  if (schema.properties && typeof schema.properties === 'object') {
    out.properties = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      out.properties[k] = convertSchemaToJsonSchema(v);
    }
  } else if (out.type === 'object') {
    out.properties = {};
  }
  if (schema.items) {
    out.items = convertSchemaToJsonSchema(schema.items);
  }
  if (Array.isArray(schema.required) && schema.required.length > 0) {
    out.required = schema.required;
  }
  return out;
}

/** Convert Gemini-shaped declarations to OpenAI function tools, filtered to the core allow-list. */
export function toOpenAITools(declarations: FunctionDeclaration[]): ChatToolDefinition[] {
  return declarations
    .filter((fn) => fn.name && OPENAI_CORE_TOOL_NAMES.has(fn.name))
    .map((fn) => ({
      type: 'function' as const,
      function: {
        name: fn.name as string,
        description: fn.description || '',
        parameters: convertSchemaToJsonSchema(fn.parameters),
      },
    }));
}
