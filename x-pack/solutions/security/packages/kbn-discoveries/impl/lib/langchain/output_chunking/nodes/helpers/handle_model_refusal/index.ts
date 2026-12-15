/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { Logger } from '@kbn/core/server';
import { i18n } from '@kbn/i18n';
import type { ModelRefusalError } from '@kbn/langchain/server';
import { isModelRefusalError } from '@kbn/langchain/server';

import type { BaseGraphState, GraphInsightTypes } from '../../../../../types';

export const getModelRefusalErrorMessage = (error: ModelRefusalError): string =>
  i18n.translate('xpack.discoveries.langchain.outputChunking.modelRefusalErrorMessage', {
    defaultMessage:
      'The model ({model}) refused to complete the response, so generation stopped. Sending fewer alerts or events will not help; if this keeps happening, choose a different model or connector. Details: {details}',
    values: {
      details: error.message,
      model: error.model ?? error.connectorId,
    },
  });

/**
 * Marks the `errors` entry for a refusal that was retried. The entry leaves out the refusal
 * message on purpose: `errors` can end up in the final error when generation later fails for
 * another reason, and the refusal text would make that failure look like a refusal.
 */
export const MODEL_REFUSAL_RETRY_MARKER = 'received a model refusal and retried once';

/**
 * Handles a model refusal (for example a `content_filter` finish) in the generate and refine nodes.
 *
 * A refusal is often a one-off: the same prompt usually completes when it is sent again. So the
 * first refusal in a generation is retried once, and a second refusal ends generation.
 *
 * - Not a refusal: returns `undefined`, so callers keep their usual handling.
 * - First refusal, with an attempt left: returns the entry the caller adds to `errors` before it
 *   retries the same prompt.
 * - Any other refusal: throws, which ends generation.
 */
export const handleModelRefusal = <T extends GraphInsightTypes>({
  error,
  logger,
  nodeName,
  state,
}: {
  error: unknown;
  logger?: Logger;
  nodeName: 'generate' | 'refine';
  state: BaseGraphState<T>;
}): string | undefined => {
  if (!isModelRefusalError(error)) {
    return undefined;
  }

  const { errors, generationAttempts, maxGenerationAttempts } = state;

  // the provider's own refusal text is model output, so it's kept out of the message and logged at debug only:
  logger?.debug(() => `${nodeName} node refusal text: ${error.refusal}`);

  const isFirstRefusal = !errors.some((entry) => entry.includes(MODEL_REFUSAL_RETRY_MARKER));
  const hasAttemptLeft = generationAttempts + 1 < maxGenerationAttempts;

  if (isFirstRefusal && hasAttemptLeft) {
    const retryEntry = `${nodeName} node ${MODEL_REFUSAL_RETRY_MARKER} (attempt ${generationAttempts}, connector: ${error.connectorId})`;
    logger?.warn(retryEntry);

    return retryEntry;
  }

  const message = getModelRefusalErrorMessage(error);

  logger?.warn(
    `${nodeName} node received a model refusal on attempt ${generationAttempts} (connector: ${error.connectorId}); ${message}`
  );

  throw new Error(message);
};
