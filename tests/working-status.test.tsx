import React from "react";
import { renderToString } from "ink";
import { expect, it } from "vitest";
import { WorkingStatus } from "../src/components/WorkingStatus.js";

it("puts the action, live usage, and tip on separate rows", () => {
  for (const width of [40, 80]) {
    const output = renderToString(<WorkingStatus
      busy status="Thinking..." runningCount={1} shellJobs={0} tick={0}
      usage="120 input · 30 output · ~$0.0020" tip="Use /context"
    />, { columns: width });
    const lines = output.trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("Thinking...");
    expect(lines[0]).not.toContain("input");
    expect(lines[0]).not.toContain("Tip:");
    expect(lines[1]).toContain("120 input · 30 output");
    expect(lines[2]).toContain("Tip: Use /context");
    expect(lines.every(line => line.length <= width)).toBe(true);
  }
});

it("shows only available rows and keeps background work on the action row", () => {
  const tipOnly = renderToString(<WorkingStatus
    busy status="Editing files" runningCount={1} shellJobs={0} tick={1} tip="Use /tasks"
  />).trim().split("\n");
  expect(tipOnly).toHaveLength(2);
  expect(tipOnly[0]).toContain("Editing files");
  expect(tipOnly[1]).toContain("Tip: Use /tasks");

  const background = renderToString(<WorkingStatus
    busy={false} status="Ready" runningCount={2} shellJobs={1} tick={2}
    usage="old usage" tip="old tip"
  />).trim().split("\n");
  expect(background).toHaveLength(1);
  expect(background[0]).toContain("2 background turns running");
  expect(background[0]).toContain("1 Bash command running");
  expect(background[0]).not.toContain("old usage");
  expect(background[0]).not.toContain("old tip");

  expect(renderToString(<WorkingStatus busy={false} status="Ready" runningCount={0} shellJobs={0} tick={0} />)).toBe("");
});

it.each(['Waiting for approval', 'Waiting for answer', 'Failed'])('keeps actionable status %s visible', status => {
  const output = renderToString(<WorkingStatus busy status={status} runningCount={1} shellJobs={0} tick={1} />);
  expect(output).toContain(status);
});

it('keeps the submitted-answer wait visible over an activity and shows elapsed time', () => {
  const output = renderToString(<WorkingStatus busy status="Answer submitted · waiting for Codex" runningCount={1}
    shellJobs={0} tick={1} hasActivity waitingSince={Date.now() - 65_000} />);
  expect(output).toContain('Answer submitted · waiting for Codex');
  expect(output).toContain('1m 05s');
});

it('shows what the agent is doing in the live label', () => {
  for (const status of ['Running: grep error.log', 'Using Sol…', 'Thinking about different approaches']) {
    const output = renderToString(<WorkingStatus busy status={status} runningCount={1} shellJobs={0} tick={1} />);
    expect(output).toContain(status);
  }
});

it('hides the generic work row when a transcript activity is visible, keeping usage and tips', () => {
  const props = { busy: true, status: 'Running: npm test', runningCount: 1, shellJobs: 0, tick: 0, hasActivity: true };
  expect(renderToString(<WorkingStatus {...props} />)).toBe('');
  const output = renderToString(<WorkingStatus {...props} usage="30 output tokens" tip="Use /context" />);
  expect(output).not.toContain('Working');
  expect(output).toContain('30 output tokens');
  expect(output).toContain('Tip: Use /context');
  expect(renderToString(<WorkingStatus {...props} status="Waiting for approval" />)).toContain('Waiting for approval');
});

it.each(['', 'Working…', 'Working...', 'Working'])('uses a generic fallback for %j', status => {
  expect(renderToString(<WorkingStatus busy status={status} runningCount={1} shellJobs={0} tick={0} />)).toContain('Working');
});

