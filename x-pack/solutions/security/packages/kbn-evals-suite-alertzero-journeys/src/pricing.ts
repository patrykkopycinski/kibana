/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { RunRecordInput } from '@kbn/alertzero-journey-harness';
import {
  EIS_MODEL_PRICES,
  getModelPrice,
  getPriceTableVersion,
  getTokenRates,
  PRICE_SNAPSHOT_DATE,
  toModelPriceKey,
} from '@kbn/eis-model-pricing';

/** The price table key of a model id, inference endpoint id or EIS connector id. */
export const modelKeyOf = (model: string): string =>
  toModelPriceKey(model.replace(/^\./, '').replace(/-chat_completion$/, ''));

/**
 * The EIS list price of the model, and what the run record says about it. An unknown model gets no
 * price, so its segments stay `unattributed`.
 */
export const resolvePricing = (model: string) => {
  const key = modelKeyOf(model);
  const price = getModelPrice(key);
  let pricePerMTokens: RunRecordInput['pricePerMTokens'];
  if (price) {
    const { input, output, cachedInput, cacheWrite } = getTokenRates(price, 0);
    pricePerMTokens = {
      input,
      output,
      // As `estimateCostUsd` does: cache traffic without its own price costs the input price.
      cached: cachedInput ?? input,
      cacheWrite: cacheWrite ?? input,
      // Usage is summed over a run's calls, so above this a call may have had the long rates.
      maxInputTokens: price.longContext?.aboveInputTokens,
    };
  }
  return {
    pricePerMTokens,
    record: {
      model: key,
      price_table_version: getPriceTableVersion(EIS_MODEL_PRICES),
      price_snapshot_date: PRICE_SNAPSHOT_DATE,
      prices: pricePerMTokens ?? null,
    },
  };
};
