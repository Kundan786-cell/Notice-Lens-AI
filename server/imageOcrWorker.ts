import {parentPort} from 'node:worker_threads';
import {
  ImageOcrError,
  type ImageOcrErrorCode,
  type ImageOcrHttpStatus,
} from './imageOcrErrors.ts';
import {
  extractImageText,
  type ExtractImageTextOptions,
  type ImageOcrResult,
} from './imageOcrExtractor.ts';

export interface WorkerImageOcrRequest {
  id: number;
  bytes: Uint8Array;
  preparedLangPath?: string;
  options?: Omit<
    ExtractImageTextOptions,
    'signal' | 'workerLoaderOptions' | 'preparedLangPath'
  >;
}

export type WorkerImageOcrResponse =
  | {
      id: number;
      ok: true;
      result: ImageOcrResult;
    }
  | {
      id: number;
      ok: false;
      error: {
        code: ImageOcrErrorCode;
        message: string;
        statusCode: ImageOcrHttpStatus;
      };
    };

if (!parentPort) {
  throw new Error('imageOcrWorker must run inside a Worker thread.');
}

const port = parentPort;

port.on('message', async (request: WorkerImageOcrRequest) => {
  try {
    const result = await extractImageText(request.bytes, {
      ...request.options,
      ...(request.preparedLangPath
        ? {preparedLangPath: request.preparedLangPath}
        : {}),
    });
    const response: WorkerImageOcrResponse = {
      id: request.id,
      ok: true,
      result,
    };
    port.postMessage(response);
  } catch (err) {
    if (err instanceof ImageOcrError) {
      const response: WorkerImageOcrResponse = {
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

    const response: WorkerImageOcrResponse = {
      id: request.id,
      ok: false,
      error: {
        code: 'INTERNAL_OCR_ERROR',
        message: 'Unable to extract text from the uploaded image due to an unexpected error.',
        statusCode: 500,
      },
    };
    port.postMessage(response);
  }
});
