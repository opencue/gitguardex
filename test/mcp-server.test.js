const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');

const server = require('../package/gitguardex/src/mcp/server');

test('my_context alone exposes and forwards the opt-in JSON byte budget', () => {
  const collect = require('../package/gitguardex/src/mcp/collect');
  const original = collect.editContext;
  const tools = server.dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).result.tools;
  assert.equal(tools.find((tool) => tool.name === 'my_context').inputSchema.properties.max_bytes.type, 'integer');
  assert.equal(tools.find((tool) => tool.name === 'repo_state').inputSchema.properties.max_bytes, undefined);
  collect.editContext = (args) => args;
  try {
    assert.deepEqual(server.callTool('my_context', { max_bytes: 1000 }), { files: [], includePrs: false, maxBytes: 1000 });
  } finally { collect.editContext = original; }
});

test('initialize returns serverInfo and echoes the protocol version', () => {
  const r = server.dispatch({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  assert.equal(r.id, 1);
  assert.equal(r.result.serverInfo.name, 'gx');
  assert.equal(r.result.protocolVersion, '2024-11-05');
  assert.ok(r.result.capabilities.tools, 'declares tools capability');
});

test('initialize pins the server protocol version even when the client requests another', () => {
  const r = server.dispatch({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2099-01-01' } });
  assert.equal(r.result.protocolVersion, server.PROTOCOL_VERSION, 'server pins its own supported version');
});

test('tools/list returns radar and authenticated messaging tools, each with a schema', () => {
  const r = server.dispatch({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const names = r.result.tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    'ack_agent_message',
    'find_overlap',
    'list_agents',
    'my_context',
    'read_agent_messages',
    'repo_state',
    'send_agent_message',
    'who_owns',
  ]);
  for (const t of r.result.tools) {
    assert.ok(t.description, `${t.name} has a description`);
    assert.equal(t.inputSchema.type, 'object', `${t.name} has an object input schema`);
  }
  assert.ok(
    Buffer.byteLength(JSON.stringify(r.result.tools), 'utf8') <= 6000,
    'the full tool schema must stay within the bounded startup budget',
  );
});

test('my_context batches edit ownership and repo radar while PR lookups stay opt-in', () => {
  const collect = require('../package/gitguardex/src/mcp/collect');
  const originalEditContext = collect.editContext;
  const originalCollectAllAgents = collect.collectAllAgents;
  const calls = [];
  collect.editContext = (args) => {
    calls.push(['editContext', args]);
    return { branch: 'agent/test', otherAgents: [], ownership: [] };
  };
  collect.collectAllAgents = (args) => {
    calls.push(['collectAllAgents', args]);
    return { agents: [], scannedRepos: 0, roots: [], errors: [] };
  };
  try {
    const context = server.callTool('my_context', { files: ['src/a.js', 'src/b.js'] });
    assert.equal(context.branch, 'agent/test');
    server.callTool('list_agents', {});
    assert.deepEqual(calls, [
      ['editContext', { files: ['src/a.js', 'src/b.js'], includePrs: false }],
      ['collectAllAgents', { roots: undefined, includePrs: false, limit: undefined }],
    ]);
  } finally {
    collect.editContext = originalEditContext;
    collect.collectAllAgents = originalCollectAllAgents;
  }
});

test('messaging tools map MCP arguments onto authenticated message operations', () => {
  const message = require('../package/gitguardex/src/agents/message');
  const originals = {
    send: message.sendOrQueueAgentMessage,
    read: message.readAgentInbox,
    ack: message.acknowledgeAgentMessage,
  };
  const calls = [];
  message.sendOrQueueAgentMessage = (repo, options) => {
    calls.push(['send', repo, options]);
    return { ok: true, kind: 'queued' };
  };
  message.readAgentInbox = (repo, options) => {
    calls.push(['read', repo, options]);
    return { ok: true, messages: [] };
  };
  message.acknowledgeAgentMessage = (repo, options) => {
    calls.push(['ack', repo, options]);
    return { ok: true, kind: 'acknowledged' };
  };
  try {
    server.callTool('send_agent_message', {
      session_id: 'target',
      from_session: 'source',
      message: 'hello',
    });
    server.callTool('read_agent_messages', { session_id: 'target' });
    server.callTool('ack_agent_message', { session_id: 'target', message_id: 'message-1' });
    assert.deepEqual(calls, [
      ['send', process.cwd(), {
        sessionId: 'target',
        branch: undefined,
        sourceSessionId: 'source',
        message: 'hello',
      }],
      ['read', process.cwd(), { sessionId: 'target' }],
      ['ack', process.cwd(), { sessionId: 'target', messageId: 'message-1' }],
    ]);
  } finally {
    message.sendOrQueueAgentMessage = originals.send;
    message.readAgentInbox = originals.read;
    message.acknowledgeAgentMessage = originals.ack;
  }
});

test('notifications (no id) produce no response', () => {
  assert.equal(server.dispatch({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
});

test('unknown method returns JSON-RPC method-not-found (-32601)', () => {
  const r = server.dispatch({ jsonrpc: '2.0', id: 9, method: 'bogus/method' });
  assert.equal(r.error.code, -32601);
});

test('tools/call wraps the tool result as JSON text content', () => {
  const r = server.dispatch({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'who_owns', arguments: { file: 'definitely-unclaimed-xyz.txt' } },
  });
  assert.equal(r.id, 3);
  assert.ok(Array.isArray(r.result.content));
  const parsed = JSON.parse(r.result.content[0].text);
  assert.ok('owner' in parsed, 'who_owns result has an owner field');
});

test('a failing tool call comes back as isError, not a thrown rejection', () => {
  const r = server.dispatch({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'nope', arguments: {} } });
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /Unknown tool/);
});

test('serve() reads newline-delimited JSON from stdin and writes responses to stdout', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let out = '';
  output.on('data', (c) => { out += c; });
  const rl = server.serve({ input, output });
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
  input.end();
  await new Promise((resolve) => { output.on('end', resolve); rl.on('close', resolve); setTimeout(resolve, 100); });
  rl.close();
  const first = out.trim().split('\n')[0];
  const msg = JSON.parse(first);
  assert.equal(msg.id, 1);
  assert.equal(msg.result.tools.length, 7);
});

test('serve() reports a malformed line as a JSON-RPC parse error (-32700, id null)', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let out = '';
  output.on('data', (c) => { out += c; });
  const rl = server.serve({ input, output });
  input.write('this is not json\n');
  input.end();
  await new Promise((resolve) => { rl.on('close', resolve); setTimeout(resolve, 100); });
  rl.close();
  const msg = JSON.parse(out.trim().split('\n')[0]);
  assert.equal(msg.id, null);
  assert.equal(msg.error.code, -32700);
});

test('list_agents is a compact radar by default and full records with detail:true', () => {
  // Stub the collector with one synthetic lane so coverage does not depend on
  // the environment having active agent worktrees (CI has none).
  const collect = require('../package/gitguardex/src/mcp/collect');
  const orig = collect.collectAllAgents;
  collect.collectAllAgents = () => ({
    agents: [
      {
        repo: 'r',
        repoPath: '/abs/r',
        branch: 'agent/x/y',
        agent: 'x',
        task: 'do a thing',
        worktree: '/abs/r/.omc/agent-worktrees/r__x__y',
        onPrimaryCheckout: false,
        pushed: true,
        dirty: ['a.js', 'b.js'],
        locks: ['a.js'],
        lastCommit: { date: '2026-06-07T10:00:00.000Z', subject: 'do a thing' },
        pr: { number: 7, url: 'u', state: 'OPEN' },
        prLookupError: null,
        ageDays: 0,
        stale: false,
      },
    ],
    scannedRepos: 1,
    roots: [],
    errors: [],
  });
  const call = (args) =>
    JSON.parse(
      server.dispatch({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'list_agents', arguments: { include_prs: false, ...args } },
      }).result.content[0].text,
    );
  try {
    const slim = call({});
    const full = call({ detail: true });
    assert.equal('worktree' in slim.agents[0], false, 'radar lane drops the worktree path');
    assert.equal(slim.agents[0].dirty, 2, 'radar dirty is a count');
    assert.equal(slim.agents[0].locks, 1, 'radar locks is a count');
    assert.equal(slim.agents[0].pr, 7, 'radar pr collapses to its number');
    assert.equal('worktree' in full.agents[0], true, 'detail keeps the worktree path');
    assert.deepEqual(full.agents[0].dirty, ['a.js', 'b.js'], 'detail keeps the dirty file list');
  } finally {
    collect.collectAllAgents = orig;
  }
});

test('tools/call serializes results compactly (no pretty-print whitespace)', () => {
  const text = server.dispatch({
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: { name: 'my_context', arguments: {} },
  }).result.content[0].text;
  assert.ok(!text.includes('\n'), 'tool result is single-line compact JSON');
});
