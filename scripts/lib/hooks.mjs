/**
 * Reqall lifecycle hooks for Cursor.
 *
 * Cursor starts one process per hook, so what a session owes lives in a small
 * file (lib/file-state.mjs). Three facts shape this file:
 *
 * - Cursor documents context from a hook only for sessionStart and
 *   postToolUse. Its agent also takes it from beforeSubmitPrompt and
 *   subagentStart since version 2026.12.15, which is checked before relying on
 *   it; elsewhere a prompt's context waits for the first tool result.
 * - Context over 10,000 characters is dropped whole, not clipped.
 * - The input carries the user's email address, which is never read.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { extractProjectHint, resolveProjectBinding } from './project-policy.mjs';
import { ReqallClient, bindingNote, endSubscription, readSettings, resolveApiUrl, sessionLabel } from './reqall.mjs';
import {
  adopt, beginTurn, bindProject, carryOver, delegateNote, fileNote, mergeTurn, noteReqall, noteWork, reqallCall,
  saveRequest, selectionText, statusText, toolClass, toolPath, turnContext,
} from './session.mjs';
import { openStore } from './file-state.mjs';
import { httpFetch } from './http-fetch.mjs';

const HOST = 'Cursor';
const LIMIT = 9_900;
const labelOf = (id) => sessionLabel('cursor', id);
const text = (value) => (typeof value === 'string' ? value : '');
const STATUS = /^\/reqall-status\b|reqall-status-report/;

export function stateDir(env = process.env) {
  const base = env.XDG_STATE_HOME?.trim() || (process.platform === 'win32' && env.LOCALAPPDATA) || join(homedir(), '.local', 'state');
  return join(base, 'reqall', 'cursor');
}

/** Cursor's agent versions are dates; the editor's (such as 3.2.1) are not, and are not assumed to take early context. */
export const takesEarlyContext = (version) => /^\d{4}\.\d\d\.\d\d/.test(version ?? '') && version.slice(0, 10) >= '2026.12.15';

function workspaceOf(input, env) {
  const root = text(env.CURSOR_PROJECT_DIR) || text(input.workspace_roots?.[0]) || text(input.cwd) || process.cwd();
  return root.replace(/^\/(?=[a-z]:)/i, ''); // /c:/work on Windows
}

function jsonOf(value) {
  try { return JSON.parse(value); } catch { return value; }
}

