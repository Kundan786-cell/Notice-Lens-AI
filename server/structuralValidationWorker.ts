import {parentPort} from 'node:worker_threads';
import type {SupportedNoticeFileType} from '../src/types/notice.ts';
import {
  StructuralValidationError,
  type StructuralLimits,
  type StructuralValidationMetadata,
  type ValidationErrorCode,
  type ValidationHttpStatus,
} from './validationErrors.ts';

export interface WorkerValidationRequest {
  id: number;
  fileType: SupportedNoticeFileType;
  bytes: Uint8Array;
  limits?: StructuralLimits;
}

export type WorkerValidationResponse =
  | {
      id: number;
      ok: true;
      result: StructuralValidationMetadata;
    }
  | {
      id: number;
      ok: false;
      error: {
        code: ValidationErrorCode;
        message: string;
        statusCode: ValidationHttpStatus;
      };
    };

if (!parentPort) {
  throw new Error('structuralValidationWorker must run inside a Worker thread.');
}

const port = parentPort;

let pdfValidatorPromise: Promise<typeof import('./pdfStructureValidator.ts')> | null = null;
let imageValidatorPromise: Promise<typeof import('./imageStructureValidator.ts')> | null = null;

function getPdfValidator() {
  if (!pdfValidatorPromise) {
    pdfValidatorPromise = import('./pdfStructureValidator.ts');
  }
  return pdfValidatorPromise;
}

function getImageValidator() {
  if (!imageValidatorPromise) {
    imageValidatorPromise = import('./imageStructureValidator.ts');
  }
  return imageValidatorPromise;
}

port.on('message', async (request: WorkerValidationRequest) => {
  try {
    let result: StructuralValidationMetadata;
    if (request.fileType === 'pdf') {
      const {validatePdfStructure} = await getPdfValidator();
      result = await validatePdfStructure(request.bytes, request.limits);
    } else {
      const {validateImageStructure} = await getImageValidator();
      result = await validateImageStructure(
        request.bytes,
        request.fileType,
        request.limits,
      );
    }

    const response: WorkerValidationResponse = {
      id: request.id,
      ok: true,
      result,
    };
    port.postMessage(response);
  } catch (err) {
    if (err instanceof StructuralValidationError) {
      const response: WorkerValidationResponse = {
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

    const response: WorkerValidationResponse = {
      id: request.id,
      ok: false,
      error: {
        code: 'INTERNAL_VALIDATION_ERROR',
        message: 'Unable to validate the uploaded document due to an unexpected error.',
        statusCode: 500,
      },
    };
    port.postMessage(response);
  }
});
