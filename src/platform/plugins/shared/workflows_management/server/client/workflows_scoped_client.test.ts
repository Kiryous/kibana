/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { httpServerMock } from '@kbn/core-http-server-mocks';
import type { SecurityPluginStart } from '@kbn/security-plugin-types-server';
import { WorkflowsManagementApiActions } from '@kbn/workflows';
import { createWorkflowsScopedClientFactory } from './workflows_scoped_client';
import { ManagedWorkflowExecutionReadForbiddenError } from '../api/managed_workflow_execution_read_error';
import { ManagedWorkflowReadForbiddenError } from '../api/managed_workflow_read_error';
import type { WorkflowManagementAuditLog } from '../api/routes/utils/workflow_audit_logging';
import { WorkflowPrivilegeForbiddenError } from '../api/workflow_privilege_forbidden_error';
import type { WorkflowsManagementApi } from '../api/workflows_management_api';

const { read, readManaged, readExecution, readManagedExecution, execute, create } =
  WorkflowsManagementApiActions;

const createSecurity = (granted: WorkflowsManagementApiActions[]) => {
  const atSpace = jest.fn(async (_spaceId: string, { kibana }: { kibana: string[] }) => ({
    privileges: {
      kibana: kibana.map((privilege) => ({
        privilege,
        authorized: granted.some((action) => `api:${action}` === privilege),
      })),
    },
  }));
  const security = {
    authz: {
      mode: { useRbacForRequest: jest.fn().mockReturnValue(true) },
      actions: { api: { get: (action: string) => `api:${action}` } },
      checkPrivilegesWithRequest: jest.fn().mockReturnValue({ atSpace }),
    },
  };
  return { security, atSpace };
};

const createApi = () => ({
  validateWorkflow: jest.fn().mockResolvedValue({ valid: true, diagnostics: [] }),
  executeWorkflow: jest.fn().mockResolvedValue({ workflowExecutionId: 'exec-1' }),
  testStep: jest.fn().mockResolvedValue('exec-step-1'),
  getWorkflow: jest.fn(),
  getWorkflows: jest.fn().mockResolvedValue({ results: [], total: 0, page: 1, size: 10 }),
  getWorkflowExecution: jest.fn(),
  getWorkflowExecutions: jest.fn(),
});

const createAudit = () => ({
  logWorkflowAccessed: jest.fn(),
  logWorkflowRun: jest.fn(),
  logWorkflowTest: jest.fn(),
  logWorkflowStepTest: jest.fn(),
});

const setup = ({
  granted,
  security,
}: {
  granted?: WorkflowsManagementApiActions[];
  security?: 'disabled';
}) => {
  const api = createApi();
  const audit = createAudit();
  const { security: securityMock, atSpace } = createSecurity(granted ?? []);
  const request = httpServerMock.createKibanaRequest();
  const client = createWorkflowsScopedClientFactory({
    api: api as unknown as WorkflowsManagementApi,
    audit: audit as unknown as WorkflowManagementAuditLog,
    getSecurity: async () =>
      security === 'disabled' ? undefined : (securityMock as unknown as SecurityPluginStart),
  })(request);
  return { api, audit, atSpace, request, client };
};

