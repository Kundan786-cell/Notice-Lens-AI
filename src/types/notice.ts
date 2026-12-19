export type NavPageId = 'home' | 'upload' | 'analysis' | 'checklist' | 'about';

export type PageId = NavPageId | 'not-found';

export type AudienceType = 'parent' | 'student' | 'both';

export type ChecklistFilter = 'all' | 'upcoming' | 'completed';

export interface PageDefinition<TId extends PageId = PageId> {
  id: TId;
  path: string;
  label: string;
  shortLabel: string;
  title: string;
  description: string;
}

export type NoticeAnalysisStatus = 'processed' | 'pending' | 'error';

export interface NoticeSummary {
  id: string;
  title: string;
  schoolName?: string;
  receivedAt: string;
  audience: AudienceType;
  actionCount: number;
  status?: NoticeAnalysisStatus;
  statusMessage?: string;
  summary?: string;
  keyDates?: string[];
}

export interface ActionItem {
  id: string;
  noticeId: string;
  title: string;
  dueDate?: string;
  assignee: AudienceType;
  completed: boolean;
}

export interface WorkspaceResponse {
  notices: NoticeSummary[];
  actions: ActionItem[];
  milestone: string;
}

export interface HealthResponse {
  status: string;
  service: string;
  timestamp: string;
}

export type AsyncStatus = 'loading' | 'error' | 'ready';

export type SupportedNoticeFileType = 'pdf' | 'jpeg' | 'png' | 'webp';

export interface NoticeStructureInfo {
  pageCount?: number;
  width?: number;
  height?: number;
}

export interface UploadNoticeResponse {
  documentId: string;
  fileType: SupportedNoticeFileType;
  mimeType: string;
  sizeBytes: number;
  expiresAt: string;
  ttlSeconds: number;
  structure?: NoticeStructureInfo;
  message: string;
}

export interface ApiErrorResponse {
  error: string;
  message: string;
}

export type SupportedImageNoticeFileType = Exclude<
  SupportedNoticeFileType,
  'pdf'
>;

export type ImageOcrConfidenceBand = 'high' | 'medium' | 'low';

export type ImageOcrExtractionOutcome =
  | 'complete'
  | 'partial'
  | 'low_confidence';

export type PublicExtractionErrorCode =
  | 'INVALID_REQUEST'
  | 'UNSUPPORTED_DOCUMENT'
  | 'DOCUMENT_NOT_FOUND'
  | 'EMPTY_OR_UNREADABLE_DOCUMENT'
  | 'DOCUMENT_PROCESSING_LIMIT_OR_TIMEOUT'
  | 'SERVICE_UNAVAILABLE'
  | 'INTERNAL_PROCESSING_ERROR';

export interface ImageOcrConfidenceSummary {
  score: number;
  band: ImageOcrConfidenceBand;
  disclaimer: string;
}

export interface ImageOcrCompletenessSummary {
  isComplete: boolean;
  inkCoverageRatio: number;
}

export interface ImageOcrSourceMetadata {
  languageMode: 'eng+hin';
  width: number;
  height: number;
  selectedOrientation: 0 | 90 | 180 | 270;
  orientationCorrected: boolean;
  durationMs: number;
}

export interface ImageNoticeExtractionSuccessResponse {
  documentId: string;
  sourceType: SupportedImageNoticeFileType;
  pipeline: 'image_ocr';
  extractionStatus: ImageOcrExtractionOutcome;
  isComplete: boolean;
  text: string;
  confidence: ImageOcrConfidenceSummary;
  completeness: ImageOcrCompletenessSummary;
  warning?: string;
  sourceMetadata: ImageOcrSourceMetadata;
}

export type PdfExtractionOutcome = 'complete' | 'partial';

export type PdfPageTraceabilityStatus =
  | 'native_text'
  | 'non_native_or_blank_text'
  | 'blank';

export interface PdfPageTraceabilitySummary {
  /** 1-based PDF page number */
  pageNumber: number;
  status: PdfPageTraceabilityStatus;
  hasExtractableText: boolean;
  characterCount: number;
  meaningfulCharacterCount: number;
  hasImages: boolean;
}

export interface PdfNativeCompletenessSummary {
  isComplete: boolean;
  pageCount: number;
  extractedPageCount: number;
  /** 1-based page numbers with extracted native text */
  nativeTextPages: number[];
  /** 1-based page numbers containing scanned/image or non-native content without extracted text */
  unextractedPages: number[];
  /** 1-based page numbers classified as blank */
  blankPages: number[];
  textNormalization: 'whitespace_and_line_breaks';
  pageBoundarySeparator: '\n\n';
}

export interface PdfNativeSourceMetadata {
  extractor: 'pdfjs_native';
  activeScriptingDisabled: true;
  pageCount: number;
  extractedPageCount: number;
  durationMs: number;
  pages: PdfPageTraceabilitySummary[];
}

export interface PdfNoticeExtractionSuccessResponse {
  documentId: string;
  sourceType: 'pdf';
  pipeline: 'pdf_native';
  extractionStatus: PdfExtractionOutcome;
  isComplete: boolean;
  text: string;
  completeness: PdfNativeCompletenessSummary;
  warning?: string;
  sourceMetadata: PdfNativeSourceMetadata;
}

export type NoticeExtractionSuccessResponse =
  | ImageNoticeExtractionSuccessResponse
  | PdfNoticeExtractionSuccessResponse;

export interface NoticeExtractionErrorResponse extends ApiErrorResponse {
  code: PublicExtractionErrorCode;
  documentId?: string;
}

