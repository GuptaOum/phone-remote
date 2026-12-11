import React, { useState, useRef } from 'react';
import { useAuth } from '../context/AuthContext';
import { useDevice } from '../context/DeviceContext';
import { copyText } from '../components/ui';
import { Play, Check, X, Minus, Copy, Loader2, AlertCircle } from 'lucide-react';

const TESTS = [
  { name: 'list_devices', tool: 'list_devices', getArgs: () => ({}) },
  { name: 'get_device_status', tool: 'get_device_status', getArgs: (id) => ({ deviceId: id }) },
  { name: 'get_foreground_app', tool: 'get_foreground_app', getArgs: (id) => ({ deviceId: id }) },
  { name: 'get_ui_tree', tool: 'get_ui_tree', getArgs: (id) => ({ deviceId: id }) },
  { name: 'list_apps', tool: 'list_apps', getArgs: (id) => ({ deviceId: id, filter: 'settings' }) },
  { name: 'list_files', tool: 'list_files', getArgs: (id) => ({ deviceId: id }) },
  { name: 'read_notifications', tool: 'read_notifications', getArgs: (id) => ({ deviceId: id, limit: 3 }) },
  {
    name: 'press_key home',
    tool: 'press_key',
    getArgs: (id) => ({ deviceId: id, key: 'home' }),
  },
];

export default function McpTestPage() {
  const { token } = useAuth();
  const { selectedDeviceId, phoneInfo, e2e } = useDevice();
  const [isRunning, setIsRunning] = useState(false);
  const [results, setResults] = useState(() =>
    TESTS.map((t) => ({
      name: t.name,
      status: 'pending', // 'pending' | 'running' | 'pass' | 'fail'
      detail: '',
      ms: null,
    }))
  );

  const rpcIdRef = useRef(1);

  const callTool = async (name, args) => {
    const res = await fetch('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: rpcIdRef.current++,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });

    if (res.status === 401) {
      throw new Error('Unauthorized - please re-login');
    }

    const body = await res.json();
    if (body.error) throw new Error(body.error.message || 'RPC error');
    const r = body.result || {};
    const text = (r.content || [])
      .filter((c) => c.type === 'text')
      .map((c) => c.text)
      .join('\n');
    if (r.isError) throw new Error(text || 'Tool reported an error');
    return text;
  };

  const handleRunAll = async () => {
    if (isRunning) return;
    setIsRunning(true);

    // Reset results
    const initial = TESTS.map((t) => ({
      name: t.name,
      status: 'pending',
      detail: '',
      ms: null,
    }));
    setResults(initial);

    for (let i = 0; i < TESTS.length; i++) {
      const t = TESTS[i];

      // Mark current as running
      setResults((prev) => {
        const copy = [...prev];
        copy[i] = { ...copy[i], status: 'running' };
        return copy;
      });

      const started = performance.now();
      try {
        const text = await callTool(t.tool, t.getArgs(selectedDeviceId));
        const elapsed = Math.round(performance.now() - started);

        setResults((prev) => {
          const copy = [...prev];
          copy[i] = {
            ...copy[i],
            status: 'pass',
            detail: (text || '(empty response)').slice(0, 300),
            ms: elapsed,
          };
          return copy;
        });
      } catch (e) {
        const elapsed = Math.round(performance.now() - started);
        setResults((prev) => {
          const copy = [...prev];
          copy[i] = {
            ...copy[i],
            status: 'fail',
            detail: e.message || 'Error executing tool',
            ms: elapsed,
          };
          return copy;
        });
      }
    }

    setIsRunning(false);
  };

  const passCount = results.filter((r) => r.status === 'pass').length;
  const failCount = results.filter((r) => r.status === 'fail').length;
  const executedCount = passCount + failCount;
  const mcpUrl = `${window.location.origin}/mcp`;
  // The test goes through /mcp, which a phone in Private mode refuses: running
  // it would only show a column of failures for protection that is working.
  const blocked = !!phoneInfo.privateMode;
  const limits = phoneInfo.privateMode ? 'Private mode is on, so agents using this address cannot reach this phone. The encrypted helper still works.'
    : e2e.required ? 'This phone is paired, so agents using this address cannot see its location.' : '';

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>AI agents</h1>
          <p>Let Claude, or any app that supports MCP, use your phone for you.</p>
        </div>
      </div>

      <section>
        <h2>Connect</h2>
        <div className="copy">
          <code>{mcpUrl}</code>
          <button className="btn" onClick={() => copyText(mcpUrl)}><Copy size={15} /> Copy</button>
        </div>
        <p className="muted">Add this address as a custom connector in your AI app, then sign in with this account.</p>
        <p className="muted">
          With this address the server can read what the agent and your phone send each other. For end-to-end
          encryption, run the <a href="https://github.com/GuptaOum/phone-remote/tree/main/agent#readme" target="_blank" rel="noreferrer">encrypted helper</a> on your computer instead.
        </p>
        {limits && <p className="note"><AlertCircle size={15} /> {limits}</p>}
      </section>

      <section className="section">
        <div className="section-head">
          <h2>Connection test</h2>
          <button className="btn primary" onClick={handleRunAll} disabled={isRunning || !selectedDeviceId || blocked}>
            {isRunning ? <Loader2 size={15} className="spin" /> : <Play size={14} fill="currentColor" />}
            {isRunning ? 'Running…' : 'Run test'}
          </button>
        </div>
        <p className="muted" style={{ marginBottom: 14 }} role="status">
          {!selectedDeviceId ? 'Choose a phone on the overview page first.'
            : blocked ? 'Your phone is in Private mode, so it refuses this test, as it should. To run it, tap the lock in the phone app and turn Private mode off, then turn it back on when you are done. While it is off, agents using the address above can reach your phone.'
            : executedCount > 0 ? `${executedCount} of ${TESTS.length} run: ${passCount} passed, ${failCount} failed.`
            : 'Checks the address above with the tools an agent would use, not the encrypted helper. It only reads, and presses Home once.'}
        </p>
        {!blocked && (
          <ul className="rows">
            {results.map((res) => (
              <li key={res.name} className={res.status}>
                {res.status === 'running' ? <Loader2 size={16} className="spin" />
                  : res.status === 'pass' ? <Check size={16} aria-label="Passed" />
                  : res.status === 'fail' ? <X size={16} aria-label="Failed" />
                  : <Minus size={16} className="muted" />}
                <div className="v">
                  <code>{res.name}</code>
                  {res.detail && <pre>{res.detail}</pre>}
                </div>
                {res.ms !== null && <span className="muted">{res.ms} ms</span>}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
