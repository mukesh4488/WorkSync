import { z } from 'zod';
import { TASK_PRIORITIES, TASK_STATUSES } from './tasks';

// ================================================================================================
// Workflow automation (Phase 10, ADR-031).
//
// A workflow is "WHEN a trigger happens, IF all conditions hold, THEN run the actions in order".
// Everything a workflow can do is on a CLOSED list below. There is no code, no address to call,
// no message to send, and every object has a strict shape (unknown keys are rejected), so a
// stored definition can never carry more than the list allows. The definition is stored as JSON
// and checked against the schema of its `schemaVersion` when it is saved AND again before it runs.
// ================================================================================================

// ----------------------------------------------------------------- Limits

export const WORKFLOW_SCHEMA_VERSION = 1;
export const WORKFLOW_NAME_MIN = 2;
export const WORKFLOW_NAME_MAX = 100;
export const WORKFLOW_DESCRIPTION_MAX = 500;
export const WORKFLOW_MAX_CONDITIONS = 10;
export const WORKFLOW_MAX_ACTIONS = 10;
/** Most automatic comments one workflow may add per run (stops comment floods). */
export const WORKFLOW_MAX_COMMENT_ACTIONS = 3;
export const WORKFLOW_COMMENT_MAX = 2000;
/** A workflow caused by another workflow's change can go this many levels deep, no further. */
export const WORKFLOW_MAX_CHAIN_DEPTH = 3;

// ------------------------------------------------------------ Closed lists

export const WORKFLOW_TRIGGER_TYPES = [
  'task.created',
  'task.status_changed',
  'task.assigned',
  'github.pull_request.merged',
] as const;
export type WorkflowTriggerType = (typeof WORKFLOW_TRIGGER_TYPES)[number];

export const WORKFLOW_CONDITION_TYPES = [
  'task.status_in',
  'task.priority_in',
  'task.has_label',
  'task.is_unassigned',
] as const;
export type WorkflowConditionType = (typeof WORKFLOW_CONDITION_TYPES)[number];

export const WORKFLOW_ACTION_TYPES = [
  'task.set_status',
  'task.set_priority',
  'task.assign',
  'task.add_label',
  'task.add_comment',
] as const;
export type WorkflowActionType = (typeof WORKFLOW_ACTION_TYPES)[number];

export const WORKFLOW_EXECUTION_STATUSES = [
  'QUEUED',
  'RUNNING',
  'SUCCEEDED',
  'FAILED',
  'SKIPPED',
] as const;
export type WorkflowExecutionStatus = (typeof WORKFLOW_EXECUTION_STATUSES)[number];
export const WORKFLOW_STEP_STATUSES = ['SUCCEEDED', 'FAILED', 'SKIPPED'] as const;
export type WorkflowStepStatus = (typeof WORKFLOW_STEP_STATUSES)[number];

// ------------------------------------------------------------- Version 1

const status = z.enum(TASK_STATUSES);
const priority = z.enum(TASK_PRIORITIES);
const uniqueList = <T extends z.ZodType>(item: T, max: number) =>
  z
    .array(item)
    .min(1)
    .max(max)
    .refine((list) => new Set(list).size === list.length, 'Each value can be listed once');

/** What starts a workflow. Optional fields narrow it down; leaving them out means "any". */
export const workflowTriggerSchemaV1 = z.discriminatedUnion('type', [
  z.object({ type: z.literal('task.created') }).strict(),
  z
    .object({
      type: z.literal('task.status_changed'),
      from: status.optional(),
      to: status.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('task.assigned'),
      /** Only when this person is the one assigned. */
      userId: z.uuid().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('github.pull_request.merged'),
      /** Only for this attached repository (a WorkSync repository id, not GitHub's). */
      repositoryId: z.uuid().optional(),
    })
    .strict(),
]);

