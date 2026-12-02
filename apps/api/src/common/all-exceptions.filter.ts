import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Logger } from 'nestjs-pino';

/**
 * Turns every error into one consistent JSON shape:
 *   { statusCode, error, message, details?, requestId }
 * Unexpected errors are logged in full on the server but the client only sees
 * a generic message, so internals (stack traces, SQL, file paths) never leak.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  constructor(private readonly logger: Logger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const res = http.getResponse<Response>();
    const req = http.getRequest<Request & { id?: string | number }>();
    const requestId = req.id !== undefined ? String(req.id) : undefined;

    let statusCode = HttpStatus.INTERNAL_SERVER_ERROR;
    let message: string | string[] = 'Internal server error';
    let details: unknown;
    let error = 'Internal Server Error';

    if (exception instanceof HttpException) {
      statusCode = exception.getStatus();
      const body = exception.getResponse();
      if (typeof body === 'string') {
        message = body;
      } else {
        const obj = body as Record<string, unknown>;
        message = (obj.message as string | string[]) ?? exception.message;
        details = obj.details;
        error = (obj.error as string) ?? error;
      }
      error = HttpStatus[statusCode]?.toString().replace(/_/g, ' ') ?? error;
    } else {
      this.logger.error({ err: exception, requestId, path: req.url }, 'Unhandled exception');
    }

    res.status(statusCode).json({ statusCode, error, message, details, requestId });
  }
}
