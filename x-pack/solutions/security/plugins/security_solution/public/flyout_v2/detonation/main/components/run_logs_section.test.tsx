/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@kbn/i18n-react';
import type { DetonateTask, DetonateTaskLog } from '../../../../../common/detonate_prototype';
import {
  DETONATE_LOG_MAX_CHARS,
  DETONATE_TERMINAL_WORKER,
} from '../../../../../common/detonate_prototype';
import { useDetonationLog } from '../../../../detonate_prototype/hooks/use_detonate';
import {
  DETONATION_RUN_LOGS_BODY_TEST_ID,
  DETONATION_RUN_LOGS_ERROR_TEST_ID,
  DETONATION_RUN_LOGS_LOADING_TEST_ID,
  DETONATION_RUN_LOGS_NOT_AVAILABLE_TEST_ID,
  DETONATION_RUN_LOGS_RETRY_TEST_ID,
  DETONATION_RUN_LOGS_TAB_EXEC_TEST_ID,
  DETONATION_RUN_LOGS_TAB_SCRIPT_TEST_ID,
  DETONATION_RUN_LOGS_TABS_TEST_ID,
  DETONATION_RUN_LOGS_TEST_ID,
  DETONATION_RUN_LOGS_TRUNCATED_TEST_ID,
} from '../test_ids';
import { RunLogsSection } from './run_logs_section';

// One storage instance for the file: a test may seed it (a section remembered
// as open) or read what a toggle wrote.
const storage = { get: jest.fn<unknown, [string]>(), set: jest.fn() };

jest.mock('../../../../common/lib/kibana', () => ({
  useKibana: () => ({ services: { http: {}, storage } }),
}));
jest.mock('../../../../detonate_prototype/hooks/use_detonate');

const HEADER_TEST_ID = `${DETONATION_RUN_LOGS_TEST_ID}Header`;

/** A finished run: the hook is mocked here, so only the id reaches a query. */
const task: Pick<DetonateTask, 'id' | 'last_worker_name' | 'last_worker_status'> = {
  id: 'task-1',
  last_worker_name: DETONATE_TERMINAL_WORKER,
  last_worker_status: 'success',
};

/** Reads as the hook answering with the given log. */
const logAnswer = (log: DetonateTaskLog) => ({ data: log, isLoading: false, isFetching: false });
/** Reads as the hook having failed, as a 502/503 or a timeout would. */
const failedAnswer = () => ({
  error: new Error('The detonation service answered 502.'),
  isLoading: false,
  isError: true,
  isFetching: false,
});
/** Reads as the hook still loading, with nothing answered yet. */
const pendingAnswer = () => ({ data: undefined, isLoading: true, isFetching: true });

const refetch = jest.fn();

const mockLog = (answer: Record<string, unknown>) =>
  jest.mocked(useDetonationLog).mockReturnValue({ refetch, ...answer } as never);

const openSection = () => {
  render(
    <I18nProvider>
      <RunLogsSection task={task} />
    </I18nProvider>
  );
  fireEvent.click(screen.getByTestId(HEADER_TEST_ID));
};

// `querySelector` may find nothing; a missing block should fail here, with the
// test id named, not as an "undefined" elsewhere.
const codeBlock = () => {
  const block = screen.getByTestId(DETONATION_RUN_LOGS_BODY_TEST_ID).querySelector('pre');
  if (!block) {
    throw new Error(`no <pre> inside ${DETONATION_RUN_LOGS_BODY_TEST_ID}`);
  }
  return block;
};

