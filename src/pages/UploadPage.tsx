import {
  AlertCircle,
  CheckCircle2,
  FileText,
  FileUp,
  Info,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import {
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
} from 'react';
import {SurfaceCard} from '../components/ui/Card';
import type {
  ApiErrorResponse,
  PageId,
  SupportedNoticeFileType,
  UploadNoticeResponse,
} from '../types/notice';
import {
  hasFileDragPayload,
  selectSingleDroppedFile,
} from '../utils/dragDropFile';
import {
  getCanonicalMimeType,
  validateNoticeFileBytes,
  validateNoticeFileMetadata,
} from '../utils/fileValidation';
import {formatFileSize} from '../utils/validation';

interface UploadPageProps {
  onNavigate: (page: PageId) => void;
}

interface ValidatedFileState {
  file: File;
  fileType: SupportedNoticeFileType;
  name: string;
  size: number;
  mimeType: string;
}

const FILE_TYPE_LABELS: Record<SupportedNoticeFileType, string> = {
  pdf: 'PDF Document',
  jpeg: 'JPEG Image',
  png: 'PNG Image',
  webp: 'WEBP Image',
};

export function UploadPage({onNavigate}: UploadPageProps) {
  const fileId = useId();
  const fileGroupLabelId = useId();
  const fileInstructionsId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const selectionTokenRef = useRef(0);
  const isSubmittingRef = useRef(false);

  const [selectedFile, setSelectedFile] = useState<ValidatedFileState | null>(
    null,
  );
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [isDragActive, setIsDragActive] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadSuccess, setUploadSuccess] =
    useState<UploadNoticeResponse | null>(null);

  useEffect(() => {
    return () => {
      if (previewUrl) {
        URL.revokeObjectURL(previewUrl);
      }
    };
  }, [previewUrl]);

  useEffect(() => {
    if (isUploading) {
      setIsDragActive(false);
    }
  }, [isUploading]);

  function clearInputValue() {
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  }

  function handleRemoveFile() {
    if (isUploading) {
      return;
    }
    selectionTokenRef.current += 1;
    setSelectedFile(null);
    setPreviewUrl(null);
    setFileError(null);
    setUploadError(null);
    setUploadSuccess(null);
    clearInputValue();
  }

  async function processSelectedFile(file: File) {
    const token = ++selectionTokenRef.current;
    setFileError(null);
    setUploadError(null);
    setUploadSuccess(null);

    const metaCheck = validateNoticeFileMetadata(
      {
        name: file.name,
        size: file.size,
        mimeType: file.type,
      },
      {allowEmptyMime: true},
    );

    if (!metaCheck.valid || !metaCheck.fileType) {
      setSelectedFile(null);
      setPreviewUrl(null);
      setFileError(metaCheck.error ?? 'Selected file is not supported.');
      clearInputValue();
      return;
    }

    try {
      const headerBuffer = await file.slice(0, 16).arrayBuffer();
      if (selectionTokenRef.current !== token) {
        return;
      }

      const byteCheck = validateNoticeFileBytes(
        {
          name: file.name,
          size: file.size,
          mimeType: file.type,
          bytes: new Uint8Array(headerBuffer),
        },
        {allowEmptyMime: true},
      );

      if (!byteCheck.valid || !byteCheck.fileType) {
        setSelectedFile(null);
        setPreviewUrl(null);
        setFileError(
          byteCheck.error ?? 'Selected file failed signature validation.',
        );
        clearInputValue();
        return;
      }

      const canonicalMime =
        byteCheck.mimeType ?? getCanonicalMimeType(byteCheck.fileType);

      const nextState: ValidatedFileState = {
        file,
        fileType: byteCheck.fileType,
        name: file.name,
        size: file.size,
        mimeType: canonicalMime,
      };

      setSelectedFile(nextState);
      if (byteCheck.fileType === 'pdf') {
        setPreviewUrl(null);
      } else {
        setPreviewUrl(URL.createObjectURL(file));
      }
    } catch {
      if (selectionTokenRef.current !== token) {
        return;
      }
      setSelectedFile(null);
      setPreviewUrl(null);
      setFileError('Could not read the selected file. Please try another file.');
      clearInputValue();
    }
  }

  async function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) {
      return;
    }
    await processSelectedFile(file);
  }

  function resetDragState() {
    setIsDragActive(false);
  }

  function handleDragEnter(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    if (isUploading || !hasFileDragPayload(event.dataTransfer)) {
      return;
    }
    setIsDragActive(true);
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = isUploading ? 'none' : 'copy';
    }
    if (!isUploading && hasFileDragPayload(event.dataTransfer) && !isDragActive) {
      setIsDragActive(true);
    }
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    if (isUploading) {
      resetDragState();
      return;
    }
    const relatedTarget = event.relatedTarget as Node | null;
    if (relatedTarget && event.currentTarget.contains(relatedTarget)) {
      return;
    }
    resetDragState();
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    resetDragState();

    if (isUploading) {
      return;
    }

    const selection = selectSingleDroppedFile(event.dataTransfer?.files);
    if (!selection.ok) {
      selectionTokenRef.current += 1;
      setSelectedFile(null);
      setPreviewUrl(null);
      setUploadError(null);
      setUploadSuccess(null);
      setFileError(selection.error);
      clearInputValue();
      return;
    }

    clearInputValue();
    void processSelectedFile(selection.file);
  }

  async function performUpload() {
    if (isSubmittingRef.current || !selectedFile || fileError) {
      return;
    }

    isSubmittingRef.current = true;
    setIsUploading(true);
    setUploadError(null);
    setUploadSuccess(null);

    try {
      const formData = new FormData();
      const uploadBody =
        selectedFile.file.type.trim().toLowerCase() === selectedFile.mimeType
          ? selectedFile.file
          : new Blob([selectedFile.file], {type: selectedFile.mimeType});
      formData.append('file', uploadBody, selectedFile.name);

      const response = await fetch('/api/notices/upload', {
        method: 'POST',
        body: formData,
      });

      let payload: UploadNoticeResponse | ApiErrorResponse | null = null;
      try {
        payload = (await response.json()) as
          | UploadNoticeResponse
          | ApiErrorResponse;
      } catch {
        payload = null;
      }

      if (!response.ok) {
        const message =
          payload && 'message' in payload && payload.message
            ? payload.message
            : `Upload failed with status ${response.status}.`;
        setUploadError(message);
        return;
      }

      if (!payload || !('documentId' in payload)) {
        setUploadError('Server returned an unexpected upload response.');
        return;
      }

      setUploadSuccess(payload);
    } catch {
      setUploadError(
        'Network error while uploading the notice. Please check your connection and try again.',
      );
    } finally {
      isSubmittingRef.current = false;
      setIsUploading(false);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void performUpload();
  }

  const canUpload =
    Boolean(selectedFile) && !fileError && !isUploading && !uploadSuccess;

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      <div className="lg:col-span-8">
        <SurfaceCard>
          <div className="border-b border-slate-200 pb-4">
            <h2 className="font-display text-lg font-semibold text-slate-900">
              Select Notice File
            </h2>
            <p id={fileInstructionsId} className="mt-1 text-sm text-slate-600">
              Upload a school circular or handout in PDF, JPEG, PNG, or WEBP
              format (maximum 10 MB). Files are held temporarily in server memory
              for 15 minutes and are not saved permanently.
            </p>
          </div>

          <form onSubmit={handleSubmit} noValidate className="mt-6 space-y-5">
            <div>
              <p
                id={fileGroupLabelId}
                className="block text-sm font-medium text-slate-900"
              >
                Notice document <span className="text-red-700">*</span>
              </p>

              <div
                data-testid="notice-dropzone"
                data-drag-active={isDragActive ? 'true' : 'false'}
                onDragEnter={handleDragEnter}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDragEnd={resetDragState}
                onDrop={handleDrop}
                className={`mt-2 rounded-xl border-2 border-dashed p-5 text-center transition-colors sm:p-6 ${
                  isDragActive && !isUploading
                    ? 'border-blue-600 bg-blue-50/90 ring-4 ring-blue-100'
                    : 'border-slate-300 bg-slate-50'
                }`}
              >
                <FileUp
                  className={`mx-auto h-7 w-7 transition-transform duration-150 ${
                    isDragActive && !isUploading
                      ? 'scale-110 text-blue-700'
                      : 'text-slate-500'
                  }`}
                  aria-hidden="true"
                />
                <p
                  className={`mt-2 text-sm font-medium ${
                    isDragActive && !isUploading
                      ? 'text-blue-900'
                      : 'text-slate-800'
                  }`}
                >
                  {isDragActive && !isUploading
                    ? 'Drop your notice file here'
                    : selectedFile
                      ? 'Drag and drop a new file to replace, or choose one below'
                      : 'Drag and drop a PDF or image here, or choose a file'}
                </p>
                <p
                  className={`mt-1 text-xs ${
                    isDragActive && !isUploading
                      ? 'text-blue-700'
                      : 'text-slate-500'
                  }`}
                >
                  {isDragActive && !isUploading
                    ? 'Release to validate and attach your PDF, JPEG, PNG, or WEBP file'
                    : 'Supported formats: PDF, JPEG, PNG, WEBP · Max size: 10 MB'}
                </p>

                <div className="mt-4 flex flex-wrap items-center justify-center gap-3">
                  <label
                    htmlFor={fileId}
                    className={`inline-flex min-h-[44px] items-center justify-center rounded-lg border px-4 py-2 text-sm font-medium transition-colors focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-blue-700 whitespace-nowrap ${
                      isUploading
                        ? 'cursor-not-allowed border-slate-200 bg-slate-100 text-slate-400'
                        : 'cursor-pointer border-slate-300 bg-white text-slate-800 hover:bg-slate-100'
                    }`}
                  >
                    <span>{selectedFile ? 'Replace File' : 'Select File'}</span>
                    <input
                      ref={fileInputRef}
                      id={fileId}
                      name="file"
                      type="file"
                      disabled={isUploading}
                      accept=".pdf,.jpg,.jpeg,.png,.webp,application/pdf,image/jpeg,image/png,image/webp"
                      aria-describedby={`${fileGroupLabelId} ${fileInstructionsId}`}
                      onChange={(event) => {
                        void handleFileChange(event);
                      }}
                      className="sr-only"
                    />
                  </label>

                  {selectedFile && (
                    <button
                      type="button"
                      disabled={isUploading}
                      onClick={handleRemoveFile}
                      aria-label={`Remove selected file ${selectedFile.name}`}
                      className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-100 hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 whitespace-nowrap"
                    >
                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                      <span>Remove File</span>
                    </button>
                  )}
                </div>
              </div>
            </div>

            {fileError && (
              <div
                role="alert"
                className="flex items-start gap-3 rounded-lg border border-red-200 bg-red-50 p-4 text-red-900"
              >
                <AlertCircle
                  className="mt-0.5 h-5 w-5 shrink-0 text-red-700"
                  aria-hidden="true"
                />
                <div className="text-sm">
                  <p className="font-semibold">File validation failed</p>
                  <p className="mt-0.5 text-red-800">{fileError}</p>
                </div>
              </div>
            )}

            {selectedFile && !fileError && (
              <div
                aria-label="Selected file preview"
                className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5"
              >
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold text-slate-900">
                      {selectedFile.name}
                    </p>
                    <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
                      <span>{FILE_TYPE_LABELS[selectedFile.fileType]}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">
                        {formatFileSize(selectedFile.size)}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono">{selectedFile.mimeType}</span>
                    </p>
                  </div>
                </div>

                {previewUrl && selectedFile.fileType !== 'pdf' && (
                  <div className="mt-4 overflow-hidden rounded-lg border border-slate-200 bg-slate-50">
                    <img
                      src={previewUrl}
                      alt={`Preview of ${selectedFile.name}`}
                      referrerPolicy="no-referrer"
                      className="max-h-72 w-full object-contain"
                    />
                  </div>
                )}

                {selectedFile.fileType === 'pdf' && (
                  <div className="mt-4 flex items-center gap-3 rounded-lg border border-slate-200 bg-slate-50 p-3.5">
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-white text-blue-700 border border-slate-200">
                      <FileText className="h-5 w-5" aria-hidden="true" />
                    </div>
                    <div className="min-w-0 text-xs sm:text-sm">
                      <p className="font-medium text-slate-900">
                        PDF document verified and ready to upload
                      </p>
                      <p className="mt-0.5 text-slate-600">
                        Document signature confirmed ({formatFileSize(selectedFile.size)}).
                      </p>
                    </div>
                  </div>
                )}
              </div>
            )}

            {uploadError && (
              <div
                role="alert"
                className="flex flex-col gap-3 rounded-lg border border-red-200 bg-red-50 p-4 text-red-900 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="flex items-start gap-3">
                  <AlertCircle
                    className="mt-0.5 h-5 w-5 shrink-0 text-red-700"
                    aria-hidden="true"
                  />
                  <div className="text-sm">
                    <p className="font-semibold">Upload failed</p>
                    <p className="mt-0.5 text-red-800">{uploadError}</p>
                  </div>
                </div>
                {canUpload && (
                  <button
                    type="button"
                    onClick={() => {
                      void performUpload();
                    }}
                    className="inline-flex min-h-[40px] shrink-0 items-center justify-center gap-1.5 rounded-lg border border-red-300 bg-white px-3.5 py-2 text-xs font-semibold text-red-800 transition-colors hover:bg-red-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 whitespace-nowrap"
                  >
                    <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Retry Upload</span>
                  </button>
                )}
              </div>
            )}

            {uploadSuccess && (
              <div
                role="status"
                aria-live="polite"
                className="rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-emerald-950"
              >
                <div className="flex items-start gap-3">
                  <CheckCircle2
                    className="mt-0.5 h-5 w-5 shrink-0 text-emerald-700"
                    aria-hidden="true"
                  />
                  <div className="min-w-0 flex-1 space-y-2 text-sm">
                    <p className="font-semibold">Notice uploaded securely</p>
                    <p className="text-emerald-900">{uploadSuccess.message}</p>
                    <dl className="grid grid-cols-1 gap-2 border-t border-emerald-200 pt-2.5 text-xs sm:grid-cols-3">
                      <div>
                        <dt className="text-emerald-800">Document ID</dt>
                        <dd className="mt-0.5 truncate font-mono font-medium text-emerald-950">
                          {uploadSuccess.documentId}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-emerald-800">Format &amp; Size</dt>
                        <dd className="mt-0.5 font-mono font-medium text-emerald-950 tabular-nums">
                          {uploadSuccess.fileType.toUpperCase()}
                          {uploadSuccess.structure?.pageCount !== undefined &&
                            ` (${uploadSuccess.structure.pageCount} ${
                              uploadSuccess.structure.pageCount === 1
                                ? 'page'
                                : 'pages'
                            })`}
                          {uploadSuccess.structure?.width !== undefined &&
                            uploadSuccess.structure?.height !== undefined &&
                            ` (${uploadSuccess.structure.width}×${uploadSuccess.structure.height})`}
                          {' · '}
                          {formatFileSize(uploadSuccess.sizeBytes)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-emerald-800">Temporary Expiry</dt>
                        <dd className="mt-0.5 font-mono font-medium text-emerald-950 tabular-nums">
                          {new Date(uploadSuccess.expiresAt).toLocaleTimeString()}
                        </dd>
                      </div>
                    </dl>
                    <div className="pt-1">
                      <button
                        type="button"
                        onClick={handleRemoveFile}
                        className="inline-flex min-h-[40px] items-center justify-center rounded-lg border border-emerald-300 bg-white px-3.5 py-1.5 text-xs font-semibold text-emerald-900 transition-colors hover:bg-emerald-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 whitespace-nowrap"
                      >
                        Upload Another Notice
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}

            <div className="flex flex-col gap-3 border-t border-slate-200 pt-5 sm:flex-row sm:items-center sm:justify-between">
              <button
                type="submit"
                disabled={!canUpload}
                aria-busy={isUploading}
                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg bg-blue-700 px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-800 disabled:cursor-not-allowed disabled:bg-slate-300 disabled:text-slate-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 whitespace-nowrap"
              >
                {isUploading && (
                  <Loader2
                    className="h-4 w-4 animate-spin"
                    aria-hidden="true"
                  />
                )}
                <span>{isUploading ? 'Uploading notice...' : 'Upload Notice'}</span>
              </button>

              <a
                href="/"
                onClick={(event) => {
                  event.preventDefault();
                  onNavigate('home');
                }}
                className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 whitespace-nowrap"
              >
                Back to Dashboard
              </a>
            </div>
          </form>
        </SurfaceCard>
      </div>

      <aside className="space-y-6 lg:col-span-4">
        <SurfaceCard>
          <div className="flex items-start gap-3">
            <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-700">
              <ShieldCheck className="h-5 w-5" aria-hidden="true" />
            </div>
            <div>
              <h2 className="font-display text-base font-semibold text-slate-900">
                Privacy &amp; Temporary Storage
              </h2>
              <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
                Uploaded notices are validated on the server and kept only in
                temporary memory for 15 minutes. They are not written to disk,
                shared publicly, or persisted across server restarts.
              </p>
            </div>
          </div>

          <div className="mt-5 border-t border-slate-200 pt-4">
            <div className="flex items-center gap-2">
              <Info className="h-4 w-4 text-slate-500" aria-hidden="true" />
              <h3 className="text-sm font-semibold text-slate-900">
                Accepted File Rules
              </h3>
            </div>
            <ul className="mt-2.5 space-y-2 text-sm text-slate-600">
              <li>Formats: PDF, JPEG, PNG, or WEBP only.</li>
              <li>Size: Must be non-empty and at most 10 MB.</li>
              <li>
                Integrity: File extension, MIME type, and file header signature
                must match.
              </li>
            </ul>
          </div>
        </SurfaceCard>
      </aside>
    </div>
  );
}
