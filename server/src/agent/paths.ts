// Agent data paths — single source of truth for where the ported agent layer
// reads/writes. Everything lives under freellmapi's own data home
// (server/data/agent/); the agent never writes outside the repo's data dir.
//
// Layout:
//   server/data/agent/            memory.md, lessons.md, jobs.json,
//                                 nexus-store.json, github-token.enc.json,
//                                 firebase-config.enc.json, chats/
//   server/data/agent/projects/   built sites, one dir per session
//                                 (this is also the file-tool workspace root)
//   server/src/agent/nexusData/   read-only reference catalogs shipped in git
import path from 'path';
import { fileURLToPath } from 'url';

const agentDir = path.dirname(fileURLToPath(import.meta.url));
// server/src/agent -> server/
const serverDir = path.resolve(agentDir, '..', '..');

/** server/data/agent — the agent's data home. */
export const AGENT_DATA_DIR = path.join(serverDir, 'data', 'agent');

/** server/data/agent/projects — built sites + file-tool workspace root. */
export const AGENT_PROJECTS_DIR = path.join(AGENT_DATA_DIR, 'projects');

/**
 * Workspace root for the ported file tools (write_to_file, view_file,
 * grep_search, run_command, ...). It is the agent data dir itself, so a
 * relative path like `projects/<session>/index.html` lands under
 * server/data/agent/projects/ and nothing escapes the data home.
 */
export const WORKSPACE_ROOT = AGENT_DATA_DIR;

/** Read-only reference catalogs shipped with the agent code. */
export const NEXUS_DATA_DIR = path.join(agentDir, 'nexusData');

/** Public URL prefix under which built sites are served (see app.ts). */
export const AGENT_PROJECTS_URL_PREFIX = '/agent-projects';