/** Checks on the task the event is about. All conditions must hold (they are combined with AND). */
export const workflowConditionSchemaV1 = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('task.status_in'),
      statuses: uniqueList(status, TASK_STATUSES.length),
    })
    .strict(),
  z
    .object({
      type: z.literal('task.priority_in'),
      priorities: uniqueList(priority, TASK_PRIORITIES.length),
    })
    .strict(),
  z.object({ type: z.literal('task.has_label'), labelId: z.uuid() }).strict(),
  z.object({ type: z.literal('task.is_unassigned') }).strict(),
]);

/**
 * What a workflow may do, and only this. Every action works on the task of the event, inside the
 * workflow's own scope. The ids here are checked against that scope when the workflow is saved
 * and again every time it runs (a person or label that has since left the scope makes the step
 * fail instead of acting).
 */
export const workflowActionSchemaV1 = z.discriminatedUnion('type', [
  z.object({ type: z.literal('task.set_status'), status }).strict(),
  z.object({ type: z.literal('task.set_priority'), priority }).strict(),
  z.object({ type: z.literal('task.assign'), userId: z.uuid() }).strict(),
  z.object({ type: z.literal('task.add_label'), labelId: z.uuid() }).strict(),
  z
    .object({
      type: z.literal('task.add_comment'),
      /** Plain text only. Posted as an automatic comment, never as a person. */
      text: z
        .string()
        .trim()
        .min(1, 'The comment cannot be empty')
        .max(WORKFLOW_COMMENT_MAX)
        .refine((t) => !t.includes('\u0000'), 'Invalid character'),
    })
    .strict(),
]);

export type WorkflowTrigger = z.infer<typeof workflowTriggerSchemaV1>;
export type WorkflowCondition = z.infer<typeof workflowConditionSchemaV1>;
export type WorkflowAction = z.infer<typeof workflowActionSchemaV1>;

/** Rules that look at the whole definition rather than one part. */
function checkDefinition(
  def: { conditions: WorkflowCondition[]; actions: WorkflowAction[] },
  ctx: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  const count = (type: WorkflowActionType) => def.actions.filter((a) => a.type === type).length;
  def.actions.forEach((action, index) => {
    const key = JSON.stringify(action);
    if (seen.has(key)) {
      ctx.addIssue({
        code: 'custom',
        path: ['actions', index],
        message: 'This action is listed twice',
      });
    }
    seen.add(key);
  });
  // Two different targets for the same field would simply overwrite each other.
  for (const type of ['task.set_status', 'task.set_priority'] as const) {
    if (count(type) > 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['actions'],
        message: `Use "${type}" at most once, the later one would silently overwrite the earlier`,
      });
    }
  }
  if (count('task.add_comment') > WORKFLOW_MAX_COMMENT_ACTIONS) {
    ctx.addIssue({
      code: 'custom',
      path: ['actions'],
      message: `At most ${WORKFLOW_MAX_COMMENT_ACTIONS} comments per workflow`,
    });
  }
  const conditionTypes = def.conditions.map((c) => c.type);
  if (
    new Set(conditionTypes.filter((t) => t !== 'task.has_label')).size !==
    conditionTypes.filter((t) => t !== 'task.has_label').length
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['conditions'],
      message: 'Each kind of condition can be used once (except "has label")',
    });
  }
}

/** The whole behaviour of a workflow, version 1. */
export const workflowDefinitionSchemaV1 = z
  .object({
    trigger: workflowTriggerSchemaV1,
    conditions: z.array(workflowConditionSchemaV1).max(WORKFLOW_MAX_CONDITIONS),
    actions: z
      .array(workflowActionSchemaV1)
      .min(1, 'Add at least one action')
      .max(WORKFLOW_MAX_ACTIONS),
  })
  .strict()
  .superRefine(checkDefinition);
export type WorkflowDefinition = z.infer<typeof workflowDefinitionSchemaV1>;

/** One schema per version. A new version adds an entry; old stored workflows keep validating. */
export const WORKFLOW_DEFINITION_SCHEMAS = {
  1: workflowDefinitionSchemaV1,
} as const;

export type ParsedDefinition =
  { ok: true; definition: WorkflowDefinition } | { ok: false; error: string };

