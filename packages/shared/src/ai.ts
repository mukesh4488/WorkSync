import { z } from 'zod';

// ================================================================================================
// AI (Phase 13). Summaries and risk explanations.
//
// Rules the types below encode:
//   - The model only ever phrases facts the server computed from the database. Risk INDICATORS are
//     computed without the model, so they exist (and are true) even when AI is switched off.
//   - What the model writes is plain text. It is never HTML and never triggers anything.
// ================================================================================================

export const AI_SUMMARY_KINDS = ['project', 'sprint', 'task'] as const;
export type AiSummaryKind = (typeof AI_SUMMARY_KINDS)[number];

export const aiSummaryRequestSchema = z.strictObject({
  kind: z.enum(AI_SUMMARY_KINDS),
  id: z.uuid(),
});
export type AiSummaryRequest = z.infer<typeof aiSummaryRequestSchema>;

export const aiRisksRequestSchema = z.strictObject({ projectId: z.uuid() });
export type AiRisksRequest = z.infer<typeof aiRisksRequestSchema>;

/** Why there is no AI text. Fixed codes, never a provider message. */
export type AiUnavailableReason =
  'not_configured' | 'timeout' | 'provider_error' | 'rate_limited_by_provider' | 'withheld';

export interface AiStatusDto {
  /** True when this server has an AI provider set up. */
  configured: boolean;
  provider: string | null;
  /** The limits that apply to the caller, so the screen can explain them. */
  limits: { userRequestsPer10Minutes: number; maxOutputCharacters: number };
}

export interface AiSummaryDto {
  kind: AiSummaryKind;
  targetId: string;
  /** Plain text. Render it as text only. */
  text: string;
  generatedAt: string;
  usage: { inputTokens: number | null; outputTokens: number | null };
}

export type RiskSeverity = 'LOW' | 'MEDIUM' | 'HIGH';

/** One measured risk. Everything here comes from the database; none of it comes from the model. */
export interface RiskIndicator {
  id:
    | 'OVERDUE_TASKS'
    | 'BLOCKED_TASKS'
    | 'UNASSIGNED_OPEN'
    | 'STALLED_IN_PROGRESS'
    | 'DUE_SOON_NOT_STARTED'
    | 'SPRINT_BEHIND'
    | 'WORKFLOW_FAILURES';
  severity: RiskSeverity;
  title: string;
  /** A fixed sentence built from `metrics` (never written by the model). */
  detail: string;
  metrics: Record<string, number>;
  /** A few example task keys (for example "API-12"), never titles. */
  taskKeys: string[];
}

export interface AiRisksDto {
  projectId: string;
  generatedAt: string;
  /** The highest severity found, or NONE when no indicator fired. */
  level: RiskSeverity | 'NONE';
  indicators: RiskIndicator[];
  /** The model's plain-text explanation of the indicators above, when it is available. */
  explanation:
    | { available: true; text: string; reason: null }
    | { available: false; text: null; reason: AiUnavailableReason };
}
