/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import React, { useState } from 'react';
import { EuiCodeBlock, EuiTab, EuiTabs, EuiText } from '@elastic/eui';
import { KbnDangerCallout } from '@kbn/ui-callout';
import {
  DETONATE_LOG_MAX_CHARS,
  isDetonationComplete,
} from '../../../../../common/detonate_prototype';
import type { DetonateLogType, DetonateTask } from '../../../../../common/detonate_prototype';
import { useDetonationLog } from '../../../../detonate_prototype/hooks/use_detonate';
import * as i18n from '../../../../detonate_prototype/translations';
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
import { OverviewSection } from './overview_section';

const TAB_LABELS: Readonly<Record<DetonateLogType, string>> = {
  script: i18n.OVERVIEW_RUN_LOGS_TAB_SCRIPT,
  exec: i18n.OVERVIEW_RUN_LOGS_TAB_EXEC,
};

const TAB_TEST_IDS: Readonly<Record<DetonateLogType, string>> = {
  script: DETONATION_RUN_LOGS_TAB_SCRIPT_TEST_ID,
  exec: DETONATION_RUN_LOGS_TAB_EXEC_TEST_ID,
};

const TABS: readonly DetonateLogType[] = ['script', 'exec'];

/**
 * The log of the selected tab. It is mounted only while the section is open
 * (the accordion mounts its children on open), which is the one gate on
 * reading a log: nothing is requested until the analyst opens the section.
 *
 * The text is untrusted sandbox output. `EuiCodeBlock` renders its children
 * through React elements built from a syntax tree and never sets inner HTML,
 * so markup in the log shows up as the characters that spell it.
 */
const RunLog = ({ taskId, logType }: { taskId: string; logType: DetonateLogType }) => {
  const { data, isLoading, isError, refetch, isFetching } = useDetonationLog(taskId, logType);
  // The server already capped the log; slicing here keeps that bound true for
  // any other caller of the hook.
  const log = data?.available ? data.log.slice(0, DETONATE_LOG_MAX_CHARS) : undefined;

  // `isLoading`: react-query v4 has no `isPending` (v5's name for the same state).
  if (isLoading) {
    return (
      <EuiText size="s" color="subdued" data-test-subj={DETONATION_RUN_LOGS_LOADING_TEST_ID}>
        {i18n.OVERVIEW_RUN_LOGS_LOADING}
      </EuiText>
    );
  }

  if (isError) {
    return (
      <KbnDangerCallout
        size="s"
        title={i18n.OVERVIEW_RUN_LOGS_ERROR_TITLE}
        text={i18n.OVERVIEW_RUN_LOGS_ERROR_BODY}
        actionProps={{
          primary: {
            children: i18n.OVERVIEW_RUN_LOGS_RETRY,
            onClick: () => refetch(),
            isLoading: isFetching,
            'data-test-subj': DETONATION_RUN_LOGS_RETRY_TEST_ID,
          },
        }}
        data-test-subj={DETONATION_RUN_LOGS_ERROR_TEST_ID}
      />
    );
  }

  if (!data?.available) {
    return (
      <EuiText size="s" color="subdued" data-test-subj={DETONATION_RUN_LOGS_NOT_AVAILABLE_TEST_ID}>
        {i18n.OVERVIEW_RUN_LOGS_NOT_AVAILABLE}
      </EuiText>
    );
  }

  return (
    <div data-test-subj={DETONATION_RUN_LOGS_BODY_TEST_ID}>
      {data.truncated && (
        <EuiText size="xs" color="subdued" data-test-subj={DETONATION_RUN_LOGS_TRUNCATED_TEST_ID}>
          {i18n.OVERVIEW_RUN_LOGS_TRUNCATED({ count: DETONATE_LOG_MAX_CHARS })}
        </EuiText>
      )}
      <EuiCodeBlock language="text" whiteSpace="pre" overflowHeight={400} isCopyable>
        {log}
      </EuiCodeBlock>
    </div>
  );
};

interface RunLogsSectionProps {
  task: Pick<DetonateTask, 'id' | 'last_worker_name' | 'last_worker_status'>;
}

/**
 * "Logs": the two plain-text logs the sandbox keeps for a run, one tab each.
 * Collapsed by default and never persisted, so no log is read until the
 * section is opened. A failed run keeps its logs, so nothing here looks at
 * the run's success.
 *
 * The run finishing is the one event that can turn "not available" into a
 * log, and selecting a tab mounts that log's tab body. Both go through the
 * hook's mount rule: a log the sandbox had not written is asked for again,
 * one it had written is read no further time.
 */
export const RunLogsSection = ({ task }: RunLogsSectionProps) => {
  const [logType, setLogType] = useState<DetonateLogType>('script');
  const complete = isDetonationComplete(task);

  return (
    <OverviewSection
      sectionId="runlogs"
      title={i18n.OVERVIEW_RUN_LOGS_TITLE}
      defaultExpanded={false}
      persist={false}
      data-test-subj={DETONATION_RUN_LOGS_TEST_ID}
    >
      <EuiTabs size="s" data-test-subj={DETONATION_RUN_LOGS_TABS_TEST_ID}>
        {TABS.map((type) => (
          <EuiTab
            key={type}
            isSelected={logType === type}
            onClick={() => setLogType(type)}
            data-test-subj={TAB_TEST_IDS[type]}
          >
            {TAB_LABELS[type]}
          </EuiTab>
        ))}
      </EuiTabs>
      <RunLog
        key={`${complete ? 'complete' : 'running'}:${logType}`}
        taskId={task.id}
        logType={logType}
      />
    </OverviewSection>
  );
};
