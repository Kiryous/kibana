/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { createBadRequestError, createForbiddenError } from '@kbn/agent-builder-common';
import type { WorkflowsScopedClient } from '@kbn/workflows-management-plugin/server';
import { WorkflowForbiddenError } from '@kbn/workflows-management-plugin/server';

export const validateWorkflowId = async ({
  workflowsClient,
  workflowId,
  spaceId,
}: {
  workflowsClient: WorkflowsScopedClient;
  workflowId: string;
  spaceId: string;
}) => {
  const workflow = await workflowsClient
    .getWorkflow(workflowId, spaceId)
    .catch((error: unknown) => {
      if (error instanceof WorkflowForbiddenError) {
        throw createForbiddenError(
          `Unauthorized to reference workflow '${workflowId}'. ${error.message}`
        );
      }
      throw error;
    });
  if (!workflow) {
    throw createBadRequestError(`Workflow '${workflowId}' not found`);
  }
};
