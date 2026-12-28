import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openStore } from '../scripts/lib/file-state.mjs';
import { handle, stateDir, takesEarlyContext } from '../scripts/lib/hooks.mjs';
import * as policy from '../scripts/lib/project-policy.mjs';
import * as compiled from '../dist/project-policy.js';
import { fakeReqall, saved, testEnv } from './fake-reqall.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readJson = (path) => JSON.parse(readFileSync(join(ROOT, path), 'utf8'));

/** A Cursor conversation: every call goes through a fresh handler, as in separate processes. */
function session(t, { version = '3.4.0', env = {}, reqall = {} } = {}) {
  const data = mkdtempSync(join(tmpdir(), 'reqall-cursor-test-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const fake = fakeReqall(reqall);
  const options = { env: testEnv({ XDG_STATE_HOME: data, CURSOR_PROJECT_DIR: '/repo', ...env }), fetch: fake.fetch };
  const fire = (event, fields = {}) => handle({
    hook_event_name: event, conversation_id: 'c1', cursor_version: version, workspace_roots: ['/repo'], user_email: 'someone@example.com', ...fields,
  }, options);
  return {
    fake, options, fire,
    say: async (prompt, fields) => (await fire('beforeSubmitPrompt', { prompt, ...fields }))?.additional_context,
    did: async (tool_name, tool_input = {}, tool_output = '{}', fields = {}) => (
      await fire('postToolUse', { tool_name, tool_input, tool_output, ...fields }))?.additional_context,
    stop: async (fields) => (await fire('stop', { status: 'completed', loop_count: 0, ...fields }))?.followup_message,
  };
}

test('the session starts with its project and label', async (t) => {
  const s = session(t);
  const { additional_context: note } = await s.fire('sessionStart', { session_id: 'c1' });
  assert.match(note, /project_name="acme\/widgets".*session_id="cursor:[0-9a-f]{32}"/);
  assert.equal(await session(t, { env: { REQALL_AUTO_CONTEXT: 'off' } }).fire('sessionStart'), undefined);
});

test('prompt context comes with the prompt where Cursor takes it, else with the first tool result', async (t) => {
  assert.equal(takesEarlyContext('2026.12.15-99da7c2'), true);
  for (const version of ['2026.11.30-abc', '3.4.0', undefined]) assert.equal(takesEarlyContext(version), false);
  const cli = session(t, { version: '2026.12.15-99da7c2' });
  assert.match(await cli.say('Add CSV export to widgets'), /#7 spec\/open.*### Procedures/s);
  assert.equal(await cli.did('Grep'), undefined, 'not repeated');
  const editor = session(t);
  assert.equal(await editor.say('Add CSV export to widgets'), undefined);
  const context = await editor.did('Grep');
  assert.match(context, /#7 spec\/open.*### Procedures/s);
  assert.ok(context.length < 10_000, 'Cursor drops anything longer');
  assert.equal(await editor.did('Grep'), undefined, 'delivered once');
});

test('files get a note with their first read or edit', async (t) => {
  const s = session(t, { version: '2026.12.20-x' });
  await s.say('Add CSV export');
  assert.match(await s.did('Read', { path: '/repo/src/export.ts' }), /^\[reqall\] Records about src\/export\.ts/);
  assert.equal(await s.did('Write', { path: '/repo/src/export.ts' }), undefined);
});

test('stop asks once for unsaved work, and only when the turn completed', async (t) => {
  const s = session(t);
  await s.say('Refactor the exporter');
  await s.did('Shell', { command: 'git status' });
  assert.equal(await s.stop(), undefined);
  await s.fire('postToolUseFailure', { tool_name: 'Write', tool_input: { path: 'x.ts' }, error_message: 'no' });
  assert.equal(await s.stop(), undefined, 'a failed edit is not work');
  await s.did('Write', { path: 'a.ts' });
  assert.equal(await s.stop({ status: 'aborted' }), undefined);
  const request = await s.stop();
  assert.match(request, /a\.ts.*reqall-persist/s);
  assert.equal(await s.say(request), undefined, 'the follow-up is not a new prompt');
  assert.equal(await s.stop({ loop_count: 1 }), undefined, 'once');
  await s.did('Write', { path: 'b.ts' });
  await s.did('MCP:remember', { kind: 'work' }, JSON.stringify(saved({ id: 9, kind: 'work', status: 'resolved', title: 'W' })));
  await s.say('Next');
  assert.equal(await s.stop(), undefined, 'saved');
  const off = session(t, { env: { REQALL_AUTO_PERSIST: 'off' } });
  await off.say('Refactor');
  await off.did('Write', { path: 'a.ts' });
  assert.equal(await off.stop(), undefined);
});

test('subagents: the binding goes down, the work comes up', async (t) => {
  const s = session(t, { version: '2026.12.15-99da7c2' });
  await s.say('Refactor');
  const start = await s.fire('subagentStart', { subagent_type: 'generalPurpose', parent_conversation_id: 'c1' });
  assert.equal(start.permission, 'allow');
  assert.match(start.additional_context, /project_name="acme\/widgets"/);
  await s.did('Shell', { command: 'npm run build' }, '{}', { conversation_id: 'child' });
  assert.equal(await s.stop({ conversation_id: 'child' }), undefined);
  await s.fire('subagentStop', { parent_conversation_id: 'c1', child_conversation_id: 'child', modified_files: ['c.ts'] });
  assert.equal(openStore(stateDir(s.options.env)).has('child'), false);
  assert.match(await s.stop(), /c\.ts, npm command/);
  assert.equal(await session(t).fire('subagentStart', {}), undefined, 'nothing an older version could reject');
});

test('compaction hands over what is owed, then the full context', async (t) => {
  const s = session(t);
  await s.say('Implement the exporter');
  await s.did('Write', { path: 'a.ts' });
  await s.fire('preCompact');
  assert.match(await s.did('Grep'), /Not saved yet: a\.ts/);
  await s.say('Continue with it');
  assert.match(await s.did('Grep'), /### Procedures/);
});

test('/reqall-status is answered without a model turn', async (t) => {
  const s = session(t);
  await s.say('Refactor');
  await s.did('Write', { path: 'a.ts' });
  for (const prompt of ['/reqall-status', readFileSync(join(ROOT, 'commands/reqall-status.md'), 'utf8')]) {
    const reply = await s.fire('beforeSubmitPrompt', { prompt });
    assert.equal(reply.continue, false);
    assert.match(reply.user_message, /Project: acme\/widgets.*a\.ts/s);
  }
});

test('state is private, never holds the email or arguments, and goes with the session', async (t) => {
  const s = session(t);
  await s.say('Refactor');
  await s.did('Shell', { command: 'curl -H "Authorization: hunter2" https://x' });
  const dir = stateDir(s.options.env);
  const files = () => readdirSync(dir).filter((name) => !name.startsWith('tools-'));
  assert.equal(files().length, 1);
  if (process.platform !== 'win32') assert.equal(statSync(join(dir, files()[0])).mode & 0o777, 0o600);
  for (const name of readdirSync(dir)) assert.doesNotMatch(readFileSync(join(dir, name), 'utf8'), /hunter2|rq_test|someone@/);
  await s.fire('sessionEnd');
  assert.equal(files().length, 0);
  assert.equal(s.fake.named('unsubscribe_project').length, 1);
  assert.doesNotMatch(JSON.stringify(s.fake.calls), /someone@/);
});

test('without a key or without Reqall the agent is told, and nothing breaks', async (t) => {
  const keyless = session(t, { env: { REQALL_API_KEY: '' } });
  await keyless.say('Refactor');
  assert.match(await keyless.did('Grep'), /Run reqall-context/);
  assert.equal(keyless.fake.calls.length, 0);
  const down = session(t, { reqall: { fail: true } });
  await down.say('Refactor');
  assert.match(await down.did('Grep'), /tell the user that memory was not used/);
});

test('the script runs as Cursor runs it, and fails open', (t) => {
  const data = mkdtempSync(join(tmpdir(), 'reqall-cursor-test-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const run = (input) => spawnSync(process.execPath, [join(ROOT, 'scripts/reqall-hook.mjs')], {
    input, encoding: 'utf8', env: { PATH: process.env.PATH, XDG_STATE_HOME: data },
  });
  assert.match(run(JSON.stringify({ hook_event_name: 'sessionStart', conversation_id: 'x', workspace_roots: [ROOT] })).stdout, /^\{"additional_context"/);
  for (const bad of ['', 'not json', '{}', '[]']) {
    const result = run(bad);
    assert.equal(result.status, 0);
    assert.equal(result.stdout, '');
  }
});

test('the vendored policy and the compiled one agree', () => {
  for (const [url, prompt] of [['', ''], ['', 'project: chosen/one'], ['', 'see a/b']]) {
    const env = { REQALL_PROJECT_NAME: url };
    assert.deepEqual(policy.resolveProjectBinding(ROOT, env, prompt), compiled.resolveProjectBinding(ROOT, env, prompt));
  }
});

test('manifests agree, and hooks point at files in the package', () => {
  assert.equal(readJson('.cursor-plugin/plugin.json').version, readJson('package.json').version);
  const { version, hooks } = readJson('hooks/hooks.json');
  assert.equal(version, 1);
  assert.deepEqual(Object.keys(hooks), ['sessionStart', 'beforeSubmitPrompt', 'postToolUse', 'postToolUseFailure', 'subagentStart', 'subagentStop',
    'preCompact', 'stop', 'sessionEnd']);
  for (const [entry] of Object.values(hooks)) assert.equal(entry.command, 'node "${CURSOR_PLUGIN_ROOT}/scripts/reqall-hook.mjs"');
  assert.deepEqual(readJson('mcp.json').mcpServers.reqall, { url: 'https://www.reqall.net/mcp' }, 'a header would switch off Cursor\'s sign-in');
  for (const file of ['.cursor-plugin', 'commands', 'hooks', 'mcp.json', 'rules', 'scripts', 'skills']) {
    assert.ok(readJson('package.json').files.includes(file) && existsSync(join(ROOT, file)));
  }
});

test('a slow lookup holds up no other hook, and a held lock is never written over', async (t) => {
  const s = session(t);
  const store = openStore(stateDir(s.options.env));
  const { fetch } = s.options;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  s.options.fetch = async (...args) => { await gate; return fetch(...args); };
  const prompt = s.say('Add CSV export');
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  await store.update('c1', (state) => { state.work.push('meanwhile'); });
  release();
  await prompt;
  assert.deepEqual(store.read('c1').work, ['meanwhile']);
  assert.equal(store.read('c1').contextFor, 'acme/widgets');
  const impatient = openStore(stateDir(s.options.env), { waitMs: 30 });
  let done;
  const holder = store.update('c1', () => { done = impatient.update('c1', () => 'ran'); });
  await holder;
  assert.equal(await done, 'ran', 'waits for the lock');
  const lock = readdirSync(stateDir(s.options.env)).find((name) => name.endsWith('.json') && !name.startsWith('tools-')).concat('.lock');
  mkdirSync(join(stateDir(s.options.env), lock));
  assert.equal(await impatient.update('c1', () => 'ran'), undefined);
});

test('a subagent that only ran commands leaves unsaved work with its parent', async (t) => {
  const s = session(t);
  await s.say('Migrate the database');
  await s.did('Shell', { command: 'npm run migrate' }, '{}', { conversation_id: 'child' });
  await s.fire('subagentStop', { parent_conversation_id: 'c1', child_conversation_id: 'child', modified_files: [] });
  assert.match(await s.stop(), /npm command/);
});
