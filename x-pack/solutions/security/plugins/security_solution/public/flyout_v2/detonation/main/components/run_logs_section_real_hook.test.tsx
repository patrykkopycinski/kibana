/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

/**
 * `run_logs_section.test.tsx` mocks `useDetonationLog`, so it cannot tell which
 * result fields the real hook sets. This file runs the real hook under the real
 * section: the loading line must show while the request is in flight, and the
 * log must arrive as text when it resolves.
 */

import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@kbn/i18n-react';
import { QueryClient, QueryClientProvider } from '@kbn/react-query';
import { detonateApi } from '../../../../detonate_prototype/api/client';
import type { DetonateTask, DetonateTaskLog } from '../../../../../common/detonate_prototype';
import { DETONATE_TERMINAL_WORKER } from '../../../../../common/detonate_prototype';
import {
  DETONATION_RUN_LOGS_BODY_TEST_ID,
  DETONATION_RUN_LOGS_ERROR_TEST_ID,
  DETONATION_RUN_LOGS_LOADING_TEST_ID,
  DETONATION_RUN_LOGS_NOT_AVAILABLE_TEST_ID,
  DETONATION_RUN_LOGS_TAB_EXEC_TEST_ID,
  DETONATION_RUN_LOGS_TAB_SCRIPT_TEST_ID,
  DETONATION_RUN_LOGS_TEST_ID,
} from '../test_ids';
import { RunLogsSection } from './run_logs_section';

jest.mock('../../../../common/lib/kibana', () => ({
  useKibana: () => ({
    services: { http: {}, storage: { get: () => undefined, set: () => undefined } },
  }),
}));
jest.mock('../../../../detonate_prototype/api/client');
// The hook module imports the notifier; the section never submits, so it has nothing to track.
jest.mock('../../../../detonate_prototype/components/detonation_notifier', () => ({
  useTrackDetonation: () => jest.fn(),
}));

const HEADER_TEST_ID = `${DETONATION_RUN_LOGS_TEST_ID}Header`;

/** A request the test completes by hand, so the in-flight state can be observed. */
const deferred = <T,>() => {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve: (value: T) => resolve(value) };
};

/** What the section reads of a run: its id and the two fields that say whether it is over. */
type SectionTask = Pick<DetonateTask, 'id' | 'last_worker_name' | 'last_worker_status'>;

/**
 * A run in the state the section keys on. `finished` is what the task poll
 * reports once the run is over. The in-progress state is a real one from the
 * pipeline: the VM stage has succeeded and the summary is still to come, so
 * a log may exist by now or may not.
 */
const taskInState = (finished: boolean): SectionTask => ({
  id: 'task-1',
  last_worker_name: finished ? DETONATE_TERMINAL_WORKER : 'detonate.workers.stop_vm',
  last_worker_status: 'success',
});

const mountSection = (task: SectionTask) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider>
        <RunLogsSection task={task} />
      </I18nProvider>
    </QueryClientProvider>
  );
  return {
    ...view,
    rerenderTask: (next: SectionTask) =>
      view.rerender(
        <QueryClientProvider client={queryClient}>
          <I18nProvider>
            <RunLogsSection task={next} />
          </I18nProvider>
        </QueryClientProvider>
      ),
  };
};