/**
 * Reads a stored definition. Used before a workflow runs, so a row edited by hand, written by an
 * older version or damaged is refused instead of being trusted. Unknown versions are refused.
 */
export function parseWorkflowDefinition(schemaVersion: number, raw: unknown): ParsedDefinition {
  const schema = (WORKFLOW_DEFINITION_SCHEMAS as Record<number, z.ZodType<WorkflowDefinition>>)[
    schemaVersion
  ];
  if (!schema) return { ok: false, error: `Unsupported workflow version ${schemaVersion}` };
  const parsed = schema.safeParse(raw);
  return parsed.success
    ? { ok: true, definition: parsed.data }
    : { ok: false, error: parsed.error.issues.map((i) => i.message).join('; ') };
}

// --------------------------------------------------------------- Requests

const nameSchema = z.string().trim().min(WORKFLOW_NAME_MIN).max(WORKFLOW_NAME_MAX);
const descriptionSchema = z.string().trim().max(WORKFLOW_DESCRIPTION_MAX);

/**
 * Create. `projectId` omitted/null = a workspace-level workflow (it covers the eligible projects
 * of the workspace); set = it covers only that project. New workflows are switched off unless
 * `enabled` is sent. The scope cannot be changed later.
 */
export const createWorkflowSchema = z
  .object({
    name: nameSchema,
    description: descriptionSchema.nullish(),
    workspaceId: z.uuid(),
    projectId: z.uuid().nullish(),
    enabled: z.boolean().default(false),
    trigger: workflowTriggerSchemaV1,
    conditions: z.array(workflowConditionSchemaV1).max(WORKFLOW_MAX_CONDITIONS).default([]),
    actions: z
      .array(workflowActionSchemaV1)
      .min(1, 'Add at least one action')
      .max(WORKFLOW_MAX_ACTIONS),
  })
  .strict()
  .superRefine(checkDefinition);
export type CreateWorkflowInput = z.infer<typeof createWorkflowSchema>;

