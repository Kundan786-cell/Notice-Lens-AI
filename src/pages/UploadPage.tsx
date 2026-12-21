import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  FileText,
  FileUp,
  Info,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Trash2,
  XCircle,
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
import type {UseNoticeExtractionResult} from '../hooks/useNoticeExtraction';
import type {
  NoticeExtractionPhase,
  PageId,
  SupportedNoticeFileType,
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
import {
  canRetryExtraction,
  getExtractionOutcomeLabel,
  getRemainingRetrySeconds,
  isDocumentExpired,
  MAX_SESSION_EXTRACTIONS,
} from '../utils/noticeExtraction';
import {formatFileSize} from '../utils/validation';

interface UploadPageProps {
  onNavigate: (page: PageId) => void;
  extraction?: UseNoticeExtractionResult;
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

const BADGE_CLASSES: Record<NoticeExtractionPhase, string> = {
  idle: 'border-slate-200 bg-slate-100 text-slate-700',
  uploading: 'border-blue-200 bg-blue-50 text-blue-800',
  extracting: 'border-blue-200 bg-blue-50 text-blue-800',
  complete: 'border-emerald-200 bg-emerald-100 text-emerald-900',
  partial: 'border-amber-300 bg-amber-100 text-amber-900',
  low_confidence: 'border-amber-300 bg-amber-100 text-amber-900',
  cancelled: 'border-slate-300 bg-slate-100 text-slate-800',
  error: 'border-red-200 bg-red-100 text-red-900',
};

const FALLBACK_EXTRACTION: UseNoticeExtractionResult = {
  records: [],
  activeRecordId: null,
  activeRecord: null,
  phase: 'idle',
  uploadError: null,
  isBusy: false,
  nowMs: 0,
  startUploadAndExtract: async () => {},
  retryExtraction: async () => {},
  cancel: () => {},
  clearActive: () => {},
  selectRecord: () => {},
};

export function UploadPage({onNavigate, extraction}: UploadPageProps) {
  const session = extraction ?? FALLBACK_EXTRACTION;
  const {
    records,
    activeRecord,
    phase,
    uploadError,
    isBusy,
    nowMs,
  } = session;

  const fileId = useId();
  const fileGroupLabelId = useId();
  const fileInstructionsId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const selectionTokenRef = useRef(0);

  const [selectedFile, setSelectedFile] = useState<ValidatedFileState | null>(
    null,
  );
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [isDragActive, setIsDragActive] = useState(false);

  const effectiveNowMs = nowMs > 0 ? nowMs : Date.now();
  const uploadRetryRemaining =
    typeof uploadError?.retryAvailableAt === 'number' &&
    uploadError.retryAvailableAt > effectiveNowMs
      ? Math.ceil((uploadError.retryAvailableAt - effectiveNowMs) / 1000)
      : 0;
  const activeRetryRemaining = getRemainingRetrySeconds(
    activeRecord,
    effectiveNowMs,
  );
  const activeDocumentExpired = activeRecord
    ? isDocumentExpired(activeRecord.expiresAt, effectiveNowMs)
    : false;
  const activeCanRetryNow = canRetryExtraction(activeRecord, effectiveNowMs);
  const activeSupportsRetry =
    Boolean(activeRecord) &&
    (activeRecord?.phase === 'error' || activeRecord?.phase === 'cancelled') &&
    activeRecord?.failure?.recovery === 'retry_extract' &&
    !activeDocumentExpired;
  const activeResult = activeRecord?.result ?? null;
  const hasExtractionOutcome =
    Boolean(activeRecord) &&
    (activeRecord?.phase === 'complete' ||
      activeRecord?.phase === 'partial' ||
      activeRecord?.phase === 'low_confidence') &&
    Boolean(activeResult);

  useEffect(() => {
    return () => {
      if (previewUrl) {
        URL.revokeObjectURL(previewUrl);
      }
    };
  }, [previewUrl]);

  useEffect(() => {
    if (isBusy) {
      setIsDragActive(false);
    }
  }, [isBusy]);

  function clearInputValue() {
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  }

  function resetLocalSelection() {
    selectionTokenRef.current += 1;
    setSelectedFile(null);
    setPreviewUrl(null);
    setFileError(null);
    clearInputValue();
  }

  function handleRemoveFile() {
    if (isBusy) {
      return;
    }
    resetLocalSelection();
    if (activeRecord || uploadError || phase !== 'idle') {
      session.clearActive();
    }
  }

  function handleUploadAnother() {
    if (isBusy) {
      return;
    }
    resetLocalSelection();
    session.clearActive();
  }

  function handleViewAnalysis(recordId: string) {
    session.selectRecord(recordId);
    onNavigate('analysis');
  }

  async function processSelectedFile(file: File) {
    if (isBusy) {
      return;
    }
    const token = ++selectionTokenRef.current;
    setFileError(null);
    if (activeRecord || uploadError || phase !== 'idle') {
      session.clearActive();
    }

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
    if (isBusy || !hasFileDragPayload(event.dataTransfer)) {
      return;
    }
    setIsDragActive(true);
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = isBusy ? 'none' : 'copy';
    }
    if (!isBusy && hasFileDragPayload(event.dataTransfer) && !isDragActive) {
      setIsDragActive(true);
    }
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    if (isBusy) {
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

    if (isBusy) {
      return;
    }

    const selection = selectSingleDroppedFile(event.dataTransfer?.files);
    if (!selection.ok) {
      resetLocalSelection();
      if (activeRecord || uploadError || phase !== 'idle') {
        session.clearActive();
      }
      setFileError(selection.error);
      return;
    }

    clearInputValue();
    void processSelectedFile(selection.file);
  }

  function performUploadAndExtract() {
    if (isBusy || !selectedFile || fileError || uploadRetryRemaining > 0) {
      return;
    }
    void session.startUploadAndExtract({
      file: selectedFile.file,
      fileType: selectedFile.fileType,
      name: selectedFile.name,
      size: selectedFile.size,
      mimeType: selectedFile.mimeType,
    });
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    performUploadAndExtract();
  }

  const canUpload =
    Boolean(selectedFile) &&
    !fileError &&
    !isBusy &&
    !hasExtractionOutcome &&
    uploadRetryRemaining === 0 &&
    !(activeRecord && (activeRecord.phase === 'error' || activeRecord.phase === 'cancelled'));

  const submitLabel =
    phase === 'uploading'
      ? 'Uploading notice...'
      : phase === 'extracting'
        ? 'Extracting text...'
        : 'Upload & Extract Notice';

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
                  isDragActive && !isBusy
                    ? 'border-blue-600 bg-blue-50/90 ring-4 ring-blue-100'
                    : 'border-slate-300 bg-slate-50'
                }`}
              >
                <FileUp
                  className={`mx-auto h-7 w-7 transition-transform duration-150 ${
                    isDragActive && !isBusy
                      ? 'scale-110 text-blue-700'
                      : 'text-slate-500'
                  }`}
                  aria-hidden="true"
                />
                <p
                  className={`mt-2 text-sm font-medium ${
                    isDragActive && !isBusy
                      ? 'text-blue-900'
                      : 'text-slate-800'
                  }`}
                >
                  {isDragActive && !isBusy
                    ? 'Drop your notice file here'
                    : selectedFile
                      ? 'Drag and drop a new file to replace, or choose one below'
                      : 'Drag and drop a PDF or image here, or choose a file'}
                </p>
                <p
                  className={`mt-1 text-xs ${
                    isDragActive && !isBusy
                      ? 'text-blue-700'
                      : 'text-slate-500'
                  }`}
                >
                  {isDragActive && !isBusy
                    ? 'Release to validate and attach your PDF, JPEG, PNG, or WEBP file'
                    : 'Supported formats: PDF, JPEG, PNG, WEBP · Max size: 10 MB'}
                </p>

                <div className="mt-4 flex flex-wrap items-center justify-center gap-3">
                  <label
                    htmlFor={fileId}
                    className={`inline-flex min-h-[44px] items-center justify-center rounded-lg border px-4 py-2 text-sm font-medium transition-colors focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-blue-700 whitespace-nowrap ${
                      isBusy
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
                      disabled={isBusy}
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
                      disabled={isBusy}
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

            {isBusy && (
              <div
                role="status"
                aria-live="polite"
                className="flex flex-col gap-3 rounded-lg border border-blue-200 bg-blue-50 p-4 text-blue-950 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="flex items-start gap-3">
                  <Loader2
                    className="mt-0.5 h-5 w-5 shrink-0 animate-spin text-blue-700"
                    aria-hidden="true"
                  />
                  <div className="text-sm">
                    <p className="font-semibold">
                      {phase === 'uploading'
                        ? 'Step 1 of 2: Uploading notice...'
                        : 'Step 2 of 2: Extracting text...'}
                    </p>
                    <p className="mt-0.5 text-blue-800">
                      {phase === 'uploading'
                        ? 'Sending the validated file to temporary server memory.'
                        : activeRecord?.fileType === 'pdf'
                          ? 'Reading native text from the uploaded PDF document.'
                          : 'Running OCR text extraction on the uploaded notice image.'}
                    </p>
                    {activeRecord && (
                      <p className="mt-1 font-mono text-xs text-blue-900">
                        Document ID: {activeRecord.documentId}
                      </p>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => session.cancel()}
                  className="inline-flex min-h-[40px] shrink-0 items-center justify-center gap-1.5 rounded-lg border border-blue-300 bg-white px-3.5 py-2 text-xs font-semibold text-blue-900 transition-colors hover:bg-blue-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 whitespace-nowrap"
                >
                  <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Cancel</span>
                </button>
              </div>
            )}

            {!isBusy && uploadError && (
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
                    <p className="font-semibold">
                      {phase === 'cancelled'
                        ? 'Upload cancelled'
                        : 'Upload failed'}
                    </p>
                    <p className="mt-0.5 text-red-800">{uploadError.message}</p>
                    {uploadRetryRemaining > 0 && (
                      <p className="mt-1 font-mono text-xs text-red-900 tabular-nums">
                        Please wait {uploadRetryRemaining}s before retrying.
                      </p>
                    )}
                  </div>
                </div>
                {selectedFile && !fileError && (
                  <button
                    type="button"
                    disabled={uploadRetryRemaining > 0}
                    onClick={performUploadAndExtract}
                    className="inline-flex min-h-[40px] shrink-0 items-center justify-center gap-1.5 rounded-lg border border-red-300 bg-white px-3.5 py-2 text-xs font-semibold text-red-800 transition-colors hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 whitespace-nowrap"
                  >
                    <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>
                      {uploadRetryRemaining > 0
                        ? `Retry Upload (${uploadRetryRemaining}s)`
                        : 'Retry Upload'}
                    </span>
                  </button>
                )}
              </div>
            )}

            {!isBusy &&
              activeRecord &&
              (activeRecord.phase === 'error' ||
                activeRecord.phase === 'cancelled') && (
                <div
                  role="alert"
                  className="rounded-lg border border-red-200 bg-red-50 p-4 text-red-900"
                >
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div className="flex items-start gap-3">
                      <AlertCircle
                        className="mt-0.5 h-5 w-5 shrink-0 text-red-700"
                        aria-hidden="true"
                      />
                      <div className="min-w-0 space-y-2 text-sm">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="font-semibold">
                            {activeRecord.phase === 'cancelled'
                              ? 'Extraction cancelled'
                              : 'Text extraction failed'}
                          </p>
                          <span
                            className={`inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium ${BADGE_CLASSES[activeRecord.phase]}`}
                          >
                            {getExtractionOutcomeLabel(activeRecord.phase)}
                          </span>
                        </div>
                        <p className="text-red-800">
                          {activeRecord.failure?.message ??
                            'Unable to extract text from this document.'}
                        </p>
                        <dl className="grid grid-cols-1 gap-2 border-t border-red-200 pt-2.5 text-xs sm:grid-cols-3">
                          <div>
                            <dt className="text-red-800">Document ID</dt>
                            <dd className="mt-0.5 truncate font-mono font-medium text-red-950">
                              {activeRecord.documentId}
                            </dd>
                          </div>
                          <div>
                            <dt className="text-red-800">Format &amp; Size</dt>
                            <dd className="mt-0.5 font-mono font-medium text-red-950 tabular-nums">
                              {activeRecord.fileType.toUpperCase()}
                              {' · '}
                              {formatFileSize(activeRecord.sizeBytes)}
                            </dd>
                          </div>
                          <div>
                            <dt className="text-red-800">Temporary Expiry</dt>
                            <dd className="mt-0.5 font-mono font-medium text-red-950 tabular-nums">
                              {activeDocumentExpired
                                ? 'Expired'
                                : new Date(
                                    activeRecord.expiresAt,
                                  ).toLocaleTimeString()}
                            </dd>
                          </div>
                        </dl>
                        {!activeSupportsRetry && (
                          <p className="text-xs text-red-800">
                            Please upload the notice again to retry text
                            extraction.
                          </p>
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-2.5 border-t border-red-200 pt-3">
                    {activeSupportsRetry && (
                      <button
                        type="button"
                        disabled={!activeCanRetryNow}
                        onClick={() => {
                          void session.retryExtraction(activeRecord.id);
                        }}
                        className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-lg border border-red-300 bg-white px-3.5 py-2 text-xs font-semibold text-red-900 transition-colors hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 whitespace-nowrap"
                      >
                        <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>
                          {activeRetryRemaining > 0
                            ? `Retry Extraction (${activeRetryRemaining}s)`
                            : 'Retry Extraction'}
                        </span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={handleUploadAnother}
                      className="inline-flex min-h-[40px] items-center justify-center rounded-lg border border-red-300 bg-white px-3.5 py-2 text-xs font-semibold text-red-900 transition-colors hover:bg-red-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 whitespace-nowrap"
                    >
                      Upload Another Notice
                    </button>
                  </div>
                </div>
              )}

            {!isBusy && activeRecord && hasExtractionOutcome && activeResult && (
              <div
                role="status"
                aria-live="polite"
                className={`rounded-lg border p-4 ${
                  activeRecord.phase === 'complete'
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-950'
                    : 'border-amber-300 bg-amber-50 text-amber-950'
                }`}
              >
                <div className="flex items-start gap-3">
                  {activeRecord.phase === 'complete' ? (
                    <CheckCircle2
                      className="mt-0.5 h-5 w-5 shrink-0 text-emerald-700"
                      aria-hidden="true"
                    />
                  ) : (
                    <AlertTriangle
                      className="mt-0.5 h-5 w-5 shrink-0 text-amber-700"
                      aria-hidden="true"
                    />
                  )}
                  <div className="min-w-0 flex-1 space-y-2.5 text-sm">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="font-semibold">
                        {activeRecord.phase === 'complete'
                          ? 'Text extraction complete'
                          : activeRecord.phase === 'partial'
                            ? 'Partial text extracted'
                            : 'Low-confidence text extracted'}
                      </p>
                      <span
                        data-extraction-status={activeRecord.phase}
                        className={`inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium ${BADGE_CLASSES[activeRecord.phase]}`}
                      >
                        {getExtractionOutcomeLabel(activeRecord.phase)}
                      </span>
                    </div>

                    <p
                      className={
                        activeRecord.phase === 'complete'
                          ? 'text-emerald-900'
                          : 'text-amber-900'
                      }
                    >
                      {activeResult.pipeline === 'pdf_native'
                        ? `Extracted native text from ${activeResult.completeness.extractedPageCount} of ${activeResult.completeness.pageCount} ${
                            activeResult.completeness.pageCount === 1
                              ? 'page'
                              : 'pages'
                          }.`
                        : `OCR completed with ${Math.round(activeResult.confidence.score)}% confidence (${activeResult.confidence.band} band).`}
                    </p>

                    {activeResult.warning && (
                      <div className="rounded-md border border-amber-300 bg-white/80 p-2.5 text-xs text-amber-950">
                        {activeResult.warning}
                      </div>
                    )}

                    {activeResult.pipeline === 'image_ocr' && (
                      <p className="text-xs text-slate-700">
                        {activeResult.confidence.disclaimer}
                      </p>
                    )}

                    <dl
                      className={`grid grid-cols-1 gap-2 border-t pt-2.5 text-xs sm:grid-cols-3 ${
                        activeRecord.phase === 'complete'
                          ? 'border-emerald-200'
                          : 'border-amber-200'
                      }`}
                    >
                      <div>
                        <dt className="text-slate-600">Document ID</dt>
                        <dd className="mt-0.5 truncate font-mono font-medium text-slate-950">
                          {activeRecord.documentId}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-slate-600">Format &amp; Size</dt>
                        <dd className="mt-0.5 font-mono font-medium text-slate-950 tabular-nums">
                          {activeRecord.fileType.toUpperCase()}
                          {activeRecord.structure?.pageCount !== undefined &&
                            ` (${activeRecord.structure.pageCount} ${
                              activeRecord.structure.pageCount === 1
                                ? 'page'
                                : 'pages'
                            })`}
                          {activeRecord.structure?.width !== undefined &&
                            activeRecord.structure?.height !== undefined &&
                            ` (${activeRecord.structure.width}×${activeRecord.structure.height})`}
                          {' · '}
                          {formatFileSize(activeRecord.sizeBytes)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-slate-600">Temporary Expiry</dt>
                        <dd className="mt-0.5 font-mono font-medium text-slate-950 tabular-nums">
                          {new Date(activeRecord.expiresAt).toLocaleTimeString()}
                        </dd>
                      </div>
                    </dl>

                    {activeResult.pipeline === 'pdf_native' &&
                      (activeResult.completeness.unextractedPages.length > 0 ||
                        activeResult.completeness.blankPages.length > 0) && (
                        <p className="font-mono text-xs text-slate-800">
                          {activeResult.completeness.unextractedPages.length >
                            0 &&
                            `Unextracted pages: ${activeResult.completeness.unextractedPages.join(', ')}`}
                          {activeResult.completeness.unextractedPages.length >
                            0 &&
                            activeResult.completeness.blankPages.length > 0 &&
                            ' · '}
                          {activeResult.completeness.blankPages.length > 0 &&
                            `Blank pages: ${activeResult.completeness.blankPages.join(', ')}`}
                        </p>
                      )}

                    <div className="flex flex-wrap items-center gap-2.5 pt-1">
                      <button
                        type="button"
                        onClick={() => handleViewAnalysis(activeRecord.id)}
                        className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-lg bg-blue-700 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-blue-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 whitespace-nowrap"
                      >
                        <span>View Analysis</span>
                        <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        onClick={handleUploadAnother}
                        className="inline-flex min-h-[40px] items-center justify-center rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-800 transition-colors hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 whitespace-nowrap"
                      >
                        Upload Another Notice
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {!isBusy && !activeRecord && records.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-700">
                <span>
                  {records.length}{' '}
                  {records.length === 1 ? 'notice' : 'notices'} stored in this
                  browser session (max {MAX_SESSION_EXTRACTIONS}).
                </span>
                <button
                  type="button"
                  onClick={() => handleViewAnalysis(records[0].id)}
                  className="inline-flex min-h-[36px] items-center gap-1.5 font-semibold text-blue-700 hover:text-blue-800 whitespace-nowrap"
                >
                  <span>View Analysis</span>
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            )}

            <div className="flex flex-col gap-3 border-t border-slate-200 pt-5 sm:flex-row sm:items-center sm:justify-between">
              <button
                type="submit"
                disabled={!canUpload}
                aria-busy={isBusy}
                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg bg-blue-700 px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-800 disabled:cursor-not-allowed disabled:bg-slate-300 disabled:text-slate-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 whitespace-nowrap"
              >
                {isBusy && (
                  <Loader2
                    className="h-4 w-4 animate-spin"
                    aria-hidden="true"
                  />
                )}
                <span>{submitLabel}</span>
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