describe('<RunLogsSection /> with the real useDetonationLog', () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  it('shows the loading line while the log is being read, then the log', async () => {
    const answer = deferred<DetonateTaskLog>();
    jest.mocked(detonateApi.getTaskLog).mockReturnValue(answer.promise);
    mountSection(taskInState(true));

    expect(detonateApi.getTaskLog).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId(HEADER_TEST_ID));

    // In flight: react-query v4 reports this as `isLoading`, the only loading flag the
    // section reads.
    expect(detonateApi.getTaskLog).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId(DETONATION_RUN_LOGS_LOADING_TEST_ID)).toBeInTheDocument();
    expect(screen.queryByTestId(DETONATION_RUN_LOGS_BODY_TEST_ID)).toBeNull();

    await act(async () => {
      answer.resolve({ available: true, log: 'line 1\nline 2', truncated: false });
    });

    // Resolving the promise is not itself a render: react-query notifies on its
    // own schedule, so the settled DOM is an eventual state.
    await waitFor(() =>
      expect(screen.queryByTestId(DETONATION_RUN_LOGS_LOADING_TEST_ID)).toBeNull()
    );
    expect(screen.queryByTestId(DETONATION_RUN_LOGS_ERROR_TEST_ID)).toBeNull();
    // `toHaveTextContent` folds whitespace; the newline itself is part of what
    // "rendered as text" must preserve, so read `textContent`.
    const block = screen.getByTestId(DETONATION_RUN_LOGS_BODY_TEST_ID).querySelector('pre');
    expect(block?.textContent).toBe('line 1\nline 2');
  });

  it('reads nothing while the section is collapsed', () => {
    jest.mocked(detonateApi.getTaskLog).mockResolvedValue({
      available: true,
      log: 'line',
      truncated: false,
    });
    mountSection(taskInState(true));

    expect(detonateApi.getTaskLog).not.toHaveBeenCalled();
  });

  it('re-reads a log the sandbox had not written once the run finishes, while the flyout stays open', async () => {
    jest.mocked(detonateApi.getTaskLog).mockResolvedValue({ available: false });
    const { rerenderTask } = mountSection(taskInState(false));
    fireEvent.click(screen.getByTestId(HEADER_TEST_ID));

    await waitFor(() =>
      expect(screen.getByTestId(DETONATION_RUN_LOGS_NOT_AVAILABLE_TEST_ID)).toBeInTheDocument()
    );
    expect(detonateApi.getTaskLog).toHaveBeenCalledTimes(1);

    // The run finishes while the section is open, and the sandbox has written the log by now.
    jest.mocked(detonateApi.getTaskLog).mockResolvedValue({
      available: true,
      log: 'written after completion',
      truncated: false,
    });
    rerenderTask(taskInState(true));

    await waitFor(() =>
      expect(screen.queryByTestId(DETONATION_RUN_LOGS_NOT_AVAILABLE_TEST_ID)).toBeNull()
    );
    expect(
      screen.getByTestId(DETONATION_RUN_LOGS_BODY_TEST_ID).querySelector('pre')?.textContent
    ).toBe('written after completion');
    expect(detonateApi.getTaskLog).toHaveBeenCalledTimes(2);

    // Nothing polls: left open and idle, the finished run's log is read no further time.
    const settled = screen
      .getByTestId(DETONATION_RUN_LOGS_BODY_TEST_ID)
      .querySelector('pre')?.textContent;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(detonateApi.getTaskLog).toHaveBeenCalledTimes(2);
    expect(
      screen.getByTestId(DETONATION_RUN_LOGS_BODY_TEST_ID).querySelector('pre')?.textContent
    ).toBe(settled);
  });

  it('re-reads a log the sandbox had not written when its tab is selected again', async () => {
    // The script log is not written; the exec log is. Both are read once on first selection.
    jest
      .mocked(detonateApi.getTaskLog)
      .mockImplementation((_http, _taskId, logType) =>
        Promise.resolve(
          logType === 'exec'
            ? { available: true, log: 'exec line', truncated: false }
            : { available: false }
        )
      );
    mountSection(taskInState(false));
    fireEvent.click(screen.getByTestId(HEADER_TEST_ID));
    await waitFor(() =>
      expect(screen.getByTestId(DETONATION_RUN_LOGS_NOT_AVAILABLE_TEST_ID)).toBeInTheDocument()
    );
    fireEvent.click(screen.getByTestId(DETONATION_RUN_LOGS_TAB_EXEC_TEST_ID));
    await waitFor(() =>
      expect(
        screen.getByTestId(DETONATION_RUN_LOGS_BODY_TEST_ID).querySelector('pre')?.textContent
      ).toBe('exec line')
    );
    const readsOf = (type: string) =>
      jest.mocked(detonateApi.getTaskLog).mock.calls.filter(([, , logType]) => logType === type)
        .length;
    expect(readsOf('script')).toBe(1);
    expect(readsOf('exec')).toBe(1);

    // The sandbox has written the script log by now; selecting that tab again asks for it.
    jest.mocked(detonateApi.getTaskLog).mockResolvedValue({
      available: true,
      log: 'script line',
      truncated: false,
    });
    fireEvent.click(screen.getByTestId(DETONATION_RUN_LOGS_TAB_SCRIPT_TEST_ID));
    await waitFor(() =>
      expect(
        screen.getByTestId(DETONATION_RUN_LOGS_BODY_TEST_ID).querySelector('pre')?.textContent
      ).toBe('script line')
    );
    expect(readsOf('script')).toBe(2);

    // A written log is final: going back to the Execution tab reads it no further time.
    fireEvent.click(screen.getByTestId(DETONATION_RUN_LOGS_TAB_EXEC_TEST_ID));
    await waitFor(() =>
      expect(
        screen.getByTestId(DETONATION_RUN_LOGS_BODY_TEST_ID).querySelector('pre')?.textContent
      ).toBe('exec line')
    );
    expect(readsOf('exec')).toBe(1);
  });
});
