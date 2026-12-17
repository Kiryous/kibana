/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { KibanaRequest } from '@kbn/core/server';
import type { SecurityPluginStart } from '@kbn/security-plugin-types-server';
import type {
  ValidateWorkflowResponseDto,
  WorkflowDetailDto,
  WorkflowExecutionDto,
  WorkflowExecutionListDto,
  WorkflowListDto,
} from '@kbn/workflows';
import {
  WorkflowsManagementApiActions,
  WorkflowsManagementOperationPrivileges,
} from '@kbn/workflows';
import {
  assertCanReadManagedWorkflow,
  assertCanReadManagedWorkflowExecution,
  canReadManagedWorkflowExecutions,
  resolveAuthorizedManagedFilter,
} from '../api/routes/utils/route_security';
import type { WorkflowManagementAuditLog } from '../api/routes/utils/workflow_audit_logging';
import { WorkflowPrivilegeForbiddenError } from '../api/workflow_privilege_forbidden_error';
import type {
  ExecuteWorkflowParams,
  ExecuteWorkflowResult,
  GetWorkflowsParams,
  WorkflowsManagementApi,
} from '../api/workflows_management_api';
import type { SearchWorkflowExecutionsParams } from '../api/workflows_management_service';

export type WorkflowsOperation = keyof typeof WorkflowsManagementOperationPrivileges;

export type WorkflowsAuthorizedOperations = Readonly<Record<WorkflowsOperation, boolean>>;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** Execute params without `request`: the client always runs as its own request. */
export type WorkflowsScopedExecuteWorkflowParams = DistributiveOmit<
  ExecuteWorkflowParams,
  'request'
>;

export interface WorkflowsScopedTestStepParams {
  workflowYaml: string;
  stepId: string;
  workflowId?: string;
  executionContext?: Record<string, unknown>;
  contextOverride: Record<string, unknown>;
  spaceId: string;
}

/**
 * Workflows client bound to a request. Every method enforces the same Workflows
 * privileges as the matching public HTTP route, so callers outside the routes
 * (e.g. Agent Builder) do not re-implement the privilege rules.
 */
export interface WorkflowsScopedClient {
  /** Requires `read`; managed workflows also require `readManaged`. */
  getWorkflow(id: string, spaceId: string): Promise<WorkflowDetailDto | null>;
  /** Requires `read`; execution history is only included with `readExecution`. */
  getWorkflows(
    params: GetWorkflowsParams,
    spaceId: string,
    options?: { includeExecutionHistory?: boolean }
  ): Promise<WorkflowListDto>;
  /** Requires `read`, like the validate route. */
  validateWorkflow(yaml: string, spaceId: string): Promise<ValidateWorkflowResponseDto>;
  /** Requires `execute`, for saved and inline workflows alike. */
  executeWorkflow(params: WorkflowsScopedExecuteWorkflowParams): Promise<ExecuteWorkflowResult>;
  /** Requires `execute`; returns the test execution id. */
  testStep(params: WorkflowsScopedTestStepParams): Promise<string>;
  /** Requires `readExecution`; managed executions also require `readManagedExecution`. */
  getWorkflowExecution(
    executionId: string,
    spaceId: string,
    options?: { includeInput?: boolean; includeOutput?: boolean; omitStepExecutions?: boolean }
  ): Promise<WorkflowExecutionDto | null>;
  /** Requires `readExecution`; managed executions also require `readManagedExecution`. */
  getWorkflowExecutions(
    params: SearchWorkflowExecutionsParams,
    spaceId: string
  ): Promise<WorkflowExecutionListDto>;
  /** Resolves which Workflows operations the request may perform in the space. */
  getAuthorizedOperations(spaceId: string): Promise<WorkflowsAuthorizedOperations>;
}

type AuthzResult = Readonly<Record<WorkflowsManagementApiActions, boolean>>;

interface WorkflowsScopedClientDeps {
  api: WorkflowsManagementApi;
  audit: WorkflowManagementAuditLog;
  getSecurity: () => Promise<SecurityPluginStart | undefined>;
}

