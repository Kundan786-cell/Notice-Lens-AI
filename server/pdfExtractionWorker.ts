import {parentPort} from 'node:worker_threads';
import {
  extractPdfText,
  PdfExtractionError,
  type ExtractPdfTextOptions,
  type PdfExtractionErrorCode,
  type PdfExtractionHttpStatus,
  type PdfExtractionResult,
} from './pdfTextExtractor.ts';

export interface WorkerPdfExtractionRequest {
  id: number;
  bytes: Uint8Array;
  options?: Omit<ExtractPdfTextOptions, 'signal'>;
}

export type WorkerPdfExtractionResponse =
  | {
      id: number;
      ok: true;
      result: PdfExtractionResult;
    }
  | {
      id: number;
      ok: false;
      error: {
        code: PdfExtractionErrorCode;
        message: string;
        statusCode: PdfExtractionHttpStatus;
      };
    };

if (!parentPort) {
  throw new Error('pdfExtractionWorker must run inside a Worker thread.');
}

const port = parentPort;

port.on('message', async (request: WorkerPdfExtractionRequest) => {
  try {
    const result = await extractPdfText(request.bytes, request.options);
    const response: WorkerPdfExtractionResponse = {
      id: request.id,
      ok: true,
      result,
    };
    port.postMessage(response);
  } catch (err) {
    if (err instanceof PdfExtractionError) {
      const response: WorkerPdfExtractionResponse = {
        id: request.id,
        ok: false,
        error: {
          code: err.code,
          message: err.message,
          statusCode: err.statusCode,
        },
      };
      port.postMessage(response);
      return;
    }

    const response: WorkerPdfExtractionResponse = {
      id: request.id,
      ok: false,
      error: {
        code: 'INTERNAL_EXTRACTION_ERROR',
        message: 'Unable to extract text from the PDF document due to an unexpected error.',
        statusCode: 500,
      },
    };
    port.postMessage(response);
  }
});
