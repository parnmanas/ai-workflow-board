import { ArgumentsHost, Catch, ExceptionFilter } from '@nestjs/common';
import type { Response } from 'express';
import { ReportError } from './report.service';

/**
 * Reports REST refusals keep their machine `code` (`host_offline`, `already_running`, `run_budget_exceeded`,
 * `agent_without_mcp`) so the app can say them in the reader's language. The global filter returns
 * `{ error }` only; this one, scoped to ReportsController, adds `code` the way the tickets intake does.
 */
@Catch(ReportError)
export class ReportErrorFilter implements ExceptionFilter {
  catch(error: ReportError, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();
    response.status(error.status).json(error.code ? { error: error.message, code: error.code } : { error: error.message });
  }
}