const API_ACTIONS = Object.values(WorkflowsManagementApiActions);

const OPERATIONS = Object.keys(WorkflowsManagementOperationPrivileges) as WorkflowsOperation[];

const isOperationAuthorized = (authzResult: AuthzResult, operation: WorkflowsOperation): boolean =>
  WorkflowsManagementOperationPrivileges[operation].every((action) => authzResult[action]);

class WorkflowsScopedClientImpl implements WorkflowsScopedClient {
  private readonly authzBySpace = new Map<string, Promise<AuthzResult>>();

  constructor(
    private readonly request: KibanaRequest,
    private readonly deps: WorkflowsScopedClientDeps
  ) {}

  public async getWorkflow(id: string, spaceId: string): Promise<WorkflowDetailDto | null> {
    const { api, audit } = this.deps;
    try {
      const authzResult = await this.assertAuthorized(spaceId, 'read');
      const workflow = await api.getWorkflow(id, spaceId);
      if (!workflow) {
        audit.logWorkflowAccessed(this.request, { id, error: new Error('Workflow not found') });
        return null;
      }
      assertCanReadManagedWorkflow({ authzResult }, workflow);
      audit.logWorkflowAccessed(this.request, { id });
      return workflow;
    } catch (error) {
      audit.logWorkflowAccessed(this.request, { id, error });
      throw error;
    }
  }

  public async getWorkflows(
    params: GetWorkflowsParams,
    spaceId: string,
    options?: { includeExecutionHistory?: boolean }
  ): Promise<WorkflowListDto> {
    const authzResult = await this.assertAuthorized(spaceId, 'read');
    const managedFilter = resolveAuthorizedManagedFilter({ authzResult }, params.managedFilter);
    const includeExecutionHistory =
      options?.includeExecutionHistory === true &&
      authzResult[WorkflowsManagementApiActions.readExecution];

    return this.deps.api.getWorkflows({ ...params, managedFilter }, spaceId, {
      includeExecutionHistory,
      includeManagedExecutionHistory: canReadManagedWorkflowExecutions({ authzResult }),
    });
  }

  public async validateWorkflow(
    yaml: string,
    spaceId: string
  ): Promise<ValidateWorkflowResponseDto> {
    await this.assertAuthorized(spaceId, 'read');
    return this.deps.api.validateWorkflow(yaml, spaceId, this.request);
  }

  public async executeWorkflow(
    params: WorkflowsScopedExecuteWorkflowParams
  ): Promise<ExecuteWorkflowResult> {
    const { api, audit } = this.deps;
    const { workflowId } = params;
    const isInline = 'yaml' in params && params.yaml !== undefined;
    const logExecution = (result: { executionId?: string; error?: unknown }) =>
      isInline
        ? audit.logWorkflowTest(this.request, {
            workflowExecutionId: result.executionId ?? '',
            workflowId,
            error: result.error,
          })
        : audit.logWorkflowRun(this.request, {
            workflowId: workflowId ?? '',
            executionId: result.executionId,
            error: result.error,
          });

    try {
      await this.assertAuthorized(params.spaceId, 'execute');
      const result = await api.executeWorkflow({ ...params, request: this.request });
      logExecution({ executionId: result.workflowExecutionId });
      return result;
    } catch (error) {
      logExecution({ error });
      throw error;
    }
  }

  public async testStep({
    workflowYaml,
    stepId,
    workflowId,
    executionContext,
    contextOverride,
    spaceId,
  }: WorkflowsScopedTestStepParams): Promise<string> {
    const { api, audit } = this.deps;
    try {
      await this.assertAuthorized(spaceId, 'execute');
      const workflowExecutionId = await api.testStep(
        workflowYaml,
        stepId,
        workflowId,
        executionContext,
        contextOverride,
        spaceId,
        this.request
      );
      audit.logWorkflowStepTest(this.request, { stepId, workflowExecutionId, workflowId });
      return workflowExecutionId;
    } catch (error) {
      audit.logWorkflowStepTest(this.request, {
        stepId,
        workflowExecutionId: '',
        workflowId,
        error,
      });
      throw error;
    }
  }