it('renders consolidated session-scoped live status bar with expandable read-only ACP vs stoppable Pace shell details and A09 recovery states', () => {
  const now = 1_000_000;
  const tasks = [
    {
      key: 's1:acp_tool:call-1',
      id: 'call-1',
      sessionId: 's1',
      entityKind: 'acp_tool' as const,
      title: 'npx vitest run',
      startedAt: now - 15_000,
      status: 'running' as const,
      capabilities: { canStopTask: false, canSendInput: false },
      detailLines: ['Running tests...', '14 passed'],
    },
    {
      key: 's1:pace_shell:shell-1',
      id: 'shell-1',
      sessionId: 's1',
      entityKind: 'pace_shell' as const,
      title: 'npm run build',
      startedAt: now - 72_000,
      status: 'running' as const,
      capabilities: { canStopTask: true, canSendInput: false },
      detailLines: ['Compiling TS...'],
    },
  ];

  const collapsed = renderToString(
    <WorkingStatus
      busy
      status="Working"
      runningCount={1}
      shellJobs={1}
      tick={0}
      liveTasks={tasks}
      expanded={false}
      width={100}
      now={now}
    />,
    { columns: 100 },
  );
  expect(collapsed).toContain('npx vitest run · 15s');
  expect(collapsed).toContain('2 running ▸');
  expect(collapsed).toContain('Alt+L details');
  expect(collapsed).not.toContain('Pace-owned · stoppable');

  const expanded = renderToString(
    <WorkingStatus
      busy
      status="Working"
      runningCount={1}
      shellJobs={1}
      tick={0}
      liveTasks={tasks}
      connectionState="stalled"
      expanded={true}
      width={100}
      now={now}
    />,
    { columns: 100 },
  );
  expect(expanded).toContain('Connection stalled waiting for ACP response');
  expect(expanded).toContain('[ACP]');
  expect(expanded).toContain('read-only · Esc×2 cancel turn');
  expect(expanded).toContain('[SHELL]');
  expect(expanded).toContain('Pace-owned · stoppable');
  expect(expanded).toContain('14 passed');
  expect(expanded).toContain('Compiling TS...');
});

it('never represents interrupted, disconnected, or unknown tasks as running', () => {
  const now = 1_000_000;
  const interruptedOnly = renderToString(
    <WorkingStatus
      busy={false}
      status="Interrupted"
      runningCount={0}
      shellJobs={0}
      tick={0}
      connectionState="interrupted"
      liveTasks={[{
        key: 's1:main:acp_tool:call-1',
        id: 'call-1',
        sessionId: 's1',
        entityKind: 'acp_tool',
        title: 'npm test',
        startedAt: now - 5_000,
        status: 'interrupted',
        capabilities: { canStopTask: false, canSendInput: false },
        detailLines: [],
      }]}
      width={100}
      now={now}
    />,
    { columns: 100 },
  );
  expect(interruptedOnly).toContain('Stream interrupted (outcome unknown)');
  expect(interruptedOnly).toContain('1 interrupted');
  expect(interruptedOnly).not.toContain('running');

  const mixedInterruptedAndShell = renderToString(
    <WorkingStatus
      busy={true}
      status="Working"
      runningCount={1}
      shellJobs={1}
      tick={0}
      connectionState="interrupted"
      liveTasks={[
        {
          key: 's1:main:acp_tool:call-1',
          id: 'call-1',
          sessionId: 's1',
          entityKind: 'acp_tool',
          title: 'npm test',
          startedAt: now - 5_000,
          status: 'interrupted',
          capabilities: { canStopTask: false, canSendInput: false },
          detailLines: [],
        },
        {
          key: 's1:main:pace_shell:shell-1',
          id: 'shell-1',
          sessionId: 's1',
          entityKind: 'pace_shell',
          title: 'sleep 10',
          startedAt: now - 3_000,
          status: 'running',
          capabilities: { canStopTask: true, canSendInput: false },
          detailLines: [],
        },
      ]}
      width={100}
      now={now}
    />,
    { columns: 100 },
  );
  expect(mixedInterruptedAndShell).toContain('1 running');
  expect(mixedInterruptedAndShell).not.toContain('2 running');

  const waitingForUser = renderToString(
    <WorkingStatus
      busy={true}
      status="Working"
      runningCount={1}
      shellJobs={0}
      tick={0}
      connectionState="waiting_for_user"
      liveTasks={[{
        key: 's1:main:acp_tool:call-2',
        id: 'call-2',
        sessionId: 's1',
        entityKind: 'acp_tool',
        title: 'npm run dev',
        startedAt: now - 4_000,
        status: 'unknown',
        capabilities: { canStopTask: false, canSendInput: false },
        detailLines: [],
      }]}
      width={100}
      expanded={true}
      now={now}
    />,
    { columns: 100 },
  );
  expect(waitingForUser).toContain('Waiting for input or approval above');
  expect(waitingForUser).toContain('waiting for input');
  expect(waitingForUser).toContain('unknown · Esc×2 cancel turn');
  expect(waitingForUser).not.toContain('1 running');
});
