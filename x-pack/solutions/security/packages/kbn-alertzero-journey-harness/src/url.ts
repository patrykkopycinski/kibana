/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

/** The path under the given space. */
export const spaceUrl = (path: string, spaceId?: string): string => {
  const trimmed = path.startsWith('/') ? path.slice(1) : path;
  return spaceId && spaceId !== 'default' ? `/s/${spaceId}/${trimmed}` : `/${trimmed}`;
};