  public async getWorkflowExecution(
    executionId: string,
    spaceId: string,
    options?: { includeInput?: boolean; includeOutput?: boolean; omitStepExecutions?: boolean }
  ): Promise<WorkflowExecutionDto | null> {
    const authzResult = await this.assertAuthorized(spaceId, 'readExecution');
    const execution = await this.deps.api.getWorkflowExecution(executionId, spaceId, options);
    if (!execution) {
      return null;
    }
    assertCanReadManagedWorkflowExecution({ authzResult }, execution);
    return execution;
  }

  public async getWorkflowExecutions(
    params: SearchWorkflowExecutionsParams,
    spaceId: string
  ): Promise<WorkflowExecutionListDto> {
    const { api } = this.deps;
    const authzResult = await this.assertAuthorized(spaceId, 'readExecution');

    if (params.workflowId) {
      const workflow = await api.getWorkflow(params.workflowId, spaceId);
      assertCanReadManagedWorkflowExecution({ authzResult }, workflow);
      return api.getWorkflowExecutions(params, spaceId);
    }

    // Cross-workflow searches cannot filter on the workflow's managed flag, so drop
    // managed executions from the page when the caller cannot read them.
    const result = await api.getWorkflowExecutions(params, spaceId);
    if (canReadManagedWorkflowExecutions({ authzResult })) {
      return result;
    }
    return { ...result, results: result.results.filter(({ managed }) => managed !== true) };
  }

  public async getAuthorizedOperations(spaceId: string): Promise<WorkflowsAuthorizedOperations> {
    const authzResult = await this.getAuthzResult(spaceId);
    return Object.fromEntries(
      OPERATIONS.map((operation) => [operation, isOperationAuthorized(authzResult, operation)])
    ) as WorkflowsAuthorizedOperations;
  }

  private async assertAuthorized(
    spaceId: string,
    operation: WorkflowsOperation
  ): Promise<AuthzResult> {
    const authzResult = await this.getAuthzResult(spaceId);
    if (!isOperationAuthorized(authzResult, operation)) {
      throw new WorkflowPrivilegeForbiddenError(operation);
    }
    return authzResult;
  }

  /** Checks every Workflows API action once per space and reuses the result for later calls. */
  private getAuthzResult(spaceId: string): Promise<AuthzResult> {
    const cached = this.authzBySpace.get(spaceId);
    if (cached) {
      return cached;
    }
    const pending = this.checkPrivileges(spaceId);
    this.authzBySpace.set(spaceId, pending);
    pending.catch(() => this.authzBySpace.delete(spaceId));
    return pending;
  }

  private async checkPrivileges(spaceId: string): Promise<AuthzResult> {
    const security = await this.deps.getSecurity();
    // Without the security plugin there is no privilege model to enforce.
    if (!security || !security.authz.mode.useRbacForRequest(this.request)) {
      return Object.fromEntries(API_ACTIONS.map((action) => [action, true])) as AuthzResult;
    }

    const { actions } = security.authz;
    const { privileges } = await security.authz
      .checkPrivilegesWithRequest(this.request)
      .atSpace(spaceId, { kibana: API_ACTIONS.map((action) => actions.api.get(action)) });
    const granted = new Set(
      privileges.kibana.filter(({ authorized }) => authorized).map(({ privilege }) => privilege)
    );

    return Object.fromEntries(
      API_ACTIONS.map((action) => [action, granted.has(actions.api.get(action))])
    ) as AuthzResult;
  }
}

/** Creates the factory behind `getScopedClient(request)`. */
export const createWorkflowsScopedClientFactory =
  (deps: WorkflowsScopedClientDeps) =>
  (request: KibanaRequest): WorkflowsScopedClient =>
    new WorkflowsScopedClientImpl(request, deps);
