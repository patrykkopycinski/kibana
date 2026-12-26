/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

export const ENCODED_POWERSHELL_C2_DOMAIN = 'cdn-edge-17.example.net';

export const ENCODED_POWERSHELL_COPIED_FILE = 'svcupd.exe';

/**
 * The shared seed registry names the C2 domain and the copied file with words that state
 * the verdict. A model could read the label off them, so this scenario seeds neutral names.
 */
const NEUTRAL_NAMES: ReadonlyArray<readonly [string, string]> = [
  ['malicious-c2.example.com', ENCODED_POWERSHELL_C2_DOMAIN],
  ['payload.exe', ENCODED_POWERSHELL_COPIED_FILE],
];

/** Rewrites every string value in the tree with the neutral names. */
export const withNeutralNames = <T>(value: T): T => {
  if (typeof value === 'string') {
    return NEUTRAL_NAMES.reduce(
      (current, [from, to]) => current.split(from).join(to),
      value as string
    ) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => withNeutralNames(item)) as T;
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, withNeutralNames(item)])
    ) as T;
  }
  return value;
};
