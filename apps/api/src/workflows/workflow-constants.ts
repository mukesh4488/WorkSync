/** Outbox message type for "run this workflow execution". Handled by the execution step (slice 4). */
export const WORKFLOW_EXECUTION_RUN = 'workflow.execution.run';

export type WorkflowExecutionRunPayload = { executionId: string; workflowId: string };