describe('<RunLogsSection />', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    storage.get.mockReturnValue(undefined);
    mockLog(pendingAnswer());
  });

  it('starts collapsed and reads no log until it is opened', () => {
    render(
      <I18nProvider>
        <RunLogsSection task={task} />
      </I18nProvider>
    );
    expect(screen.getByTestId(HEADER_TEST_ID)).toBeInTheDocument();
    expect(screen.queryByTestId(DETONATION_RUN_LOGS_TABS_TEST_ID)).toBeNull();
    expect(useDetonationLog).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId(HEADER_TEST_ID));

    expect(screen.getByTestId(DETONATION_RUN_LOGS_TABS_TEST_ID)).toBeInTheDocument();
    expect(useDetonationLog).toHaveBeenCalledTimes(1);
    expect(useDetonationLog).toHaveBeenCalledWith('task-1', 'script');
  });

  it('ignores a remembered open state: a log is never read because an older flyout left the section open', () => {
    // Every other Overview section restores this map, so "runlogs: true" is what
    // a persisted section would read back.
    storage.get.mockReturnValue({ runlogs: true, rundetails: true });

    render(
      <I18nProvider>
        <RunLogsSection task={task} />
      </I18nProvider>
    );

    expect(screen.queryByTestId(DETONATION_RUN_LOGS_TABS_TEST_ID)).toBeNull();
    expect(useDetonationLog).not.toHaveBeenCalled();
  });

  it('does not remember its own state: opening it writes nothing to the shared key', () => {
    render(
      <I18nProvider>
        <RunLogsSection task={task} />
      </I18nProvider>
    );
    fireEvent.click(screen.getByTestId(HEADER_TEST_ID));

    expect(screen.getByTestId(DETONATION_RUN_LOGS_TABS_TEST_ID)).toBeInTheDocument();
    expect(storage.set).not.toHaveBeenCalled();
  });

  it('shows a loading line while the log is being read', () => {
    mockLog(pendingAnswer());
    openSection();

    expect(screen.getByTestId(DETONATION_RUN_LOGS_LOADING_TEST_ID)).toBeInTheDocument();
    expect(screen.queryByTestId(DETONATION_RUN_LOGS_BODY_TEST_ID)).toBeNull();
  });

  it('renders the log as text, in one preformatted block', () => {
    mockLog(logAnswer({ available: true, log: 'line 1\nline 2\n', truncated: false }));
    openSection();

    // `toHaveTextContent` folds whitespace; the point here is that the newlines survive.
    expect(codeBlock().textContent).toBe('line 1\nline 2\n');
    expect(screen.queryByTestId(DETONATION_RUN_LOGS_NOT_AVAILABLE_TEST_ID)).toBeNull();
  });

  it('renders markup in the log as the characters that spell it, never as an element', () => {
    const log = '<img src=x onerror=alert(1)><script>alert(2)</script>&amp;<b>bold</b>';
    mockLog(logAnswer({ available: true, log, truncated: false }));
    const { container } = render(
      <I18nProvider>
        <RunLogsSection task={task} />
      </I18nProvider>
    );
    fireEvent.click(screen.getByTestId(HEADER_TEST_ID));

    expect(codeBlock()).toHaveTextContent(log);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('b')).toBeNull();
    expect(container.innerHTML).not.toContain('<img');
    expect(container.innerHTML).not.toContain('<script');
  });

  it('shows a note and the first characters only when the log was truncated', () => {
    mockLog(
      logAnswer({
        available: true,
        log: 'x'.repeat(DETONATE_LOG_MAX_CHARS),
        truncated: true,
      })
    );
    openSection();

    expect(screen.getByTestId(DETONATION_RUN_LOGS_TRUNCATED_TEST_ID)).toHaveTextContent(
      'Showing the first 200000 characters'
    );
    expect(codeBlock()).toHaveTextContent('x'.repeat(DETONATE_LOG_MAX_CHARS));
  });

  it('never renders more than the shared ceiling, even if the answer is longer', () => {
    mockLog(
      logAnswer({
        available: true,
        log: 'y'.repeat(DETONATE_LOG_MAX_CHARS + 500),
        truncated: true,
      })
    );
    openSection();

    expect(codeBlock()?.textContent).toHaveLength(DETONATE_LOG_MAX_CHARS);
  });

  it('shows no truncation note for a log that was not truncated', () => {
    mockLog(logAnswer({ available: true, log: 'short', truncated: false }));
    openSection();

    expect(screen.queryByTestId(DETONATION_RUN_LOGS_TRUNCATED_TEST_ID)).toBeNull();
  });

  it('says a log the sandbox has not written is not available, without calling it a failure', () => {
    mockLog(logAnswer({ available: false }));
    openSection();

    const line = screen.getByTestId(DETONATION_RUN_LOGS_NOT_AVAILABLE_TEST_ID);
    expect(line).toHaveTextContent('Not available');
    expect(line.textContent).not.toMatch(/fail|error/i);
    expect(screen.queryByTestId(DETONATION_RUN_LOGS_ERROR_TEST_ID)).toBeNull();
    expect(screen.queryByTestId(DETONATION_RUN_LOGS_BODY_TEST_ID)).toBeNull();
  });

  it('shows an error callout with a retry when the log cannot be read', () => {
    mockLog(failedAnswer());
    openSection();

    expect(screen.getByTestId(DETONATION_RUN_LOGS_ERROR_TEST_ID)).toBeInTheDocument();
    expect(screen.getByTestId(`${DETONATION_RUN_LOGS_ERROR_TEST_ID}__message`)).toHaveTextContent(
      'The log could not be read. Try again, or check that you can access this run.'
    );
    expect(screen.queryByTestId(DETONATION_RUN_LOGS_NOT_AVAILABLE_TEST_ID)).toBeNull();
    expect(screen.queryByTestId(DETONATION_RUN_LOGS_BODY_TEST_ID)).toBeNull();

    fireEvent.click(screen.getByTestId(DETONATION_RUN_LOGS_RETRY_TEST_ID));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('reads the other log when the Execution tab is selected', async () => {
    mockLog(logAnswer({ available: true, log: 'sample output', truncated: false }));
    openSection();

    fireEvent.click(screen.getByTestId(DETONATION_RUN_LOGS_TAB_EXEC_TEST_ID));

    await waitFor(() => expect(useDetonationLog).toHaveBeenLastCalledWith('task-1', 'exec'));
    const requestedTypes = jest.mocked(useDetonationLog).mock.calls.map(([, type]) => type);
    expect(requestedTypes).toEqual(['script', 'exec']);
  });

  it('marks the selected tab and names both tabs', () => {
    openSection();

    expect(screen.getByTestId(DETONATION_RUN_LOGS_TAB_SCRIPT_TEST_ID)).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(screen.getByTestId(DETONATION_RUN_LOGS_TAB_SCRIPT_TEST_ID)).toHaveTextContent(
      'Startup script'
    );
    expect(screen.getByTestId(DETONATION_RUN_LOGS_TAB_EXEC_TEST_ID)).toHaveTextContent('Execution');
    expect(screen.getByTestId(DETONATION_RUN_LOGS_TAB_EXEC_TEST_ID)).toHaveAttribute(
      'aria-selected',
      'false'
    );
  });
});