describe('WorkflowsScopedClient', () => {
  describe('getWorkflow', () => {
    it('returns the workflow and audits the access when the caller holds read', async () => {
      const { api, audit, request, client } = setup({ granted: [read] });
      api.getWorkflow.mockResolvedValue({ id: 'wf-1', managed: false });

      await expect(client.getWorkflow('wf-1', 'default')).resolves.toEqual({
        id: 'wf-1',
        managed: false,
      });
      expect(api.getWorkflow).toHaveBeenCalledWith('wf-1', 'default');
      expect(audit.logWorkflowAccessed).toHaveBeenCalledWith(request, { id: 'wf-1' });
    });

    it('does not read the workflow when the caller lacks read', async () => {
      const { api, audit, request, client } = setup({ granted: [execute] });

      await expect(client.getWorkflow('wf-1', 'default')).rejects.toBeInstanceOf(
        WorkflowPrivilegeForbiddenError
      );
      expect(api.getWorkflow).not.toHaveBeenCalled();
      expect(audit.logWorkflowAccessed).toHaveBeenCalledWith(request, {
        id: 'wf-1',
        error: expect.any(WorkflowPrivilegeForbiddenError),
      });
    });

    it('rejects managed workflows when the caller lacks readManaged', async () => {
      const { api, client } = setup({ granted: [read] });
      api.getWorkflow.mockResolvedValue({ id: 'wf-1', managed: true });

      await expect(client.getWorkflow('wf-1', 'default')).rejects.toBeInstanceOf(
        ManagedWorkflowReadForbiddenError
      );
    });

    it('returns managed workflows when the caller holds readManaged', async () => {
      const { api, client } = setup({ granted: [read, readManaged] });
      api.getWorkflow.mockResolvedValue({ id: 'wf-1', managed: true });

      await expect(client.getWorkflow('wf-1', 'default')).resolves.toEqual({
        id: 'wf-1',
        managed: true,
      });
    });

    it('returns null when the workflow does not exist', async () => {
      const { api, client } = setup({ granted: [read] });
      api.getWorkflow.mockResolvedValue(null);

      await expect(client.getWorkflow('missing', 'default')).resolves.toBeNull();
    });
  });

  describe('getWorkflows', () => {
    it('lists unmanaged workflows by default without execution history', async () => {
      const { api, client } = setup({ granted: [read] });

      await client.getWorkflows({ page: 1, size: 10 }, 'default', {
        includeExecutionHistory: true,
      });

      expect(api.getWorkflows).toHaveBeenCalledWith(
        { page: 1, size: 10, managedFilter: 'unmanaged' },
        'default',
        { includeExecutionHistory: false, includeManagedExecutionHistory: false }
      );
    });

    it('includes execution history when the caller holds readExecution', async () => {
      const { api, client } = setup({ granted: [read, readExecution] });

      await client.getWorkflows({ page: 1, size: 10 }, 'default', {
        includeExecutionHistory: true,
      });

      expect(api.getWorkflows).toHaveBeenCalledWith(expect.anything(), 'default', {
        includeExecutionHistory: true,
        includeManagedExecutionHistory: false,
      });
    });

    it('rejects a managed listing when the caller lacks readManaged', async () => {
      const { api, client } = setup({ granted: [read] });

      await expect(
        client.getWorkflows({ page: 1, size: 10, managedFilter: 'all' }, 'default')
      ).rejects.toBeInstanceOf(ManagedWorkflowReadForbiddenError);
      expect(api.getWorkflows).not.toHaveBeenCalled();
    });
  });

  describe('validateWorkflow', () => {
    it('validates with the client request when the caller holds read', async () => {
      const { api, request, client } = setup({ granted: [read] });

      await client.validateWorkflow('name: wf', 'default');

      expect(api.validateWorkflow).toHaveBeenCalledWith('name: wf', 'default', request);
    });

    it('does not validate when the caller lacks read', async () => {
      const { api, client } = setup({ granted: [execute] });

      await expect(client.validateWorkflow('name: wf', 'default')).rejects.toBeInstanceOf(
        WorkflowPrivilegeForbiddenError
      );
      expect(api.validateWorkflow).not.toHaveBeenCalled();
    });
  });

  describe('executeWorkflow', () => {
    it('runs a saved workflow as the client request and audits the run', async () => {
      const { api, audit, request, client } = setup({ granted: [execute] });

      await client.executeWorkflow({ workflowId: 'wf-1', spaceId: 'default', inputs: { a: 1 } });

      expect(api.executeWorkflow).toHaveBeenCalledWith({
        workflowId: 'wf-1',
        spaceId: 'default',
        inputs: { a: 1 },
        request,
      });
      expect(audit.logWorkflowRun).toHaveBeenCalledWith(request, {
        workflowId: 'wf-1',
        executionId: 'exec-1',
        error: undefined,
      });
    });

    it('audits inline runs as workflow tests', async () => {
      const { audit, request, client } = setup({ granted: [execute] });

      await client.executeWorkflow({ yaml: 'name: wf', spaceId: 'default' });

      expect(audit.logWorkflowTest).toHaveBeenCalledWith(request, {
        workflowExecutionId: 'exec-1',
        workflowId: undefined,
        error: undefined,
      });
    });

    it.each([
      ['saved', { workflowId: 'wf-1', spaceId: 'default' }],
      ['inline', { yaml: 'name: wf', spaceId: 'default' }],
    ])('does not run a %s workflow when the caller lacks execute', async (_kind, params) => {
      const { api, client } = setup({ granted: [read] });

      await expect(client.executeWorkflow(params)).rejects.toBeInstanceOf(
        WorkflowPrivilegeForbiddenError
      );
      expect(api.executeWorkflow).not.toHaveBeenCalled();
    });
  });

  describe('testStep', () => {
    const params = {
      workflowYaml: 'name: wf',
      stepId: 'step-1',
      contextOverride: {},
      spaceId: 'default',
    };

    it('tests the step as the client request and audits it', async () => {
      const { api, audit, request, client } = setup({ granted: [execute] });

      await expect(client.testStep(params)).resolves.toBe('exec-step-1');
      expect(api.testStep).toHaveBeenCalledWith(
        'name: wf',
        'step-1',
        undefined,
        undefined,
        {},
        'default',
        request
      );
      expect(audit.logWorkflowStepTest).toHaveBeenCalledWith(request, {
        stepId: 'step-1',
        workflowExecutionId: 'exec-step-1',
        workflowId: undefined,
      });
    });

    it('does not test the step when the caller lacks execute', async () => {
      const { api, client } = setup({ granted: [read] });

      await expect(client.testStep(params)).rejects.toBeInstanceOf(WorkflowPrivilegeForbiddenError);
      expect(api.testStep).not.toHaveBeenCalled();
    });
  });

  describe('getWorkflowExecution', () => {
    it('requires both read and readExecution', async () => {
      const { api, client } = setup({ granted: [readExecution] });

      await expect(client.getWorkflowExecution('exec-1', 'default')).rejects.toBeInstanceOf(
        WorkflowPrivilegeForbiddenError
      );
      expect(api.getWorkflowExecution).not.toHaveBeenCalled();
    });

    it('returns the execution when the caller holds readExecution', async () => {
      const { api, client } = setup({ granted: [read, readExecution] });
      api.getWorkflowExecution.mockResolvedValue({ id: 'exec-1', managed: false });

      await expect(
        client.getWorkflowExecution('exec-1', 'default', { includeOutput: true })
      ).resolves.toEqual({ id: 'exec-1', managed: false });
      expect(api.getWorkflowExecution).toHaveBeenCalledWith('exec-1', 'default', {
        includeOutput: true,
      });
    });

    it('rejects managed executions when the caller lacks readManagedExecution', async () => {
      const { api, client } = setup({ granted: [read, readExecution] });
      api.getWorkflowExecution.mockResolvedValue({ id: 'exec-1', managed: true });

      await expect(client.getWorkflowExecution('exec-1', 'default')).rejects.toBeInstanceOf(
        ManagedWorkflowExecutionReadForbiddenError
      );
    });
  });

  describe('getWorkflowExecutions', () => {
    const page = {
      results: [
        { id: 'exec-1', managed: false },
        { id: 'exec-2', managed: true },
      ],
      total: 2,
      page: 1,
      size: 10,
    };

    it('drops managed executions from cross-workflow searches without readManagedExecution', async () => {
      const { api, client } = setup({ granted: [read, readExecution] });
      api.getWorkflowExecutions.mockResolvedValue(page);

      const result = await client.getWorkflowExecutions({ size: 10 }, 'default');

      expect(result.results).toEqual([{ id: 'exec-1', managed: false }]);
    });

    it('keeps managed executions when the caller holds readManagedExecution', async () => {
      const { api, client } = setup({ granted: [read, readExecution, readManagedExecution] });
      api.getWorkflowExecutions.mockResolvedValue(page);

      const result = await client.getWorkflowExecutions({ size: 10 }, 'default');

      expect(result).toEqual(page);
    });

    it('rejects executions of a managed workflow without readManagedExecution', async () => {
      const { api, client } = setup({ granted: [read, readExecution] });
      api.getWorkflow.mockResolvedValue({ id: 'wf-1', managed: true });

      await expect(
        client.getWorkflowExecutions({ workflowId: 'wf-1' }, 'default')
      ).rejects.toBeInstanceOf(ManagedWorkflowExecutionReadForbiddenError);
      expect(api.getWorkflowExecutions).not.toHaveBeenCalled();
    });
  });

  describe('getAuthorizedOperations', () => {
    it('resolves each operation from the shared operation privileges', async () => {
      const { client } = setup({ granted: [read, execute] });

      const operations = await client.getAuthorizedOperations('default');

      expect(operations).toMatchObject({
        read: true,
        execute: true,
        resumeExecution: true,
        create: false,
        clone: false,
        readExecution: false,
      });
    });

    it('checks privileges once per space', async () => {
      const { atSpace, client } = setup({ granted: [read, create] });

      await client.getAuthorizedOperations('default');
      await client.getAuthorizedOperations('default');
      await client.getAuthorizedOperations('other');

      expect(atSpace).toHaveBeenCalledTimes(2);
      expect(atSpace).toHaveBeenNthCalledWith(1, 'default', expect.anything());
      expect(atSpace).toHaveBeenNthCalledWith(2, 'other', expect.anything());
    });

    it('allows every operation when the security plugin is disabled', async () => {
      const { client } = setup({ security: 'disabled' });

      const operations = await client.getAuthorizedOperations('default');

      expect(Object.values(operations).every(Boolean)).toBe(true);
    });
  });
});
