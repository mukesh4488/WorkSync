import { Global, Injectable, Logger, Module } from '@nestjs/common';
import { Prisma } from '@worksync/database';
import { PrismaService } from '../../prisma/prisma.service';

export interface AuditEntry {
  action: string; // e.g. "auth.login", "auth.password_changed"
  actorId?: string | null;
  organizationId?: string | null;
  targetType?: string;
  targetId?: string;
  ip?: string;
  metadata?: Prisma.InputJsonValue;
}

/** Writes security-relevant events to the audit_logs table. */
@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * An audit failure must never break the user's request, but it must never be
   * silent either, so we log the error loudly.
   */
  async record(entry: AuditEntry): Promise<void> {
    try {
      await this.prisma.auditLog.create({
        data: {
          action: entry.action,
          actorId: entry.actorId ?? null,
          organizationId: entry.organizationId ?? null,
          targetType: entry.targetType ?? null,
          targetId: entry.targetId ?? null,
          ip: entry.ip ?? null,
          metadata: entry.metadata ?? Prisma.JsonNull,
        },
      });
    } catch (error) {
      this.logger.error(`Failed to write audit log "${entry.action}"`, error as Error);
    }
  }
}

@Global()
@Module({ providers: [AuditService], exports: [AuditService] })
export class AuditModule {}
