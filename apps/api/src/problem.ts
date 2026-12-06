import { randomUUID } from 'node:crypto';
import { type Problem, ProblemSchema } from '@agentic-management/contracts';
import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException } from '@nestjs/common';
import type { FastifyReply } from 'fastify';

export class ProblemException extends HttpException {
  readonly problem: Problem;

  constructor(input: Omit<Problem, 'correlationId'> & { correlationId?: string }) {
    const validated = ProblemSchema.parse({
      ...input,
      correlationId: input.correlationId ?? randomUUID(),
    });
    super(validated, validated.status);
    this.problem = validated;
  }
}

@Catch()
export class ProblemExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const reply = host.switchToHttp().getResponse<FastifyReply>();
    const correlationId = randomUUID();

    if (exception instanceof ProblemException) {
      reply
        .status(exception.problem.status)
        .header('content-type', 'application/problem+json')
        .send(exception.problem);
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const problem = ProblemSchema.parse({
        type: 'urn:agentic:problem:http-error',
        title: status >= 500 ? 'Internal server error' : 'Request failed',
        status,
        category: status >= 500 ? 'transient' : 'permanent',
        code: `HTTP_${status}`,
        correlationId,
        retriable: status >= 500,
      });
      reply.status(status).header('content-type', 'application/problem+json').send(problem);
      return;
    }

    const problem = ProblemSchema.parse({
      type: 'urn:agentic:problem:internal-error',
      title: 'Internal server error',
      status: 500,
      category: 'transient',
      code: 'INTERNAL_ERROR',
      correlationId,
      retriable: true,
    });
    reply.status(500).header('content-type', 'application/problem+json').send(problem);
  }
}