/** Handle one hook event. Returns the JSON reply, or undefined for none. */
export async function handle(input = {}, { env = process.env, fetch = httpFetch } = {}) {
  const event = text(input.hook_event_name);
  const id = text(input.conversation_id) || text(input.session_id);
  if (!id) return undefined;
  const store = openStore(stateDir(env));
  const client = new ReqallClient({ env, fetch, cache: store.toolCache(resolveApiUrl(env)) });
  const settings = readSettings(env);
  const cwd = workspaceOf(input, env);
  const early = takesEarlyContext(input.cursor_version);

  function bind(state, prompt = '') {
    const chosen = selectionText(prompt);
    state.selected = extractProjectHint(chosen) || state.selected;
    bindProject(state, resolveProjectBinding(cwd, env, chosen, state.selected).name);
  }

  switch (event) {
    case 'sessionStart': {
      store.prune();
      if (settings.autoContext === 'off') return undefined;
      const project = await store.update(id, (state) => { bind(state); return state.project; });
      if (!project) return undefined;
      return { additional_context: bindingNote(project, labelOf(id), HOST) };
    }

    case 'beforeSubmitPrompt': {
      const prompt = text(input.prompt).trim();
      if (STATUS.test(prompt)) {
        const reachable = await client.check({ signal: AbortSignal.timeout(5_000) });
        const report = await store.update(id, (state) => {
          if (!state.project) bind(state);
          return statusText(state, { host: HOST, label: labelOf(id), configured: client.configured, reachable, settings, url: resolveApiUrl(env) });
        });
        return { continue: false, user_message: report ?? 'Reqall: this session is busy; try again in a moment.' }; // shown to the user; no model turn needed
      }
      // The follow-up a save request became is not a new prompt.
      if (!prompt || prompt.startsWith('[reqall]')) return undefined;
      const turn = await store.update(id, (state) => {
        beginTurn(state);
        bind(state, prompt);
        return structuredClone(state);
      });
      if (!turn) return undefined;
      // The lookups run on a copy, so that no other hook waits for them.
      const note = await turnContext(client, turn, { prompt, label: labelOf(id), host: HOST, settings, signal: AbortSignal.timeout(12_000) });
      return store.update(id, (state) => {
        if (!mergeTurn(state, turn)) return undefined;
        const context = [note, state.pending].filter(Boolean).join('\n\n').slice(0, LIMIT);
        state.pending = early ? '' : context;
        return early && context ? { additional_context: context } : undefined;
      });
    }

    case 'postToolUse':
    case 'postToolUseFailure': {
      const tool = text(input.tool_name);
      const args = typeof input.tool_input === 'string' ? jsonOf(input.tool_input) : input.tool_input ?? {};
      const failed = event === 'postToolUseFailure';
      const foreign = Boolean(input.parent_tool_call_id);
      const call = reqallCall(tool, args);
      const path = !failed && ['read', 'edit'].includes(toolClass(tool)) ? toolPath(args) : '';
      let note = Promise.resolve('');
      const pending = await store.update(id, (state) => {
        if (!state.project) bind(state);
        if (call) noteReqall(state, call, input.tool_output, { failed, foreign });
        else noteWork(state, tool, args, { failed });
        // Marks the file as looked up before its first await, so inside the lock; the request itself runs outside it.
        if (path) note = fileNote(client, state, path, { cwd, settings, signal: AbortSignal.timeout(6_000) });
        if (foreign) return '';
        const waiting = state.pending;
        state.pending = '';
        return waiting;
      });
      const context = [await note.catch(() => ''), pending].filter(Boolean).join('\n\n').slice(0, LIMIT);
      return context ? { additional_context: context } : undefined;
    }

    case 'subagentStart': {
      if (!early) return undefined;
      const parent = text(input.parent_conversation_id) || id;
      const state = store.read(parent);
      if (!state.project) bind(state);
      return { permission: 'allow', additional_context: delegateNote(state, labelOf(parent), HOST) };
    }

    case 'subagentStop': {
      // A subagent's tool calls may arrive under its own conversation: move what they left to the parent.
      const parent = text(input.parent_conversation_id) || id;
      const child = text(input.child_conversation_id);
      const own = child && child !== parent && store.has(child) ? store.read(child) : undefined;
      const taken = await store.update(parent, (state) => {
        if (!state.project) bind(state);
        for (const path of Array.isArray(input.modified_files) ? input.modified_files : []) noteWork(state, 'Write', { path });
        if (own) adopt(state, own);
        return true;
      });
      if (own && taken) store.remove(child);
      return undefined;
    }

    case 'stop': {
      if ((input.status && input.status !== 'completed') || settings.autoPersist === 'off' || !store.has(id)) return undefined;
      const request = await store.update(id, (state) => (state.turn && state.project
        ? saveRequest(state, { label: labelOf(id), intervalMin: settings.persistInterval }) : ''));
      return request ? { followup_message: request } : undefined;
    }

    case 'preCompact':
      if (!store.has(id)) return undefined;
      await store.update(id, (state) => {
        state.pending = carryOver(state, labelOf(id)); // for the rest of this turn
        state.restore = true; // and the full context with the next prompt
      });
      return undefined;

    case 'sessionEnd': {
      const { sub } = store.read(id);
      store.remove(id);
      if (sub) await endSubscription(client, { sub, label: labelOf(id), signal: AbortSignal.timeout(2_000) });
      return undefined;
    }

    default:
      return undefined;
  }
}