/** Update. Only these fields; the scope (workspace/project) is deliberately not accepted. */
export const updateWorkflowSchema = z
  .object({
    name: nameSchema.optional(),
    description: descriptionSchema.nullable().optional(),
    enabled: z.boolean().optional(),
    trigger: workflowTriggerSchemaV1.optional(),
    conditions: z.array(workflowConditionSchemaV1).max(WORKFLOW_MAX_CONDITIONS).optional(),
    actions: z.array(workflowActionSchemaV1).min(1).max(WORKFLOW_MAX_ACTIONS).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to change');
export type UpdateWorkflowInput = z.infer<typeof updateWorkflowSchema>;

export const WORKFLOWS_PAGE_DEFAULT = 25;
export const WORKFLOWS_PAGE_MAX = 100;

export const listWorkflowsQuerySchema = z.object({
  workspaceId: z.uuid().optional(),
  projectId: z.uuid().optional(),
  enabled: z.enum(['true', 'false']).optional(),
  /** Archived workflows are hidden unless asked for: 'true' = only archived. */
  archived: z.enum(['true', 'false']).default('false'),
  /** Cursor: the id of the last workflow already shown. Returns the page after it. */
  after: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(WORKFLOWS_PAGE_MAX).default(WORKFLOWS_PAGE_DEFAULT),
});
export type ListWorkflowsQuery = z.infer<typeof listWorkflowsQuerySchema>;

export const listExecutionsQuerySchema = z.object({
  status: z.enum(WORKFLOW_EXECUTION_STATUSES).optional(),
  /** Cursor: the id of the last (oldest) execution already shown. Returns the page after it. */
  before: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(WORKFLOWS_PAGE_MAX).default(WORKFLOWS_PAGE_DEFAULT),
});
export type ListExecutionsQuery = z.infer<typeof listExecutionsQuerySchema>;

/**
 * Dry run: "what would this do for this task?" with no side effects. Give either the id of a
 * saved workflow, or a whole definition (with its scope). The definition is checked by the
 * server and problems come back in the result, not as a request error, so a form can show them.
 * `event` describes the change that would start it (only needed for triggers with options).
 */
export const dryRunWorkflowSchema = z
  .object({
    workflowId: z.uuid().optional(),
    definition: z
      .object({
        workspaceId: z.uuid(),
        projectId: z.uuid().nullish(),
        trigger: z.unknown(),
        conditions: z.unknown().optional(),
        actions: z.unknown(),
      })
      .strict()
      .optional(),
    taskId: z.uuid().optional(),
    event: z
      .object({
        from: z.enum(TASK_STATUSES).optional(),
        to: z.enum(TASK_STATUSES).optional(),
        userId: z.uuid().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((v) => (v.workflowId === undefined) !== (v.definition === undefined), {
    message: 'Send either "workflowId" or "definition"',
  });
export type DryRunWorkflowInput = z.infer<typeof dryRunWorkflowSchema>;

// ------------------------------------------------------------- Pure rules

export interface WorkflowScope {
  workspaceId: string;
  /** Null = the whole workspace. */
  projectId: string | null;
}

/**
 * Does a workflow cover a project? A project-level workflow covers exactly its project; a
 * workspace-level one covers every project of its workspace, and nothing outside it. (The
 * organization is checked separately, by every query.)
 */
export function workflowCoversProject(
  scope: WorkflowScope,
  project: { id: string; workspaceId: string },
): boolean {
  if (project.workspaceId !== scope.workspaceId) return false;
  return scope.projectId === null || scope.projectId === project.id;
}

export interface ChainInfo {
  depth: number;
  ancestorWorkflowIds: readonly string[];
}

export type ChainVerdict = { ok: true } | { ok: false; reason: 'too_deep' | 'repeats' };

/**
 * May `workflowId` run when it was caused by a chain of other workflows? Never more than
 * WORKFLOW_MAX_CHAIN_DEPTH levels, and never a workflow that is already in its own chain.
 * `chain` describes the run that CAUSED this one (depth 0 and no ancestors = caused by a person
 * or an outside event).
 */
export function canChainWorkflow(chain: ChainInfo, workflowId: string): ChainVerdict {
  if (chain.ancestorWorkflowIds.includes(workflowId)) return { ok: false, reason: 'repeats' };
  if (chain.depth + 1 > WORKFLOW_MAX_CHAIN_DEPTH) return { ok: false, reason: 'too_deep' };
  return { ok: true };
}

// ------------------------------------------------------------ Task events

/** The task events that are written to the outbox for workflows (the outbox type = the trigger type). */
export const WORKFLOW_TASK_EVENT_TYPES = [
  'task.created',
  'task.status_changed',
  'task.assigned',
  'github.pull_request.merged',
] as const;
export type WorkflowTaskEventType = (typeof WORKFLOW_TASK_EVENT_TYPES)[number];

/** Who caused a change: a person, or the system (an integration or a workflow). */
export const taskEventActorSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('user'), userId: z.uuid() }),
  z.strictObject({
    kind: z.literal('system'),
    /** e.g. "github" or "workflow". */
    source: z.string().min(1).max(50),
    workflowId: z.uuid().optional(),
    executionId: z.uuid().optional(),
  }),
]);
export type TaskEventActor = z.infer<typeof taskEventActorSchema>;

const taskEventBase = {
  version: z.literal(1),
  organizationId: z.uuid(),
  workspaceId: z.uuid(),
  projectId: z.uuid(),
  taskId: z.uuid(),
  actor: taskEventActorSchema,
  /** The workflows that led to this change. Depth 0 and none = a person or an outside event. */
  chain: z
    .strictObject({
      depth: z
        .number()
        .int()
        .min(0)
        .max(WORKFLOW_MAX_CHAIN_DEPTH + 1),
      ancestorWorkflowIds: z.array(z.uuid()).max(WORKFLOW_MAX_CHAIN_DEPTH + 1),
    })
    .refine((c) => c.ancestorWorkflowIds.length === c.depth, 'The chain does not match its depth'),
};

/**
 * What a task event carries: ids and the few facts needed to match a trigger, never titles,
 * descriptions or comments. The workflow engine re-reads the task when it runs.
 */
export const taskEventPayloadSchemaV1 = z.discriminatedUnion('event', [
  z.strictObject({ ...taskEventBase, event: z.literal('task.created') }),
  z.strictObject({
    ...taskEventBase,
    event: z.literal('task.status_changed'),
    from: z.enum(TASK_STATUSES),
    to: z.enum(TASK_STATUSES),
  }),
  z.strictObject({
    ...taskEventBase,
    event: z.literal('task.assigned'),
    /** The person who was just assigned (one event per person). */
    userId: z.uuid(),
  }),
  z.strictObject({
    ...taskEventBase,
    event: z.literal('github.pull_request.merged'),
    /** The attached repository (a WorkSync id, not GitHub's). */
    repositoryId: z.uuid(),
    /** The pull request's number in that repository. No title, text, branch or address. */
    pullRequestNumber: z.number().int().positive(),
  }),
]);
export type TaskEventPayload = z.infer<typeof taskEventPayloadSchemaV1>;

/** The key an action uses to make itself safe to repeat: one per run and step. */
export const workflowStepKey = (executionId: string, stepIndex: number) =>
  `${executionId}:${stepIndex}`;

// --------------------------------------------------------------- Responses

export interface WorkflowDto {
  id: string;
  name: string;
  description: string | null;
  workspaceId: string;
  /** Null = workspace-level. */
  projectId: string | null;
  enabled: boolean;
  schemaVersion: number;
  version: number;
  trigger: WorkflowTrigger;
  conditions: WorkflowCondition[];
  actions: WorkflowAction[];
  createdById: string;
  updatedById: string | null;
  createdAt: string;
  updatedAt: string;
  /** Set once archived. An archived workflow is switched off and can never run or change again. */
  archivedAt: string | null;
}

export interface WorkflowExecutionDto {
  id: string;
  workflowId: string;
  workflowName: string;
  workflowVersion: number;
  eventType: string;
  status: WorkflowExecutionStatus;
  attempts: number;
  nextStep: number;
  depth: number;
  /** Why it failed or was skipped. Safe facts only. */
  error: string | null;
  /** The task and project the run was about (ids only). */
  taskId: string | null;
  projectId: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface WorkflowExecutionLogDto {
  id: string;
  stepIndex: number;
  attempt: number;
  actionType: WorkflowActionType;
  status: WorkflowStepStatus;
  targetType: string | null;
  targetId: string | null;
  outcome: Record<string, unknown> | null;
  error: string | null;
  createdAt: string;
}

export interface WorkflowExecutionDetailDto {
  execution: WorkflowExecutionDto;
  /** The definition exactly as this run used it (later edits do not change it). */
  definition: {
    schemaVersion: number;
    trigger: unknown;
    conditions: unknown[];
    actions: unknown[];
  };
  logs: WorkflowExecutionLogDto[];
  /** True only for a FAILED run whose workflow is still usable (the caller must also be allowed). */
  retryable: boolean;
}

export type DryRunOutcome = 'would_run' | 'would_not_run' | 'invalid' | 'incomplete';

export interface DryRunResultDto {
  /** Nothing was changed, queued, logged or audited. Always true. */
  dryRun: true;
  outcome: DryRunOutcome;
  /** Problems with the definition (empty when it is valid). */
  issues: { path: string; message: string }[];
  /** Does the task sit inside the workflow's scope? Null = no task was given. */
  scope: { ok: boolean; message: string } | null;
  trigger: { result: 'match' | 'no_match' | 'not_checked'; message: string };
  conditions: { type: string; passed: boolean | null; message: string }[];
  /** What each action would do to this task right now, in order. */
  actions: { step: number; type: string; summary: string; wouldChange: boolean | null }[];
  notes: string[];
}
