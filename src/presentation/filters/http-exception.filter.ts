import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { join } from 'path';
import { existsSync } from 'fs';
import * as Sentry from '@sentry/nestjs';
import { DomainException, JobNotFoundException } from '../../core/errors/domain.exception';

@Catch()
export class GlobalHttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalHttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();
    const requestId = request.id || (request.headers['x-request-id'] as string) || undefined;

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let message = 'حدث خطأ غير متوقع في السيرفر، يرجى المحاولة لاحقاً';
    let errors: any = null;

    if (exception instanceof JobNotFoundException) {
      status = HttpStatus.NOT_FOUND;
      message = exception.message;
    } else if (exception instanceof DomainException) {
      status = HttpStatus.BAD_REQUEST;
      message = exception.message;
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const res = exception.getResponse();
      if (typeof res === 'object' && res !== null) {
        message = (res as any).message || exception.message;
        errors = (res as any).message;
      } else {
        message = exception.message;
      }
    }

    // Mask sensitive details on 500 errors in response to clients
    if (status >= HttpStatus.INTERNAL_SERVER_ERROR) {
      message = 'حدث خطأ داخلي في معالجة طلبك، يرجى المحاولة لاحقاً';
      errors = null;
    }

    if (status >= HttpStatus.INTERNAL_SERVER_ERROR) {
      this.logger.error(
        `[ReqID: ${requestId || 'N/A'}] HTTP ${status} [${request.method} ${request.url}]: ${
          exception instanceof Error ? exception.message : String(exception)
        }`,
        exception instanceof Error ? exception.stack : undefined,
      );

      // Report unhandled 5xx server exceptions to Sentry with context
      Sentry.withScope((scope) => {
        if (requestId) scope.setTag('requestId', requestId);
        scope.setTag('method', request.method);
        scope.setTag('path', request.url);
        scope.setTag('statusCode', String(status));
        scope.setContext('request_details', {
          url: request.url,
          method: request.method,
          query: request.query,
          headers: {
            'user-agent': request.headers['user-agent'],
            'x-request-id': requestId,
          },
        });
        Sentry.captureException(exception);
      });
    } else if (status === HttpStatus.NOT_FOUND) {
      this.logger.warn(
        `[ReqID: ${requestId || 'N/A'}] HTTP 404 [${request.method} ${request.url}]`,
      );

      // If browser request for HTML page, serve the 404.html page
      const isApiRequest =
        request.url.startsWith('/media') ||
        request.url.startsWith('/api');
      const acceptsHtml = typeof request.accepts === 'function' && request.accepts('html');
      if (acceptsHtml && !isApiRequest && request.method === 'GET') {
        const notFoundHtmlPath = join(process.cwd(), 'public', '404.html');
        if (existsSync(notFoundHtmlPath)) {
          return response.status(HttpStatus.NOT_FOUND).sendFile(notFoundHtmlPath, (err) => {
            if (err && !response.headersSent) {
              response.status(HttpStatus.NOT_FOUND).json({
                statusCode: HttpStatus.NOT_FOUND,
                message: 'الصفحة غير موجودة',
              });
            }
          });
        }
      }
    } else {
      this.logger.warn(
        `[ReqID: ${requestId || 'N/A'}] HTTP ${status} [${request.method} ${request.url}]: ${
          exception instanceof Error ? exception.message : String(exception)
        }`,
      );
    }

    response.status(status).json({
      statusCode: status,
      requestId,
      timestamp: new Date().toISOString(),
      path: request.url,
      message: Array.isArray(errors) ? errors[0] : message,
    });
  }
}
